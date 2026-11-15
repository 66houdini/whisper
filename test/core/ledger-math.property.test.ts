import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, utcDay } from "../../src/core/clock";
import {
  beginAttempt,
  commitAttempt,
  committedTotalMn,
  emptyLedger,
  expireAttempts,
  extend,
  isOverCap,
  release,
  reserve,
  reservedMn,
  rollover,
  type LedgerConfig,
  type LedgerState,
  type Pool,
} from "../../src/core/ledger-math";
import { deepFreeze } from "./helpers";

const cfg: LedgerConfig = { capMn: 10_000, safetyMarginMn: 300, queryReserveMn: 2_000, keyQuotaMn: 5_000, attemptTimeoutMs: 1_000, tombstoneDays: 3 };
const POOLS: Pool[] = ["ingest", "query"];
const budgetOf = (p: Pool) => (p === "query" ? cfg.queryReserveMn : cfg.capMn - cfg.safetyMarginMn - cfg.queryReserveMn);

type Cmd = { dt: number; pick: number } & (
  | { t: "reserve"; id: string; pool: Pool; apiKey: string; amountMn: number }
  | { t: "extend"; id: string; extensionId: string; extraMn: number }
  | { t: "begin"; attemptId: string; reservationId: string; estimateMn: number }
  | { t: "commit"; attemptId: string; actualMn: number }
  | { t: "expire" }
  | { t: "release"; id: string }
  | { t: "rollover" }
);

// Small id pools make replays, conflicts and reuse after release or rollover frequent.
const resId = fc.integer({ min: 0, max: 4 }).map((n) => `r${n}`);
const attId = fc.integer({ min: 0, max: 7 }).map((n) => `a${n}`);
const common = { dt: fc.integer({ min: 0, max: 700 }), pick: fc.nat() };
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ ...common, t: fc.constant("reserve" as const), id: resId, pool: fc.constantFrom(...POOLS), apiKey: fc.constantFrom("k0", "k1", "k2"), amountMn: fc.oneof(fc.integer({ min: 0, max: 3_000 }), fc.integer({ min: 2_000, max: 5_200 })) }) },
  { weight: 2, arbitrary: fc.record({ ...common, t: fc.constant("extend" as const), id: resId, extensionId: fc.constantFrom("e0", "e1", "e2"), extraMn: fc.integer({ min: 0, max: 1_500 }) }) },
  { weight: 6, arbitrary: fc.record({ ...common, t: fc.constant("begin" as const), attemptId: attId, reservationId: resId, estimateMn: fc.integer({ min: 0, max: 800 }) }) },
  { weight: 6, arbitrary: fc.record({ ...common, t: fc.constant("commit" as const), attemptId: attId, actualMn: fc.integer({ min: 0, max: 1_500 }) }) },
  { weight: 2, arbitrary: fc.record({ ...common, t: fc.constant("expire" as const) }) },
  { weight: 3, arbitrary: fc.record({ ...common, t: fc.constant("release" as const), id: resId }) },
  { weight: 1, arbitrary: fc.record({ ...common, t: fc.constant("rollover" as const) }) },
);
// fast-check favours short arrays by default; these invariants only get exercised by long histories.
const sequences = fc.array(cmdArb, { minLength: 40, maxLength: 200, size: "max" });

// A second workload that fills the day: large reservations, no releases, no rollovers. The mixed
// workload above releases budget too often to get near the cap, which is where the cap property bites.
const fillArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ ...common, t: fc.constant("reserve" as const), id: resId, pool: fc.constantFrom(...POOLS), apiKey: fc.constantFrom("k0", "k1", "k2"), amountMn: fc.integer({ min: 500, max: 5_000 }) }) },
  { weight: 2, arbitrary: fc.record({ ...common, t: fc.constant("extend" as const), id: resId, extensionId: fc.constantFrom("e0", "e1", "e2"), extraMn: fc.integer({ min: 0, max: 2_000 }) }) },
  { weight: 6, arbitrary: fc.record({ ...common, t: fc.constant("begin" as const), attemptId: attId, reservationId: resId, estimateMn: fc.integer({ min: 0, max: 1_500 }) }) },
  { weight: 6, arbitrary: fc.record({ ...common, t: fc.constant("commit" as const), attemptId: attId, actualMn: fc.integer({ min: 0, max: 2_000 }) }) },
  { weight: 1, arbitrary: fc.record({ ...common, t: fc.constant("expire" as const) }) },
);
const fillSequences = fc.array(fillArb, { minLength: 20, maxLength: 80, size: "max" });

