import { describe, expect, it } from "vitest";
import {
  availableMn,
  beginAttempt,
  commitAttempt,
  committedTotalMn,
  emptyLedger,
  expireAttempts,
  extend,
  isOverCap,
  keyUsedMn,
  poolBudgetMn,
  release,
  reserve,
  reservedMn,
  rollover,
  type LedgerConfig,
  type LedgerState,
} from "../../src/core/ledger-math";
import { deepFreeze } from "./helpers";

const cfg: LedgerConfig = { capMn: 10_000, safetyMarginMn: 300, queryReserveMn: 2_000, keyQuotaMn: 5_000, attemptTimeoutMs: 1_000, tombstoneDays: 3 };
const DAY = "2026-11-13";
const fresh = (): LedgerState => deepFreeze(emptyLedger(DAY));

/** Applies an op to a frozen state and re-freezes the result, so any mutation throws. */
function step<R>(out: { state: LedgerState; result: R }): { state: LedgerState; result: R } {
  return { state: deepFreeze(out.state), result: out.result };
}
const res = (s: LedgerState, id: string, amountMn: number, pool: "ingest" | "query" = "ingest", apiKey = "k1") =>
  step(reserve(cfg, s, { id, pool, apiKey, amountMn }));
const begin = (s: LedgerState, attemptId: string, reservationId: string, estimateMn: number, nowMs = 0) =>
  step(beginAttempt(cfg, s, { attemptId, reservationId, model: "m", step: "transcribe:0", attemptNo: 1, estimateMn, nowMs }));
const commit = (s: LedgerState, attemptId: string, actualMn: number) => step(commitAttempt(cfg, s, { attemptId, actualMn }));

describe("pools", () => {
  it("splits the cap into ingestion and query budgets around the safety margin", () => {
    expect(poolBudgetMn(cfg, "ingest")).toBe(7_700);
    expect(poolBudgetMn(cfg, "query")).toBe(2_000);
    expect(availableMn(cfg, fresh(), "ingest")).toBe(7_700);
    expect(availableMn(cfg, fresh(), "query")).toBe(2_000);
  });

  it("keeps ingestion and query budgets separate", () => {
    const a = res(fresh(), "j1", 4_000, "ingest", "k1");
    const b = res(a.state, "j2", 3_700, "ingest", "k2");
    expect(b.result).toEqual({ ok: true, replay: false });
    expect(availableMn(cfg, b.state, "ingest")).toBe(0);
    expect(availableMn(cfg, b.state, "query")).toBe(2_000);
    expect(res(b.state, "q1", 500, "query", "k3").result).toEqual({ ok: true, replay: false });
  });
});

describe("reserve", () => {
  it("admits when the amount fits the pool and the key quota", () => {
    const a = res(fresh(), "j1", 1_000);
    expect(a.result).toEqual({ ok: true, replay: false });
    expect(reservedMn(a.state, "ingest")).toBe(1_000);
    expect(availableMn(cfg, a.state, "ingest")).toBe(6_700);
    expect(keyUsedMn(a.state, "k1")).toBe(1_000);
  });

  it("refuses an amount larger than the whole pool budget", () => {
    const a = res(fresh(), "j1", 7_701, "ingest", "big");
    expect(a.result).toEqual({ ok: false, reason: "exceeds_daily_budget" });
    expect(a.state).toEqual(fresh());
  });

  it("refuses when the pool cannot cover it", () => {
    const a = res(fresh(), "j1", 4_000, "ingest", "k1");
    const b = res(a.state, "j2", 3_701, "ingest", "k2");
    expect(b.result).toEqual({ ok: false, reason: "insufficient_pool" });
    expect(b.state).toEqual(a.state);
  });

  it("refuses when the key quota cannot cover it", () => {
    const a = res(fresh(), "j1", 3_000);
    const b = res(a.state, "j2", 2_001);
    expect(b.result).toEqual({ ok: false, reason: "key_quota" });
    expect(res(a.state, "j2", 2_000).result).toEqual({ ok: true, replay: false });
  });

  it("is idempotent on reservation id", () => {
    const a = res(fresh(), "j1", 1_000);
    const b = res(a.state, "j1", 1_000);
    expect(b.result).toEqual({ ok: true, replay: true });
    expect(b.state).toEqual(a.state);
  });

  it("refuses to reuse a released reservation id", () => {
    const a = res(fresh(), "j1", 1_000);
    const b = step(release(cfg, a.state, { id: "j1" }));
    expect(res(b.state, "j1", 1_000).result).toEqual({ ok: false, reason: "released" });
  });
});

