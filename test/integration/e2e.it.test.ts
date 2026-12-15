/**
 * One end-to-end ingest through the real adapters, one Workflow step per request. Spends about 100
 * Neurons (two 62 s chunks, one cleanup call, embeddings). The content hash is salted per run, so a
 * previous run's stored outputs can never make this one look free.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { appendFileSync } from "node:fs";
import { call, fact, newRun, putAudio, runId, spendOf } from "./client";

// Its own run, so its own 300 N guard: what earlier test files spent cannot refuse its calls.
beforeAll(async () => {
  await newRun();
});

it("a two-chunk clip ingests to a ready job with every vector readable at its deterministic id", { timeout: 1_300_000 }, async () => {
  const contentHash = createHash("sha256").update(`it-${runId()}`).digest("hex");
  await putAudio(`audio/it/${contentHash}/0`, readFileSync("spike/audio/it-0.mp3"));
  await putAudio(`audio/it/${contentHash}/1`, readFileSync("spike/audio/it-1.mp3"));
  const manifest = {
    contentHash,
    totalSec: 122,
    chunks: [
      { index: 0, startSec: 0, durationSec: 62 },
      { index: 1, startSec: 60, durationSec: 62 },
    ],
  };
  const start = await call<{ admission: string; started: boolean; error?: string }>("/e2e/start", { manifest });
  expect(start.status).toBe(200);
  expect(start.body).toMatchObject({ admission: "started", started: true });

  let done = false;
  const trail: string[] = [];
  const deadline = Date.now() + 840_000;
  for (let i = 0; i < 400 && !done && Date.now() < deadline; i++) {
    const r = await call<{ done: boolean; outcome: unknown; step: { name: string; calls: number; retry?: string } | null; error?: string }>("/e2e/step");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    done = r.body.done;
    const b = r.body as typeof r.body & { estimatedN?: number; failure?: { step: string; error: string } | null };
    if (r.body.step) trail.push(`${r.body.step.name}${r.body.step.retry ? ` (retry: ${r.body.step.retry.slice(0, 80)})` : ""} @${b.estimatedN?.toFixed(1)}N`);
    if (b.failure && !trail.some((t) => t.startsWith("FAILURE"))) trail.push(`FAILURE ${b.failure.step}: ${b.failure.error}`);
    if (b.failure) break; // a failed run: record why and stop, instead of waiting out the release
    if (r.body.step?.retry) await new Promise((res) => setTimeout(res, 10_000)); // e.g. vectors not visible yet
  }
  fact("e2e.trail", trail);
  expect(done).toBe(true);

  type Check = { state: string; ids: string[]; readable: string[]; ledgerSpentN: number; reportedN: number; stepCalls: Record<string, number> };
  let check = await call<Check>("/e2e/check");
  expect(check.body.state).toBe("ready");
  expect(check.body.ids.length).toBeGreaterThan(0);
  // verify read every vector back before "ready". Record whether a later read still sees them all, and
  // if not, how long until it does: Vectorize promises eventual visibility, not stable read-your-writes.
  const readAll = (c: Check) => c.readable.length === c.ids.length;
  fact("e2e.readableAfterReady", `${check.body.readable.length} of ${check.body.ids.length}`);
  const t0 = Date.now();
  while (!readAll(check.body) && Date.now() - t0 < 300_000) {
    await new Promise((r) => setTimeout(r, 10_000));
    check = await call<Check>("/e2e/check");
  }
  fact("e2e.secondsUntilReadableAgain", readAll(check.body) ? Math.round((Date.now() - t0) / 1000) : "not within 300 s");
  expect(check.body.readable.slice().sort()).toEqual(check.body.ids.slice().sort());
  // Spend is never under-counted: what the ledger recorded covers what Workers AI reported.
  expect(check.body.ledgerSpentN).toBeGreaterThanOrEqual(check.body.reportedN - 0.001);
  // Every step stayed within the Free plan's 50 calls per invocation, in the real runtime.
  const calls = Object.values(check.body.stepCalls);
  expect(calls.length).toBeGreaterThan(0);
  expect(Math.max(...calls)).toBeLessThanOrEqual(50);
  fact("e2e.stepCalls", check.body.stepCalls);
  fact("e2e.ledgerVsReportedN", { ledger: check.body.ledgerSpentN, reported: check.body.reportedN });
});

afterAll(async () => {
  await call("/cleanup");
  const s = await spendOf(runId());
  appendFileSync("docs/integration-spend.md", `| ${new Date().toISOString().slice(0, 16).replace("T", " ")} | ${runId()} (end to end) | ${s.estimatedN.toFixed(2)} | ${s.reportedN.toFixed(2)} |
`);
});