// ---------------------------------------------------------------------------------------------
// Reference model: a second, deliberately plain implementation of the ledger rules (mutable maps,
// straight-line code, day as an integer). It shares no code with src/core/ledger-math.ts, so the
// ledger has to agree with something it did not compute itself.
// ---------------------------------------------------------------------------------------------

interface MRes { pool: Pool; key: string; base: number; ext: Map<string, number>; held: number; committed: number; released: number; open: boolean; closedDay: number | null }
interface MAtt { resId: string; est: number; started: number; status: "open" | "committed" | "presumed"; charged: number; closedDay: number | null }
type MResult = { ok: true; replay: boolean } | { ok: false; reason: string } | null;

class Model {
  day = 0;
  res = new Map<string, MRes>();
  att = new Map<string, MAtt>();
  committed: Record<Pool, number> = { ingest: 0, query: 0 };
  overrun = 0;
  keyCommitted = new Map<string, number>();

  reserved(p: Pool): number {
    let n = 0;
    for (const r of this.res.values()) if (r.open && r.pool === p) n += r.held;
    return n;
  }
  available(p: Pool): number {
    return budgetOf(p) - this.reserved(p) - this.committed[p];
  }
  keyUsed(k: string): number {
    let n = this.keyCommitted.get(k) ?? 0;
    for (const r of this.res.values()) if (r.open && r.key === k) n += r.held;
    return n;
  }
  private admit(p: Pool, k: string, amt: number): string | null {
    if (amt > this.available(p)) return "insufficient_pool";
    if (this.keyUsed(k) + amt > cfg.keyQuotaMn) return "key_quota";
    return null;
  }
  private charge(r: MRes, x: number): void {
    const fromHold = Math.min(x, r.held);
    r.held -= fromHold;
    r.committed += x;
    this.committed[r.pool] += x;
    this.overrun += x - fromHold;
    this.keyCommitted.set(r.key, (this.keyCommitted.get(r.key) ?? 0) + x);
  }

