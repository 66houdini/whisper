/**
 * The concurrency run against the deployed ledger (M5): the same driver as the local run, through
 * /v1/debug/ledger on a test-<runId> object. Needs CONCURRENCY_TEST="1" on the deployed Worker.
 * Spends no Neurons. Reads the API target like the CLI (WHISPER_URL/WHISPER_KEY, else .whisper.json)
 * and never prints it.
 */
import { existsSync, readFileSync } from "node:fs";
import { runDriver } from "../test/concurrency/driver";
import { httpLedger } from "../test/concurrency/http-ledger";

function target(): { url: string; token: string } {
  if (process.env["WHISPER_URL"] && process.env["WHISPER_KEY"]) return { url: process.env["WHISPER_URL"], token: process.env["WHISPER_KEY"] };
  if (existsSync(".whisper.json")) return JSON.parse(readFileSync(".whisper.json", "utf8")) as { url: string; token: string };
  throw new Error("set WHISPER_URL and WHISPER_KEY, or create .whisper.json");
}

async function main(): Promise<void> {
  const api = target();
  const runId = Date.now().toString(36);
  let failed = false;
  for (const phase of ["overrun", "within-margin"] as const) {
    const ledger = httpLedger(`${api.url.replace(/\/$/, "")}/v1/debug/ledger/${runId}-${phase}`, { authorization: `Bearer ${api.token}` });
    try {
      const t0 = Date.now();
      const r = await runDriver(ledger, { seed: 1, jobs: 300, keys: 4, inFlight: 32, phase });
      const stored = await ledger.stored();
      const snap = await ledger.snapshot();
      const storageMatches = JSON.stringify(stored) === JSON.stringify(snap);
      console.log(JSON.stringify({ phase, object: `test-${runId}-${phase}`, requests: r.requests, checks: r.checks, refusals: r.refusals, maxInFlight: r.maxInFlight, committedN: r.committedMn / 1000, overrunN: r.overrunMn / 1000, wallMs: Date.now() - t0, dayRolled: r.dayRolled, storageMatches, violations: r.violations }));
      if (r.violations.length || !storageMatches) failed = true;
    } finally {
      await ledger.reset();
    }
  }
  if (failed) process.exitCode = 1;
}

void main();
