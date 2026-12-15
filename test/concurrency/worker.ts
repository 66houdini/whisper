/**
 * Test Worker for the concurrency run (M5): exposes ledger Durable Objects over HTTP, by name.
 * Local only (wrangler.concurrency.jsonc): no remote bindings, no Neurons.
 *
 *   POST /ledger/:name/:method   body: JSON array of arguments -> the method's result
 *   GET  /ledger/:name/_stored   a ledger rebuilt from storage alone, as a snapshot
 *   POST /ledger/:name/_reset    delete the object's storage
 *   POST /ledger/:name/_resetAs?name=…   reset under another name (the guard must refuse)
 */
import { LedgerDO, type Env as WorkerEnv } from "../../src/worker";

interface Env {
  LEDGER: DurableObjectNamespace<TestLedgerDO>;
}

/** The production class: _stored and _reset go through its guarded debug methods, as on the deployed route. */
export class TestLedgerDO extends LedgerDO {}

const METHODS = new Set(["reserve", "extend", "beginAttempt", "commitAttempt", "expireAttempts", "release", "reservationStatus", "admissionView", "reserveMany", "releaseMany", "openReservations", "ingestAvailableMn", "keyAvailableMn", "snapshot", "summary"]);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    const m = /^\/ledger\/([\w-]+)\/(\w+)$/.exec(url.pathname);
    if (!m) return Response.json({ error: "not found" }, { status: 404 });
    const [, name, method] = m as unknown as [string, string, string];
    const stub = env.LEDGER.get(env.LEDGER.idFromName(name)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    if (method === "_stored") return Response.json(await stub["debugStored"]!(name));
    if (method === "_reset") return Response.json(await stub["debugReset"]!(name));
    // Asks this object to reset under another name: the guard must refuse.
    if (method === "_resetAs") {
      const other = new URL(req.url).searchParams.get("name") ?? "";
      try {
        await stub["debugReset"]!(other);
        return Response.json({ refused: false });
      } catch {
        return Response.json({ refused: true });
      }
    }
    if (!METHODS.has(method)) return Response.json({ error: "unknown method" }, { status: 404 });
    const args = (await req.json()) as unknown[];
    return Response.json(await stub[method]!(...args));
  },
} satisfies ExportedHandler<Env>;

export type { WorkerEnv };