  apply(c: Cmd, nowMs: number): MResult {
    switch (c.t) {
      case "reserve": {
        const r = this.res.get(c.id);
        if (r) {
          if (!r.open) return { ok: false, reason: "released" };
          return r.pool === c.pool && r.key === c.apiKey && r.base === c.amountMn ? { ok: true, replay: true } : { ok: false, reason: "conflict" };
        }
        if (c.amountMn > Math.min(budgetOf(c.pool), cfg.keyQuotaMn)) return { ok: false, reason: "exceeds_daily_budget" };
        const no = this.admit(c.pool, c.apiKey, c.amountMn);
        if (no) return { ok: false, reason: no };
        this.res.set(c.id, { pool: c.pool, key: c.apiKey, base: c.amountMn, ext: new Map(), held: c.amountMn, committed: 0, released: 0, open: true, closedDay: null });
        return { ok: true, replay: false };
      }
      case "extend": {
        const r = this.res.get(c.id);
        if (!r) return { ok: false, reason: "unknown_reservation" };
        if (!r.open) return { ok: false, reason: "released" };
        const prior = r.ext.get(c.extensionId);
        if (prior !== undefined) return prior === c.extraMn ? { ok: true, replay: true } : { ok: false, reason: "conflict" };
        const no = this.admit(r.pool, r.key, c.extraMn);
        if (no) return { ok: false, reason: no };
        r.ext.set(c.extensionId, c.extraMn);
        r.held += c.extraMn;
        return { ok: true, replay: false };
      }
      case "begin": {
        const a = this.att.get(c.attemptId);
        if (a) return a.resId === c.reservationId && a.est === c.estimateMn ? { ok: true, replay: true } : { ok: false, reason: "conflict" };
        const r = this.res.get(c.reservationId);
        if (!r) return { ok: false, reason: "unknown_reservation" };
        if (!r.open) return { ok: false, reason: "released" };
        let earmarked = 0;
        for (const o of this.att.values()) if (o.resId === c.reservationId && o.status === "open") earmarked += o.est;
        if (c.estimateMn > r.held - earmarked) return { ok: false, reason: "insufficient_hold" };
        this.att.set(c.attemptId, { resId: c.reservationId, est: c.estimateMn, started: nowMs, status: "open", charged: 0, closedDay: null });
        return { ok: true, replay: false };
      }
      case "commit": {
        const a = this.att.get(c.attemptId);
        if (!a) return { ok: false, reason: "unknown_attempt" };
        if (a.status === "committed") return { ok: true, replay: true };
        const total = Math.max(a.charged, c.actualMn); // no refund below what was already charged
        this.charge(this.res.get(a.resId)!, total - a.charged);
        a.charged = total;
        a.status = "committed";
        a.closedDay = this.day;
        return { ok: true, replay: false };
      }
      case "expire": {
        for (const id of [...this.att.keys()].sort()) {
          const a = this.att.get(id)!;
          if (a.status !== "open" || a.started + cfg.attemptTimeoutMs > nowMs) continue;
          this.charge(this.res.get(a.resId)!, a.est);
          a.charged = a.est;
          a.status = "presumed";
          a.closedDay = this.day;
        }
        return null;
      }
      case "release": {
        const r = this.res.get(c.id);
        if (!r) return { ok: false, reason: "unknown_reservation" };
        if (!r.open) return { ok: true, replay: true };
        for (const o of this.att.values()) if (o.resId === c.id && o.status === "open") return { ok: false, reason: "open_attempts" };
        r.released += r.held;
        r.held = 0;
        r.open = false;
        r.closedDay = this.day;
        return { ok: true, replay: false };
      }
      case "rollover": {
        this.day += 1;
        this.committed = { ingest: 0, query: 0 };
        this.overrun = 0;
        this.keyCommitted.clear();
        const gone = (closedDay: number | null) => closedDay !== null && closedDay < this.day - cfg.tombstoneDays;
        for (const [id, a] of this.att) if (gone(a.closedDay)) this.att.delete(id);
        const anchored = new Set([...this.att.values()].map((a) => a.resId));
        for (const [id, r] of this.res) if (gone(r.closedDay) && !anchored.has(id)) this.res.delete(id);
        return null;
      }
    }
  }
}

function applyLedger(state: LedgerState, c: Cmd, nowMs: number, day: string): { state: LedgerState; result: unknown } {
  switch (c.t) {
    case "reserve":
      return reserve(cfg, state, c);
    case "extend":
      return extend(cfg, state, c);
    case "begin":
      return beginAttempt(cfg, state, { ...c, model: "m", step: "s", attemptNo: 1, nowMs });
    case "commit":
      return commitAttempt(cfg, state, c);
    case "expire":
      return expireAttempts(cfg, state, nowMs);
    case "release":
      return release(cfg, state, c);
    case "rollover":
      return { state: rollover(cfg, state, day), result: null };
  }
}

/** Plain assertion: vitest's expect is too slow to call dozens of times per generated command. */
function must(cond: boolean, what: string): void {
  if (!cond) throw new Error(`invariant violated: ${what}`);
}

function sameAsModel(s: LedgerState, m: Model): void {
  must(Object.keys(s.reservations).sort().join() === [...m.res.keys()].sort().join(), "reservation ids match the model");
  for (const [id, r] of m.res) {
    const l = s.reservations[id]!;
    must(l.heldMn === r.held && l.committedMn === r.committed && l.releasedMn === r.released, `reservation ${id} amounts match the model`);
    must((l.status === "open") === r.open, `reservation ${id} status matches the model`);
  }
  must(Object.keys(s.attempts).sort().join() === [...m.att.keys()].sort().join(), "attempt ids match the model");
  for (const [id, a] of m.att) {
    const l = s.attempts[id]!;
    must(l.status === a.status && l.chargedMn === a.charged, `attempt ${id} matches the model`);
  }
  for (const p of POOLS) must(s.committedMn[p] === m.committed[p], `${p} committed matches the model`);
  must(s.overrunMn === m.overrun, "overrun matches the model");
  for (const k of ["k0", "k1", "k2"]) must((s.keyCommittedMn[k] ?? 0) === (m.keyCommitted.get(k) ?? 0), `key ${k} spend matches the model`);
}

