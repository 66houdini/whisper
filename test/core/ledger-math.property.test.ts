import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, utcDay } from "../../src/core/clock";
import {
  availableMn,
  beginAttempt,
  commitAttempt,
  committedTotalMn,
  emptyLedger,
  expireAttempts,
  extend,
  keyUsedMn,
  poolBudgetMn,
  release,
  reserve,
  reservedMn,
  rollover,
  type LedgerConfig,
  type LedgerState,
  type Pool,
} from "../../src/core/ledger-math";
import { deepFreeze } from "./helpers";

const cfg: LedgerConfig = { capMn: 10_000, safetyMarginMn: 300, queryReserveMn: 2_000, keyQuotaMn: 5_000, attemptTimeoutMs: 1_000 };
const POOLS: Pool[] = ["ingest", "query"];

type Cmd =
  | { t: "reserve"; id: string; pool: Pool; apiKey: string; amountMn: number; dt: number }
  | { t: "extend"; id: string; extensionId: string; extraMn: number; dt: number }
  | { t: "begin"; attemptId: string; reservationId: string; estimateMn: number; dt: number }
  | { t: "commit"; attemptId: string; actualMn: number; dt: number }
  | { t: "expire"; dt: number }
  | { t: "release"; id: string; dt: number }
  | { t: "rollover"; dt: number };

// Small id pools make replays, collisions and reuse-after-release frequent.
const resId = fc.integer({ min: 0, max: 4 }).map((n) => `r${n}`);
const attId = fc.integer({ min: 0, max: 7 }).map((n) => `a${n}`);
const dt = fc.integer({ min: 0, max: 700 });
const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant("reserve" as const), id: resId, pool: fc.constantFrom(...POOLS), apiKey: fc.constantFrom("k0", "k1", "k2"), amountMn: fc.integer({ min: 0, max: 3_000 }), dt }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("extend" as const), id: resId, extensionId: fc.constantFrom("e0", "e1", "e2"), extraMn: fc.integer({ min: 0, max: 1_500 }), dt }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant("begin" as const), attemptId: attId, reservationId: resId, estimateMn: fc.integer({ min: 0, max: 800 }), dt }) },
  { weight: 6, arbitrary: fc.record({ t: fc.constant("commit" as const), attemptId: attId, actualMn: fc.integer({ min: 0, max: 1_500 }), dt }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("expire" as const), dt }) },
  { weight: 3, arbitrary: fc.record({ t: fc.constant("release" as const), id: resId, dt }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("rollover" as const), dt }) },
);

interface Applied {
  state: LedgerState;
  result: unknown;
}

function apply(state: LedgerState, cmd: Cmd, nowMs: number, day: string): Applied {
  switch (cmd.t) {
    case "reserve":
      return reserve(cfg, state, cmd);
    case "extend":
      return extend(cfg, state, cmd);
    case "begin":
      return beginAttempt(cfg, state, { ...cmd, model: "m", step: "s", attemptNo: 1, nowMs });
    case "commit":
      return commitAttempt(cfg, state, cmd);
    case "expire":
      return expireAttempts(cfg, state, nowMs);
    case "release":
      return release(cfg, state, cmd);
    case "rollover":
      return { state: rollover(cfg, state, day), result: null };
  }
}

/** The pool a command acts on, or null when it acts on none or on several. */
function poolOf(state: LedgerState, cmd: Cmd): Pool | null {
  switch (cmd.t) {
    case "reserve":
      return cmd.pool;
    case "extend":
    case "release":
      return state.reservations[cmd.id]?.pool ?? null;
    case "begin":
      return state.reservations[cmd.reservationId]?.pool ?? null;
    case "commit": {
      const a = state.attempts[cmd.attemptId];
      return a ? (state.reservations[a.reservationId]?.pool ?? null) : null;
    }
    default:
      return null;
  }
}

/** What the command should add to today's recorded spend, computed independently of the ledger's own charge code. */
function expectedSpend(state: LedgerState, cmd: Cmd, nowMs: number): number {
  if (cmd.t === "commit") {
    const a = state.attempts[cmd.attemptId];
    if (!a || a.status === "committed") return 0;
    return Math.max(0, cmd.actualMn - a.chargedMn);
  }
  if (cmd.t === "expire") {
    return Object.values(state.attempts)
      .filter((a) => a.status === "open" && a.startedAtMs + cfg.attemptTimeoutMs <= nowMs)
      .reduce((n, a) => n + a.estimateMn, 0);
  }
  return 0;
}

/** Plain assertion: vitest's expect is too slow to call a dozen times per generated command. */
function must(cond: boolean, what: string): void {
  if (!cond) throw new Error(`invariant violated: ${what}`);
}

