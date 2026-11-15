import { describe, expect, it } from "vitest";
import {
  beginAttempt,
  commitAttempt,
  committedTotalMn,
  emptyLedger,
  expireAttempts,
  release,
  reserve,
  reservedMn,
  rollover,
  type LedgerConfig,
  type LedgerState,
} from "../../src/core/ledger-math";

// Review finding C1: rollover dropped the records that make replays idempotent.
const cfg: LedgerConfig = {
  capMn: 10_000,
  safetyMarginMn: 300,
  queryReserveMn: 2_000,
  keyQuotaMn: 5_000,
  attemptTimeoutMs: 1_000,
  tombstoneDays: 3,
};
const D1 = "2026-11-13";
const res = (s: LedgerState) => reserve(cfg, s, { id: "j1", pool: "ingest", apiKey: "k1", amountMn: 1_000 });
const begin = (s: LedgerState, nowMs = 0) =>
  beginAttempt(cfg, s, { attemptId: "a1", reservationId: "j1", model: "m", step: "s", attemptNo: 1, estimateMn: 100, nowMs });

describe("replay after rollover", () => {
  it("a replayed begin and commit after midnight do not charge again", () => {
    let s = res(emptyLedger(D1)).state;
    s = begin(s).state;
    s = commitAttempt(cfg, s, { attemptId: "a1", actualMn: 100 }).state;
    s = rollover(cfg, s, "2026-11-14");
    const b = begin(s, 5_000);
    expect(b.result).toEqual({ ok: true, replay: true });
    const c = commitAttempt(cfg, b.state, { attemptId: "a1", actualMn: 100 });
    expect(c.result).toMatchObject({ ok: true, replay: true });
    expect(committedTotalMn(c.state)).toBe(0);
    expect(c.state.reservations["j1"]!.committedMn).toBe(100);
  });

  it("a replayed reserve after midnight does not re-hold a released reservation", () => {
    let s = res(emptyLedger(D1)).state;
    s = release(cfg, s, { id: "j1" }).state;
    s = rollover(cfg, s, "2026-11-14");
    const r = res(s);
    expect(r.result).toEqual({ ok: false, reason: "released" });
    expect(reservedMn(r.state, "ingest")).toBe(0);
    expect(release(cfg, r.state, { id: "j1" }).result).toEqual({ ok: true, replay: true, releasedMn: 0 });
  });

  it("a late commit after midnight on a presumed attempt still records the extra spend, on the new day", () => {
    let s = res(emptyLedger(D1)).state;
    s = begin(s).state;
    s = expireAttempts(cfg, s, 1_000).state;
    s = release(cfg, s, { id: "j1" }).state;
    s = rollover(cfg, s, "2026-11-14");
    const c = commitAttempt(cfg, s, { attemptId: "a1", actualMn: 400 });
    expect(c.result).toEqual({ ok: true, replay: false, overrunMn: 300 });
    expect(committedTotalMn(c.state)).toBe(300);
    expect(c.state.overrunMn).toBe(300);
  });

  it("a reservation is kept as long as any of its attempts, so a late commit stays replay-safe", () => {
    // Found by the property test: the reservation closed on day 1, its presumed attempt was committed
    // late on day 3, and the reservation expiring first took the attempt with it.
    let s = res(emptyLedger(D1)).state;
    s = begin(s).state;
    s = expireAttempts(cfg, s, 1_000).state;
    s = release(cfg, s, { id: "j1" }).state;
    s = rollover(cfg, s, "2026-11-14");
    s = rollover(cfg, s, "2026-11-15");
    s = commitAttempt(cfg, s, { attemptId: "a1", actualMn: 150 }).state;
    s = rollover(cfg, s, "2026-11-17");
    s = rollover(cfg, s, "2026-11-18");
    expect(s.attempts["a1"]).toBeDefined();
    expect(s.reservations["j1"]).toBeDefined();
    expect(commitAttempt(cfg, s, { attemptId: "a1", actualMn: 150 }).result).toMatchObject({ ok: true, replay: true });
    s = rollover(cfg, s, "2026-11-19");
    expect(s.attempts["a1"]).toBeUndefined();
    expect(s.reservations["j1"]).toBeUndefined();
  });

  it("keeps finished records for tombstoneDays after they close, then drops them", () => {
    let s = res(emptyLedger(D1)).state;
    s = release(cfg, s, { id: "j1" }).state;
    for (const day of ["2026-11-14", "2026-11-15", "2026-11-16"]) {
      s = rollover(cfg, s, day);
      expect(s.reservations["j1"], day).toBeDefined();
    }
    s = rollover(cfg, s, "2026-11-17");
    expect(s.reservations["j1"]).toBeUndefined();
  });
});

describe("conflicting replays (review I7)", () => {
  it("a reserve that reuses an id with different parameters is a conflict, not a replay", () => {
    const s = res(emptyLedger(D1)).state;
    const r = reserve(cfg, s, { id: "j1", pool: "query", apiKey: "k1", amountMn: 1_000 });
    expect(r.result).toEqual({ ok: false, reason: "conflict" });
    expect(reserve(cfg, s, { id: "j1", pool: "ingest", apiKey: "k1", amountMn: 999 }).result).toEqual({ ok: false, reason: "conflict" });
    expect(r.state).toBe(s);
  });

  it("a begin that reuses an attempt id with different parameters is a conflict; nowMs may differ", () => {
    const s = begin(res(emptyLedger(D1)).state, 0).state;
    expect(begin(s, 999).result).toEqual({ ok: true, replay: true });
    const other = beginAttempt(cfg, s, { attemptId: "a1", reservationId: "j1", model: "m", step: "s", attemptNo: 2, estimateMn: 100, nowMs: 0 });
    expect(other.result).toEqual({ ok: false, reason: "conflict" });
  });
});

describe("key quota ceiling (review I1)", () => {
  it("a reservation larger than one key's whole daily quota is refused as never fitting", () => {
    const r = reserve(cfg, emptyLedger(D1), { id: "big", pool: "ingest", apiKey: "k1", amountMn: 5_001 });
    expect(r.result).toEqual({ ok: false, reason: "exceeds_daily_budget" });
  });
});