interface Seen { admitted: number; refused: number; conflicts: number; overrun: number; overMargin: number; presumed: number; replayAfterRollover: number; nearCap: number }

function run(cmds: Cmd[], opts: { boundActuals: boolean }, seen?: Seen): void {
  let nowMs = 0;
  let state = deepFreeze(emptyLedger(utcDay(0)));
  const model = new Model();
  /** Id-keyed commands that succeeded, with the day they were issued. Replaying any of them must change nothing. */
  const history: { cmd: Cmd; day: number }[] = [];

  for (const raw of cmds) {
    nowMs += raw.dt;
    let cmd = raw;
    if (cmd.t === "commit" && opts.boundActuals) {
      const a = model.att.get(cmd.attemptId);
      if (a) cmd = { ...cmd, actualMn: Math.min(cmd.actualMn, a.est) };
    }
    const dayBefore = model.day;
    const keyUsedBefore = new Map(["k0", "k1", "k2"].map((k) => [k, model.keyUsed(k)]));
    const availBefore = { ingest: model.available("ingest"), query: model.available("query") };
    const poolOfRes = (id: string) => model.res.get(id)?.pool;

    const expected = model.apply(cmd, nowMs);
    const out = applyLedger(state, cmd, nowMs, utcDay(model.day * DAY_MS)); // input is deep-frozen: mutation throws
    state = deepFreeze(out.state);

    // 1. the ledger agrees with the reference model, result and state
    if (expected !== null) {
      const got = out.result as { ok: boolean; replay?: boolean; reason?: string };
      must(got.ok === expected.ok, `${cmd.t} ok matches the model`);
      if (expected.ok) must(got.replay === expected.replay, `${cmd.t} replay flag matches the model`);
      else must(got.reason === expected.reason, `${cmd.t} refusal ${got.reason} matches the model's ${expected.reason}`);
    }
    sameAsModel(state, model);

    // 2. conservation: every milli-Neuron granted to a reservation is held, released, or spent from the hold
    for (const r of Object.values(state.reservations)) {
      must(r.grantedMn === r.heldMn + r.releasedMn + (r.committedMn - r.beyondHoldMn), `conservation for ${r.id}`);
      must(r.heldMn >= 0 && r.beyondHoldMn >= 0, `non-negative amounts for ${r.id}`);
    }

    // 3. cap: holds plus spend stay inside cap minus margin, except by recorded overrun ...
    const committed = committedTotalMn(state);
    const reserved = reservedMn(state, "ingest") + reservedMn(state, "query");
    must(committed + reserved <= cfg.capMn - cfg.safetyMarginMn + state.overrunMn, "committed + reserved <= cap - margin + overrun");
    // ... so committed spend never exceeds the cap while overrun stays within the margin
    if (state.overrunMn <= cfg.safetyMarginMn) must(committed <= cfg.capMn, "overrun <= margin implies committed <= cap");
    must(isOverCap(cfg, state) === committed > cfg.capMn, "isOverCap reports committed > cap");
    if (opts.boundActuals) {
      must(state.overrunMn === 0, "no overrun when no call exceeds its estimate");
      must(committed <= cfg.capMn - cfg.safetyMarginMn, "committed <= cap - margin when no call exceeds its estimate");
      for (const r of Object.values(state.reservations)) {
        const open = Object.values(state.attempts).filter((a) => a.reservationId === r.id && a.status === "open");
        must(open.reduce((n, a) => n + a.estimateMn, 0) <= r.heldMn, `open attempts of ${r.id} are covered by its hold`);
      }
    }

    // 4. admission, judged against the model's view before the command (not the ledger's own helpers)
    const res = out.result as { ok?: boolean; replay?: boolean } | null;
    const fresh = res?.ok === true && res.replay === false;
    if (fresh && (cmd.t === "reserve" || cmd.t === "extend")) {
      const r = state.reservations[cmd.id]!;
      const amount = cmd.t === "reserve" ? cmd.amountMn : cmd.extraMn;
      must(amount <= availBefore[r.pool], "admitted amount fitted the pool");
      must(keyUsedBefore.get(r.apiKey)! + amount <= cfg.keyQuotaMn, "admitted amount fitted the key quota");
    }

    // 5. pool isolation: a command on one pool leaves the other's availability untouched
    const pool = cmd.t === "reserve" ? cmd.pool : cmd.t === "extend" || cmd.t === "release" ? poolOfRes(cmd.id) : undefined;
    if (pool) {
      const other: Pool = pool === "ingest" ? "query" : "ingest";
      must(model.available(other) === availBefore[other], "other pool untouched");
    }

    // 6. idempotency: replaying this command, or any successful id-keyed command from the last
    //    tombstoneDays days (including across rollovers), changes nothing
    must(JSON.stringify(applyLedger(state, cmd, nowMs, utcDay(model.day * DAY_MS)).state) === JSON.stringify(state), `immediate replay of ${cmd.t}`);
    if (fresh && cmd.t !== "rollover" && cmd.t !== "expire") history.push({ cmd, day: dayBefore });
    if (history.length > 0) {
      const h = history[raw.pick % history.length]!;
      if (h.day >= model.day - cfg.tombstoneDays) {
        const again = applyLedger(state, h.cmd, nowMs, utcDay(model.day * DAY_MS));
        must(JSON.stringify(again.state) === JSON.stringify(state), `late replay of ${h.cmd.t} from day ${h.day} on day ${model.day}`);
        const r = again.result as { ok?: boolean; replay?: boolean };
        must(!(r.ok === true && r.replay === false), "a late replay is never treated as new");
        if (seen && h.day < model.day) seen.replayAfterRollover++;
      }
    }

    if (seen) {
      if (cmd.t === "reserve" && fresh) seen.admitted++;
      if (cmd.t === "reserve" && res?.ok === false) seen.refused++;
      if ((out.result as { reason?: string } | null)?.reason === "conflict") seen.conflicts++;
      if (state.overrunMn > 0) seen.overrun++;
      if (state.overrunMn > cfg.safetyMarginMn) seen.overMargin++;
      if (cmd.t === "expire" && (out.result as { presumed: string[] }).presumed.length > 0) seen.presumed++;
      if (committed + reserved >= cfg.capMn - cfg.safetyMarginMn - 300) seen.nearCap++;
    }
  }
}

