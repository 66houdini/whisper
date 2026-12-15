/**
 * Debug route for the deployed concurrency run (M5). It exists only while the CONCURRENCY_TEST var
 * is "1", needs an API key, and always addresses the ledger object "test-<runId>": the production
 * ledger ("global") cannot be named through it.
 *
 *   POST /v1/debug/ledger/:runId/:method   body: JSON array of arguments -> the method's result
 *   GET  /v1/debug/ledger/:runId/_stored   the object's state rebuilt from storage alone
 *   POST /v1/debug/ledger/:runId/_reset    delete the object's storage
 */
import { sameSecret } from "./http-api";

const LEDGER_METHODS = new Set(["reserve", "extend", "beginAttempt", "commitAttempt", "expireAttempts", "release", "reservationStatus", "admissionView", "reserveMany", "releaseMany", "openReservations", "ingestAvailableMn", "keyAvailableMn", "snapshot", "summary"]);

export interface LedgerDebugDeps {
  enabled: boolean;
  tokens: string[];
  ledgerFor(name: string): Record<string, (...args: unknown[]) => Promise<unknown>>;
}

/** null when the request is not for this route (or the route is off), so the caller answers it. */
export async function handleLedgerDebug(req: Request, deps: LedgerDebugDeps): Promise<Response | null> {
  if (!deps.enabled) return null;
  const path = new URL(req.url).pathname;
  if (!path.startsWith("/v1/debug/ledger/")) return null;
  const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  if (!deps.tokens.some((t) => sameSecret(given, t))) return Response.json({ error: "missing or invalid API key" }, { status: 401 });
  const m = /^\/v1\/debug\/ledger\/([a-z0-9-]{1,40})\/(\w+)$/.exec(path);
  if (!m) return Response.json({ error: "not found" }, { status: 404 });
  const [, runId, method] = m as unknown as [string, string, string];
  const name = `test-${runId}`;
  const stub = deps.ledgerFor(name);
  if (method === "_stored") return Response.json(await stub["debugStored"]!(name));
  if (method === "_reset") return Response.json(await stub["debugReset"]!(name));
  if (!LEDGER_METHODS.has(method)) return Response.json({ error: "unknown method" }, { status: 404 });
  const args = (await req.json()) as unknown[];
  return Response.json(await stub[method]!(...(Array.isArray(args) ? args : [])));
}
