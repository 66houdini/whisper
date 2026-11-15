import { describe, expect, it } from "vitest";
import { fakeClock } from "../../src/core/clock";
import { LocalLedger } from "../../src/core/ledger";
import type { LedgerConfig } from "../../src/core/ledger-math";

const cfg: LedgerConfig = { capMn: 10_000, safetyMarginMn: 300, queryReserveMn: 2_000, keyQuotaMn: 5_000, attemptTimeoutMs: 1_000, tombstoneDays: 3 };
const T0 = Date.UTC(2026, 10, 13, 23, 0);
const attempt = { attemptId: "a1", reservationId: "j1", model: "m", step: "s", attemptNo: 1, estimateMn: 100 };

describe("LocalLedger", () => {
  it("rolls over to the clock's UTC day before each operation", async () => {
    const clock = fakeClock(T0);
    const l = new LocalLedger(cfg, clock);
    await l.reserve({ id: "j1", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    await l.beginAttempt(attempt);
    await l.commitAttempt({ attemptId: "a1", actualMn: 400 });
    expect(await l.ingestAvailableMn()).toBe(7_700 - 1_000);
    expect((await l.snapshot()).day).toBe("2026-11-13");
    clock.advance(2 * 3_600_000);
    expect(await l.ingestAvailableMn()).toBe(7_700 - 600); // spend reset, the remaining hold carried
    expect((await l.snapshot()).day).toBe("2026-11-14");
    expect(await l.keyAvailableMn("k")).toBe(5_000 - 600);
  });

  it("stamps attempts with the clock and expires them by it", async () => {
    const clock = fakeClock(T0);
    const l = new LocalLedger(cfg, clock);
    await l.reserve({ id: "j1", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    await l.beginAttempt(attempt);
    clock.advance(999);
    expect(await l.expireAttempts()).toEqual({ presumed: [] });
    clock.advance(1);
    expect(await l.expireAttempts()).toEqual({ presumed: ["a1"] });
  });

  it("replays are idempotent through the port", async () => {
    const l = new LocalLedger(cfg, fakeClock(T0));
    expect(await l.reserve({ id: "j1", pool: "ingest", apiKey: "k", amountMn: 1_000 })).toEqual({ ok: true, replay: false });
    expect(await l.reserve({ id: "j1", pool: "ingest", apiKey: "k", amountMn: 1_000 })).toEqual({ ok: true, replay: true });
    expect(await l.beginAttempt(attempt)).toEqual({ ok: true, replay: false });
    expect(await l.beginAttempt(attempt)).toEqual({ ok: true, replay: true });
  });

  it("snapshot is a copy", async () => {
    const l = new LocalLedger(cfg, fakeClock(T0));
    await l.reserve({ id: "j1", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    const s = await l.snapshot();
    s.reservations["j1"]!.heldMn = 0;
    expect((await l.snapshot()).reservations["j1"]!.heldMn).toBe(1_000);
  });
});
