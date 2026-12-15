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

it("parallel questions cannot jointly overspend the query pool of a real Durable Object", async () => {
  const ledger = httpLedger(`${BASE}/ledger/test-${runId}-query`);
  try {
    const t0 = Date.now();
    const r = await runDriver(ledger, { seed: 1, jobs: 200, keys: 4, inFlight: 32, phase: "overrun", pool: "query" });
    console.log(JSON.stringify({ phase: "query", requests: r.requests, refusals: r.refusals, maxInFlight: r.maxInFlight, committedN: r.committedMn / 1000, overrunN: r.overrunMn / 1000, wallMs: Date.now() - t0, dayRolled: r.dayRolled }));
    expect(r.violations).toEqual([]);
    expect(r.maxInFlight).toBeGreaterThanOrEqual(32);
    expect(await ledger.stored()).toEqual(await ledger.snapshot());
  } finally {
    await ledger.reset();
  }
});

it("the ledger's debug methods refuse a name that is not the object's own, or not a test name", async () => {
  const at = `${BASE}/ledger/test-${runId}-guard`;
  for (const other of ["global", `test-${runId}-other`, ""]) {
    const r = (await (await fetch(`${at}/_resetAs?name=${encodeURIComponent(other)}`, { method: "POST" })).json()) as { refused: boolean };
    expect(r.refused, other).toBe(true);
  }
  // Production names fail the pattern even when they are the object's own.
  const g = (await (await fetch(`${BASE}/ledger/global/_resetAs?name=global`, { method: "POST" })).json()) as { refused: boolean };
  expect(g.refused).toBe(true);
  expect((await (await fetch(`${at}/_reset`, { method: "POST" })).json())).toEqual({ reset: true });
});
