import { describe, expect, it } from "vitest";
import { fakeClock } from "../../src/core/clock";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG, poolBudgetMn } from "../../src/core/ledger-math";
import type { Ledger } from "../../src/core/ports";
import { runDriver, type DriverOptions } from "./driver";

const OPTS: DriverOptions = { seed: 1, jobs: 200, keys: 4, inFlight: 32, phase: "overrun" };
const fresh = () => new LocalLedger(DEFAULT_LEDGER_CONFIG, fakeClock(Date.UTC(2026, 11, 12, 9)));

describe("concurrency driver", () => {
  it("a correct ledger shows no violations in either phase", async () => {
    for (const phase of ["overrun", "within-margin"] as const) {
      const r = await runDriver(fresh(), { ...OPTS, phase });
      expect(r.violations, phase).toEqual([]);
      expect(r.committedMn).toBe(r.driverCommittedMn);
      expect(r.demandMn).toBeGreaterThanOrEqual(2 * poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest"));
      expect(r.refusals["insufficient_pool"] ?? 0, "demand must exceed the pool").toBeGreaterThan(0);
      expect(r.maxInFlight).toBeGreaterThanOrEqual(32);
    }
  });

  it("the driver catches a ledger that admits past the pool", async () => {
    // The ledger under test believes the day is three times larger than it is.
    const lax = new LocalLedger({ ...DEFAULT_LEDGER_CONFIG, capMn: 3 * DEFAULT_LEDGER_CONFIG.capMn }, fakeClock(Date.UTC(2026, 11, 12, 9)));
    const r = await runDriver(lax, OPTS);
    expect(r.violations.some((v) => v.startsWith("accounting"))).toBe(true);
  });

  it("the driver catches a lost commit", async () => {
    const l = fresh();
    let n = 0;
    const lossy: Ledger = Object.assign(Object.create(l) as Ledger, {
      commitAttempt: async (a: Parameters<Ledger["commitAttempt"]>[0]) => (++n % 50 === 0 ? { ok: true as const, replay: false, overrunMn: 0 } : l.commitAttempt(a)),
    });
    const r = await runDriver(lossy, OPTS);
    expect(r.violations.some((v) => v.startsWith("total"))).toBe(true);
  });

  it("within-margin keeps total overrun under 300 N and checks the cap", async () => {
    const r = await runDriver(fresh(), { ...OPTS, phase: "within-margin" });
    expect(r.overrunMn).toBeLessThanOrEqual(DEFAULT_LEDGER_CONFIG.safetyMarginMn);
    expect(r.violations.filter((v) => v.startsWith("cap"))).toEqual([]);
    expect(r.checks).toBeGreaterThan(OPTS.jobs); // every job is checked at least once, admitted ones several times
  });

  it("the query pool: a correct ledger shows no violations, and demand exceeds the pool", async () => {
    const r = await runDriver(fresh(), { ...OPTS, pool: "query" });
    expect(r.violations).toEqual([]);
    expect(r.committedMn).toBe(r.driverCommittedMn);
    expect(r.demandMn).toBeGreaterThanOrEqual(2 * poolBudgetMn(DEFAULT_LEDGER_CONFIG, "query"));
    expect(r.refusals["insufficient_pool"] ?? 0).toBeGreaterThan(0);
  });

  it("the driver catches a ledger that ignores the query pool's cap", async () => {
    const lax = new LocalLedger({ ...DEFAULT_LEDGER_CONFIG, queryReserveMn: 3 * DEFAULT_LEDGER_CONFIG.queryReserveMn }, fakeClock(Date.UTC(2026, 11, 12, 9)));
    const r = await runDriver(lax, { ...OPTS, pool: "query" });
    expect(r.violations.some((v) => v.startsWith("accounting"))).toBe(true);
  });

  it("is deterministic for a seed against the in-process ledger", async () => {
    const a = await runDriver(fresh(), OPTS);
    const b = await runDriver(fresh(), OPTS);
    expect(a.committedMn).toBe(b.committedMn);
    expect(a.refusals).toEqual(b.refusals);
  });
});