function run(cmds: Cmd[], opts: { boundActuals: boolean }): void {
  let nowMs = 0;
  let dayIndex = 0;
  let state = deepFreeze(emptyLedger(utcDay(0)));
  let spentToday = 0;

  for (const raw of cmds) {
    nowMs += raw.dt;
    let cmd = raw;
    if (cmd.t === "commit" && opts.boundActuals) {
      const a = state.attempts[cmd.attemptId];
      if (a) cmd = { ...cmd, actualMn: Math.min(cmd.actualMn, a.estimateMn) };
    }
    if (cmd.t === "rollover") dayIndex += 1;
    const day = utcDay(dayIndex * DAY_MS);

    const before = state;
    const pool = poolOf(before, cmd);
    const spend = expectedSpend(before, cmd, nowMs);
    const out = apply(before, cmd, nowMs, day); // `before` is deep-frozen: a mutation throws here
    state = deepFreeze(out.state);
    if (cmd.t === "rollover") spentToday = 0;
    spentToday += spend;

    // conservation: every milli-Neuron ever granted to a reservation is held, released, or was spent from the hold
    for (const r of Object.values(state.reservations)) {
      must(r.grantedMn === r.heldMn + r.releasedMn + (r.committedMn - r.beyondHoldMn), "r.grantedMn === r.heldMn + r.releasedMn + (r.committedMn - r.beyondHoldMn)");
      must(r.heldMn >= 0, "r.heldMn >= 0");
      must(r.beyondHoldMn >= 0, "r.beyondHoldMn >= 0");
    }

    // spend is never lost: the ledger's total equals the independently tracked sum of charges
    must(committedTotalMn(state) === spentToday, "committedTotalMn(state) === spentToday");
    must(state.overrunMn <= committedTotalMn(state), "state.overrunMn <= committedTotalMn(state)");

    // cap: holds plus spend stay inside each pool's budget, except by recorded overrun
    for (const p of POOLS) {
      must(state.committedMn[p] + reservedMn(state, p) <= poolBudgetMn(cfg, p) + state.overrunMn, "state.committedMn[p] + reservedMn(state, p) <= poolBudgetMn(cfg, p) + state.overrunMn");
    }
    if (opts.boundActuals) {
      must(state.overrunMn === 0, "state.overrunMn === 0");
      must(committedTotalMn(state) <= cfg.capMn - cfg.safetyMarginMn, "committedTotalMn(state) <= cfg.capMn - cfg.safetyMarginMn");
      // every open attempt is covered: a reservation's hold is at least the sum of its open attempts' estimates
      for (const r of Object.values(state.reservations)) {
        const open = Object.values(state.attempts).filter((a) => a.reservationId === r.id && a.status === "open");
        must(open.reduce((n, a) => n + a.estimateMn, 0) <= r.heldMn, "open.reduce((n, a) => n + a.estimateMn, 0) <= r.heldMn");
      }
    }

    // admission: nothing is admitted unless it fit the pool and the key quota beforehand
    const result = out.result as { ok?: boolean; replay?: boolean } | null;
    if ((cmd.t === "reserve" || cmd.t === "extend") && result?.ok === true && result.replay === false) {
      const r = state.reservations[cmd.id]!;
      const amount = cmd.t === "reserve" ? cmd.amountMn : cmd.extraMn;
      must(amount <= availableMn(cfg, before, r.pool), "amount <= availableMn(cfg, before, r.pool)");
      must(keyUsedMn(before, r.apiKey) + amount <= cfg.keyQuotaMn, "keyUsedMn(before, r.apiKey) + amount <= cfg.keyQuotaMn");
    }

    // pool isolation: a command on one pool leaves the other untouched
    if (pool !== null) {
      const other: Pool = pool === "ingest" ? "query" : "ingest";
      must(availableMn(cfg, state, other) === availableMn(cfg, before, other), "availableMn(cfg, state, other) === availableMn(cfg, before, other)");
    }

    // idempotency: replaying the same command changes nothing
    must(JSON.stringify(apply(state, cmd, nowMs, day).state) === JSON.stringify(state), "replaying the command changed the state");
  }
}

describe("ledger-math properties", () => {
  // fast-check favours short arrays by default; these invariants only get exercised by long histories.
  const sequences = fc.array(cmdArb, { minLength: 40, maxLength: 200, size: "max" });

  it("conserves budget, never loses spend, admits only what fits, and is idempotent (overruns allowed)", () => {
    fc.assert(fc.property(sequences, (cmds) => run(cmds, { boundActuals: false })), { numRuns: 300 });
  });

  it("committed spend never exceeds cap minus safety margin when no call exceeds its estimate", () => {
    fc.assert(fc.property(sequences, (cmds) => run(cmds, { boundActuals: true })), { numRuns: 300 });
  });

  it("the generator reaches the interesting states", () => {
    // Guards against a property that passes only because nothing ever happens.
    const seen = { admitted: 0, refused: 0, overrun: 0, presumed: 0, replay: 0, carried: 0 };
    fc.assert(
      fc.property(sequences, (cmds) => {
        let nowMs = 0;
        let dayIndex = 0;
        let state = emptyLedger(utcDay(0));
        for (const cmd of cmds) {
          nowMs += cmd.dt;
          if (cmd.t === "rollover") dayIndex += 1;
          const out = apply(state, cmd, nowMs, utcDay(dayIndex * DAY_MS));
          const r = out.result as { ok?: boolean; replay?: boolean; presumed?: string[] } | null;
          if (cmd.t === "reserve" && r?.ok === true && r.replay === false) seen.admitted++;
          if (cmd.t === "reserve" && r?.ok === false) seen.refused++;
          if (r?.replay === true) seen.replay++;
          if (r?.presumed && r.presumed.length > 0) seen.presumed++;
          if (out.state.overrunMn > state.overrunMn) seen.overrun++;
          if (cmd.t === "rollover" && Object.keys(out.state.reservations).length > 0) seen.carried++;
          state = out.state;
        }
      }),
      { numRuns: 300 },
    );
    for (const [what, count] of Object.entries(seen)) expect(count, what).toBeGreaterThan(0);
  });
});