describe("extend", () => {
  it("adds to the hold when the pool and key allow, once per extension id", () => {
    const a = res(fresh(), "j1", 1_000);
    const b = step(extend(cfg, a.state, { id: "j1", extensionId: "e1", extraMn: 500 }));
    expect(b.result).toEqual({ ok: true, replay: false });
    expect(b.state.reservations["j1"]).toMatchObject({ grantedMn: 1_500, heldMn: 1_500 });
    const c = step(extend(cfg, b.state, { id: "j1", extensionId: "e1", extraMn: 500 }));
    expect(c.result).toEqual({ ok: true, replay: true });
    expect(c.state).toEqual(b.state);
  });

  it("refuses when the pool or the key cannot cover it", () => {
    const a = res(fresh(), "j1", 4_000);
    expect(step(extend(cfg, a.state, { id: "j1", extensionId: "e1", extraMn: 1_001 })).result).toEqual({ ok: false, reason: "key_quota" });
    const b = res(a.state, "j2", 3_700, "ingest", "k2");
    expect(step(extend(cfg, b.state, { id: "j1", extensionId: "e1", extraMn: 1 })).result).toEqual({ ok: false, reason: "insufficient_pool" });
  });
});

describe("attempts", () => {
  it("runs a job lifecycle: reserve, two attempts, release the remainder", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400).state;
    const c1 = commit(s, "a1", 350);
    expect(c1.result).toEqual({ ok: true, replay: false, overrunMn: 0 });
    s = begin(c1.state, "a2", "j1", 400).state;
    s = commit(s, "a2", 400).state;
    const r = step(release(cfg, s, { id: "j1" }));
    expect(r.result).toEqual({ ok: true, replay: false, releasedMn: 250 });
    expect(availableMn(cfg, r.state, "ingest")).toBe(7_700 - 750);
    expect(committedTotalMn(r.state)).toBe(750);
    expect(reservedMn(r.state, "ingest")).toBe(0);
    expect(keyUsedMn(r.state, "k1")).toBe(750);
  });

  it("refuses an attempt the remaining hold cannot cover, counting other open attempts", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 700).state;
    const b = begin(s, "a2", "j1", 301);
    expect(b.result).toEqual({ ok: false, reason: "insufficient_hold" });
    expect(b.state).toEqual(s);
    expect(begin(s, "a2", "j1", 300).result).toEqual({ ok: true, replay: false });
  });

  it("beginAttempt and commitAttempt are idempotent on attempt id", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400).state;
    const again = begin(s, "a1", "j1", 400);
    expect(again.result).toEqual({ ok: true, replay: true });
    expect(again.state).toEqual(s);
    const c1 = commit(s, "a1", 300);
    const c2 = commit(c1.state, "a1", 300);
    expect(c2.result).toEqual({ ok: true, replay: true, overrunMn: 0 });
    expect(c2.state).toEqual(c1.state);
  });

  it("records an over-estimate commit in full and reports the overrun", () => {
    let s = res(fresh(), "j1", 500).state;
    s = begin(s, "a1", "j1", 400).state;
    const c = commit(s, "a1", 650);
    expect(c.result).toEqual({ ok: true, replay: false, overrunMn: 250 });
    expect(c.state.reservations["j1"]).toMatchObject({ heldMn: 0, committedMn: 650, beyondHoldMn: 150 });
    expect(c.state.overrunMn).toBe(150);
    expect(committedTotalMn(c.state)).toBe(650);
    expect(availableMn(cfg, c.state, "ingest")).toBe(7_700 - 650);
  });

  it("charges a lost attempt at its estimate after the timeout, and the retry again", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400, 0).state;
    const early = step(expireAttempts(cfg, s, 999));
    expect(early.result).toEqual({ presumed: [] });
    expect(early.state).toEqual(s);
    const e = step(expireAttempts(cfg, s, 1_000));
    expect(e.result).toEqual({ presumed: ["a1"] });
    expect(e.state.attempts["a1"]).toMatchObject({ status: "presumed", chargedMn: 400 });
    s = begin(e.state, "a2", "j1", 400, 1_000).state;
    s = commit(s, "a2", 400).state;
    expect(s.reservations["j1"]).toMatchObject({ committedMn: 800, heldMn: 200 });
  });

  it("a late commit on a presumed attempt charges only what exceeds the presumed amount", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400, 0).state;
    s = step(expireAttempts(cfg, s, 5_000)).state;
    const lower = commit(s, "a1", 300);
    expect(lower.result).toEqual({ ok: true, replay: false, overrunMn: 0 });
    expect(lower.state.reservations["j1"]!.committedMn).toBe(400);
    const higher = commit(s, "a1", 450);
    expect(higher.result).toEqual({ ok: true, replay: false, overrunMn: 50 });
    expect(higher.state.reservations["j1"]!.committedMn).toBe(450);
    expect(higher.state.attempts["a1"]).toMatchObject({ status: "committed", chargedMn: 450 });
  });
});

