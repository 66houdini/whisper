/**
 * A session on the test environment's Worker for M7's offline scoring: starts `wrangler dev` with the
 * integration config (as test/integration/setup.ts does), opens a run with a real-spend cap, and logs the
 * run's spend to docs/integration-spend.md when stopped. Never touches production.
 */
import { execSync, spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const BASE = "http://127.0.0.1:8799";

export interface ItSession {
  call<T>(path: string, body?: unknown): Promise<T>;
  putAudio(key: string, bytes: Uint8Array): Promise<void>;
  spend(): Promise<{ estimatedN: number; reportedN: number }>;
  stop(): Promise<void>;
  runId: string;
}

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

export async function startItSession(realCapN: number, opts: { budgetN?: number; label: string }): Promise<ItSession> {
  const dev = spawn("pnpm", ["exec", "wrangler", "dev", "-c", "wrangler.integration.jsonc", "--port", "8799", "--ip", "127.0.0.1"], { shell: true, stdio: "ignore" });
  const kill = () => {
    if (!dev.pid) return;
    if (process.platform === "win32") execSync(`taskkill /pid ${dev.pid} /T /F`, { stdio: "ignore" });
    else dev.kill("SIGTERM");
  };
  try {
    await waitForHealth(300_000);
  } catch (e) {
    kill();
    throw e;
  }
  const { runId } = (await (await fetch(`${BASE}/reset`, { method: "POST", body: JSON.stringify({ realCapN, budgetN: opts.budgetN }) })).json()) as { runId: string };
  const headers = { "x-it-run": runId, "content-type": "application/json" };
  const spend = async () => (await (await fetch(`${BASE}/spend`, { headers })).json()) as { estimatedN: number; reportedN: number };
  return {
    runId,
    async call<T>(path: string, body?: unknown): Promise<T> {
      const init: RequestInit = { method: "POST", headers, signal: AbortSignal.timeout(300_000) };
      if (body !== undefined) init.body = JSON.stringify(body);
      const r = await fetch(`${BASE}${path}`, init);
      const out = (await r.json()) as T;
      if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${JSON.stringify(out)}`);
      return out;
    },
    async putAudio(key, bytes) {
      const r = await fetch(`${BASE}/audio/${encodeURIComponent(key)}`, { method: "PUT", headers: { "x-it-run": runId }, body: new Uint8Array(bytes).buffer as ArrayBuffer });
      if (!r.ok) throw new Error(`audio upload failed: ${r.status}`);
    },
    spend,
    async stop() {
      try {
        const s = await spend();
        appendFileSync("docs/integration-spend.md", `| ${new Date().toISOString().slice(0, 16).replace("T", " ")} | ${runId} (M7 ${opts.label}) | ${s.estimatedN.toFixed(2)} | ${s.reportedN.toFixed(2)} |\n`);
      } finally {
        kill();
      }
    },
  };
}
