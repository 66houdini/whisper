import { describe, expect, it } from "vitest";
import { handleLedgerDebug } from "../../src/adapters/ledger-debug";

function deps(enabled = true) {
  const calls: { name: string; method: string; args: unknown[] }[] = [];
  return {
    calls,
    d: {
      enabled,
      tokens: ["tok"],
      ledgerFor: (name: string) =>
        new Proxy({} as Record<string, (...a: unknown[]) => Promise<unknown>>, {
          get: (_t, method: string) => async (...args: unknown[]) => (calls.push({ name, method, args }), { ok: method }),
        }),
    },
  };
}
const req = (path: string, init: RequestInit = {}, token = "tok") => new Request(`https://x${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });

describe("ledger debug route (M5 deployed concurrency run)", () => {
  it("is not there unless enabled, and leaves other paths alone", async () => {
    expect(await handleLedgerDebug(req("/v1/debug/ledger/r1/snapshot", { method: "POST", body: "[]" }), deps(false).d)).toBeNull();
    expect(await handleLedgerDebug(req("/v1/budget"), deps().d)).toBeNull();
  });

  it("needs an API key", async () => {
    const { d, calls } = deps();
    expect((await handleLedgerDebug(req("/v1/debug/ledger/r1/snapshot", { method: "POST", body: "[]" }, "wrong"), d))!.status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("always addresses test-<runId>, never another object, and passes the arguments", async () => {
    const { d, calls } = deps();
    const res = await handleLedgerDebug(req("/v1/debug/ledger/r1/reserve", { method: "POST", body: JSON.stringify([{ id: "a" }]) }), d);
    expect(res!.status).toBe(200);
    expect(calls).toEqual([{ name: "test-r1", method: "reserve", args: [{ id: "a" }] }]);
    // A run id of "global" still names test-global; the production object is never reachable.
    await handleLedgerDebug(req("/v1/debug/ledger/global/snapshot", { method: "POST", body: "[]" }), d);
    expect(calls.map((c) => c.name)).toEqual(["test-r1", "test-global"]);
    for (const bad of ["GLOBAL", "a/b", "x".repeat(41), ""]) {
      const r = await handleLedgerDebug(req(`/v1/debug/ledger/${bad}/snapshot`, { method: "POST", body: "[]" }), d);
      expect(r === null || r.status === 404, bad).toBe(true);
    }
    expect(calls.length).toBe(2);
  });

  it("maps _stored and _reset to the object's guarded debug methods, which get the name to check", async () => {
    const { d, calls } = deps();
    await handleLedgerDebug(req("/v1/debug/ledger/r1/_stored"), d);
    await handleLedgerDebug(req("/v1/debug/ledger/r1/_reset", { method: "POST", body: "[]" }), d);
    expect(calls).toEqual([
      { name: "test-r1", method: "debugStored", args: ["test-r1"] },
      { name: "test-r1", method: "debugReset", args: ["test-r1"] },
    ]);
  });

  it("refuses methods outside the ledger port", async () => {
    const { d, calls } = deps();
    for (const m of ["debugReset", "constructor", "fetch", "store"]) expect((await handleLedgerDebug(req(`/v1/debug/ledger/r1/${m}`, { method: "POST", body: "[]" }), d))!.status, m).toBe(404);
    expect(calls).toEqual([]);
  });
});
