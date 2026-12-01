import { expect, inject, it } from "vitest";
import { BASE } from "./setup";

it("the test Worker is up under wrangler dev and a run is open (spends nothing)", async () => {
  expect((await fetch(`${BASE}/health`)).status).toBe(200);
  const spend = await (await fetch(`${BASE}/spend`, { headers: { "x-it-run": inject("runId") } })).json();
  expect(spend).toEqual({ estimatedN: 0, reportedN: 0 });
});
