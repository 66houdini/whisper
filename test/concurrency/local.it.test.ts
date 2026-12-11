import { expect, it } from "vitest";
import { runDriver } from "./driver";
import { httpLedger } from "./http-ledger";
import { BASE } from "./setup";

const runId = Date.now().toString(36);

for (const phase of ["overrun", "within-margin"] as const) {
  it(`parallel jobs cannot jointly overspend a real Durable Object (${phase})`, async () => {
    const ledger = httpLedger(`${BASE}/ledger/test-${runId}-${phase}`);
    try {
      const t0 = Date.now();
      const r = await runDriver(ledger, { seed: 1, jobs: 200, keys: 4, inFlight: 32, phase });
      console.log(JSON.stringify({ phase, requests: r.requests, checks: r.checks, refusals: r.refusals, maxInFlight: r.maxInFlight, committedN: r.committedMn / 1000, overrunN: r.overrunMn / 1000, wallMs: Date.now() - t0, dayRolled: r.dayRolled }));
      expect(r.violations).toEqual([]);
      expect(r.maxInFlight).toBeGreaterThanOrEqual(32);
      expect(await ledger.stored()).toEqual(await ledger.snapshot()); // storage alone rebuilds the same state
    } finally {
      await ledger.reset();
    }
  });
}