describe("ledger-math properties", () => {
  it("matches the reference model; conserves budget; respects the cap, admission and idempotency (overruns allowed)", () => {
    fc.assert(fc.property(sequences, (cmds) => run(cmds, { boundActuals: false })), { numRuns: 200 });
  });

  it("the same properties hold under a fill-the-day workload", () => {
    fc.assert(fc.property(fillSequences, (cmds) => run(cmds, { boundActuals: false })), { numRuns: 150 });
    fc.assert(fc.property(fillSequences, (cmds) => run(cmds, { boundActuals: true })), { numRuns: 150 });
  });

  it("committed spend never exceeds cap minus safety margin when no call exceeds its estimate", () => {
    fc.assert(fc.property(sequences, (cmds) => run(cmds, { boundActuals: true })), { numRuns: 200 });
  });

  it("the generator reaches the interesting states", () => {
    // Guards against properties that pass only because nothing ever happens.
    const seen: Seen = { admitted: 0, refused: 0, conflicts: 0, overrun: 0, overMargin: 0, presumed: 0, replayAfterRollover: 0, nearCap: 0 };
    fc.assert(fc.property(sequences, (cmds) => run(cmds, { boundActuals: false }, seen)), { numRuns: 200 });
    fc.assert(fc.property(fillSequences, (cmds) => run(cmds, { boundActuals: false }, seen)), { numRuns: 100 });
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
  });
});
