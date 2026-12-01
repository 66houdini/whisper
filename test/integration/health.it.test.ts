import { expect, inject, it } from "vitest";
import { BASE } from "./setup";

it("the test Worker is up under wrangler dev, a run is open, and its spend is inside the 300 N guard", async () => {
  expect((await fetch(`${BASE}/health`)).status).toBe(200);
  const spend = (await (await fetch(`${BASE}/spend`, { headers: { "x-it-run": inject("runId") } })).json()) as { estimatedN: number; reportedN: number };
  expect(spend.estimatedN).toBeGreaterThanOrEqual(0);
  expect(spend.estimatedN).toBeLessThanOrEqual(300);
  expect(spend.reportedN).toBeLessThanOrEqual(spend.estimatedN + 0.001);
});