describe("release", () => {
  it("refuses while an attempt is open", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400).state;
    const r = step(release(cfg, s, { id: "j1" }));
    expect(r.result).toEqual({ ok: false, reason: "open_attempts" });
    expect(r.state).toEqual(s);
  });

  it("is idempotent", () => {
    const a = res(fresh(), "j1", 1_000);
    const r1 = step(release(cfg, a.state, { id: "j1" }));
    expect(r1.result).toEqual({ ok: true, replay: false, releasedMn: 1_000 });
    const r2 = step(release(cfg, r1.state, { id: "j1" }));
    expect(r2.result).toEqual({ ok: true, replay: true, releasedMn: 0 });
    expect(r2.state).toEqual(r1.state);
    expect(availableMn(cfg, r2.state, "ingest")).toBe(7_700);
  });
});

describe("rollover", () => {
  it("resets committed totals, carries open holds, and keeps finished records", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = res(s, "j2", 500, "ingest", "k2").state;
    s = begin(s, "a1", "j1", 400).state;
    s = commit(s, "a1", 400).state;
    s = begin(s, "a2", "j1", 300).state;
    s = step(release(cfg, s, { id: "j2" })).state;
    const next = deepFreeze(rollover(cfg, s, "2026-11-14"));
    expect(next.day).toBe("2026-11-14");
    expect(committedTotalMn(next)).toBe(0);
    expect(next.overrunMn).toBe(0);
    expect(reservedMn(next, "ingest")).toBe(600);
    expect(availableMn(cfg, next, "ingest")).toBe(7_100);
    expect(keyUsedMn(next, "k1")).toBe(600);
    // finished records stay as tombstones so replays after midnight are recognised
    expect(Object.keys(next.reservations).sort()).toEqual(["j1", "j2"]);
    expect(next.reservations["j2"]).toMatchObject({ status: "released", heldMn: 0 });
    expect(Object.keys(next.attempts).sort()).toEqual(["a1", "a2"]);
    expect(next.attempts["a1"]).toMatchObject({ status: "committed" });
    const c = commit(next, "a2", 300);
    expect(committedTotalMn(c.state)).toBe(300);
  });
});

describe("isOverCap", () => {
  it("is false in normal operation and true once committed spend passes the cap", () => {
    const small: LedgerConfig = { ...cfg, capMn: 1_000, safetyMarginMn: 100, queryReserveMn: 200, keyQuotaMn: 1_000 };
    let s = deepFreeze(reserve(small, fresh(), { id: "j1", pool: "ingest", apiKey: "k", amountMn: 700 }).state);
    s = deepFreeze(
      beginAttempt(small, s, { attemptId: "a1", reservationId: "j1", model: "m", step: "s", attemptNo: 1, estimateMn: 700, nowMs: 0 }).state,
    );
    expect(isOverCap(small, s)).toBe(false);
    s = commitAttempt(small, s, { attemptId: "a1", actualMn: 1_001 }).state;
    expect(isOverCap(small, s)).toBe(true);
  });
});

describe("review focus", () => {
  it("rejects invalid amounts", () => {
    const s = res(fresh(), "j1", 1_000).state;
    const withAttempt = begin(s, "a1", "j1", 100).state;
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => reserve(cfg, s, { id: "x", pool: "ingest", apiKey: "k", amountMn: bad })).toThrow(RangeError);
      expect(() => extend(cfg, s, { id: "j1", extensionId: "e", extraMn: bad })).toThrow(RangeError);
      expect(() =>
        beginAttempt(cfg, s, { attemptId: "x", reservationId: "j1", model: "m", step: "s", attemptNo: 1, estimateMn: bad, nowMs: 0 }),
      ).toThrow(RangeError);
      expect(() => commitAttempt(cfg, withAttempt, { attemptId: "a1", actualMn: bad })).toThrow(RangeError);
    }
  });

  it("unknown ids are refused without throwing", () => {
    const s = fresh();
    expect(extend(cfg, s, { id: "nope", extensionId: "e", extraMn: 1 })).toEqual({ state: s, result: { ok: false, reason: "unknown_reservation" } });
    expect(
      beginAttempt(cfg, s, { attemptId: "a", reservationId: "nope", model: "m", step: "s", attemptNo: 1, estimateMn: 1, nowMs: 0 }),
    ).toEqual({ state: s, result: { ok: false, reason: "unknown_reservation" } });
    expect(commitAttempt(cfg, s, { attemptId: "nope", actualMn: 1 })).toEqual({ state: s, result: { ok: false, reason: "unknown_attempt" } });
    expect(release(cfg, s, { id: "nope" })).toEqual({ state: s, result: { ok: false, reason: "unknown_reservation" } });
  });

  it("time going backwards is a no-op", () => {
    let s = res(fresh(), "j1", 1_000).state;
    s = begin(s, "a1", "j1", 400, 10_000).state;
    expect(rollover(cfg, s, "2026-11-12")).toBe(s);
    expect(rollover(cfg, s, DAY)).toBe(s);
    const e = step(expireAttempts(cfg, s, 5_000));
    expect(e.result).toEqual({ presumed: [] });
    expect(e.state).toEqual(s);
  });
});
