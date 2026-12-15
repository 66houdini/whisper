/** Helpers for integration tests: calls into the test Worker for the current run. */
import { inject } from "vitest";
import type { JobStore } from "../../src/core/ports";
import { BASE } from "./setup";

let override: string | undefined;
/** The current run: the suite's, unless a test file opened its own with `newRun()`. */
export const runId = () => override ?? inject("runId");

/** Opens a fresh run (its own 300 N guard, and optionally a cap on real spend) for one test file. */
export async function newRun(opts: { realCapN?: number } = {}): Promise<string> {
  const r = (await (await fetch(`${BASE}/reset`, { method: "POST", body: JSON.stringify(opts) })).json()) as { runId: string };
  override = r.runId;
  return r.runId;
}

export const spendOf = async (id: string) =>
  (await (await fetch(`${BASE}/spend`, { headers: { "x-it-run": id } })).json()) as { estimatedN: number; reportedN: number };

export async function call<T = Record<string, unknown>>(path: string, body?: unknown, method = "POST"): Promise<{ status: number; body: T }> {
  // Remote bindings under wrangler dev go through a proxy that can stall: never wait forever on one request.
  const init: RequestInit = { method, headers: { "x-it-run": runId(), "content-type": "application/json" }, signal: AbortSignal.timeout(120_000) };
  if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(`${BASE}${path}`, init);
  return { status: r.status, body: (await r.json()) as T };
}

export async function putAudio(key: string, bytes: Uint8Array): Promise<void> {
  const r = await fetch(`${BASE}/audio/${encodeURIComponent(key)}`, { method: "PUT", headers: { "x-it-run": runId() }, body: new Uint8Array(bytes).buffer as ArrayBuffer });
  if (!r.ok) throw new Error(`audio upload failed: ${r.status}`);
}

/** The real D1 job store, reached through the test Worker, so the shared contract can run against it. */
export function remoteJobStore(): JobStore {
  const op =
    (name: string) =>
    async (...args: unknown[]) => {
      const r = await call<{ result?: unknown; error?: string }>("/jobs/op", { op: name, args });
      if (r.status !== 200) throw new Error(`${name} failed: ${r.body.error}`);
      return r.body.result as never;
    };
  return {
    get: op("get"),
    getMany: op("getMany"),
    put: op("put"),
    putIf: op("putIf"),
    putIfMany: op("putIfMany"),
    insert: op("insert"),
    byContentHash: op("byContentHash"),
    listByState: op("listByState"),
    nextAttemptNo: op("nextAttemptNo"),
  };
}

/** Records a measured fact in the test output, for writing back into config/limits.ts. */
export const fact = (name: string, value: unknown) => console.log(`IT-FACT ${name} = ${JSON.stringify(value)}`);
