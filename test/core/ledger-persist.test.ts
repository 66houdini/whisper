import { describe, expect, it } from "vitest";
import { fakeClock } from "../../src/core/clock";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";

describe("LocalLedger state export and restore", () => {
  it("a ledger restored from exported state carries on exactly where the first left off", async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 11, 10));
    const a = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
    await a.reserve({ id: "j1:run1", pool: "ingest", apiKey: "k", amountMn: 50_000 });
    await a.beginAttempt({ attemptId: "x1", reservationId: "j1:run1", model: "m", step: "s", attemptNo: 1, estimateMn: 10_000 });
    const saved = JSON.parse(JSON.stringify(a.exportState()));
    const b = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock, saved);
    expect(await b.snapshot()).toEqual(await a.snapshot());
    expect(await b.beginAttempt({ attemptId: "x1", reservationId: "j1:run1", model: "m", step: "s", attemptNo: 1, estimateMn: 10_000 })).toEqual({ ok: true, replay: true });
    expect(await b.commitAttempt({ attemptId: "x1", actualMn: 9_000 })).toMatchObject({ ok: true, replay: false });
  });

  it("exported state is a copy", async () => {
    const a = new LocalLedger(DEFAULT_LEDGER_CONFIG, fakeClock(0));
    await a.reserve({ id: "r", pool: "ingest", apiKey: "k", amountMn: 1_000 });
    const s = a.exportState();
    s.reservations["r"]!.heldMn = 0;
    expect((await a.snapshot()).reservations["r"]!.heldMn).toBe(1_000);
  });
});
