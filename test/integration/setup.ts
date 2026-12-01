/** Starts `wrangler dev` with the integration config, opens a run, and logs the run's spend at the end. */
import { execSync, spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import type { GlobalSetupContext } from "vitest/node";

export const BASE = "http://127.0.0.1:8799";
let dev: ChildProcess | undefined;

async function waitForHealth(timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error("wrangler dev did not come up");
    await new Promise((r) => setTimeout(r, 1_000));
  }
}

export default async function setup({ provide }: GlobalSetupContext) {
  execSync("bash scripts/it-clips.sh", { stdio: "inherit" });
  dev = spawn("pnpm", ["exec", "wrangler", "dev", "-c", "wrangler.integration.jsonc", "--port", "8799", "--ip", "127.0.0.1"], { shell: true, stdio: "ignore" });
  await waitForHealth(180_000);
  const { runId } = (await (await fetch(`${BASE}/reset`, { method: "POST" })).json()) as { runId: string };
  provide("runId", runId);
  await fetch(`${BASE}/wipe`, { method: "POST", headers: { "x-it-run": runId } });

  return async () => {
    try {
      const spend = (await (await fetch(`${BASE}/spend`, { headers: { "x-it-run": runId } })).json()) as { estimatedN: number; reportedN: number };
      const log = "docs/integration-spend.md";
      if (!existsSync(log)) {
        writeFileSync(log, "# Integration test spend\n\nOne line per `pnpm test:integration` run. Estimated is what the budget guard admitted; reported is `usage.neurons` from Workers AI (bge has no usage, so its share is priced from tokens). Compare with the Workers AI dashboard for the day.\n\n| Date (UTC) | Run | Estimated N | Reported N |\n|---|---|---|---|\n");
      }
      appendFileSync(log, `| ${new Date().toISOString().slice(0, 16).replace("T", " ")} | ${runId} | ${spend.estimatedN.toFixed(2)} | ${spend.reportedN.toFixed(2)} |\n`);
    } finally {
      if (dev?.pid) {
        if (process.platform === "win32") execSync(`taskkill /pid ${dev.pid} /T /F`, { stdio: "ignore" });
        else dev.kill("SIGTERM");
      }
    }
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    runId: string;
  }
}
