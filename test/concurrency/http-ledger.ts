/** The Ledger port over HTTP, for the concurrency runs (local test Worker or the deployed debug route). */
import type { LedgerState } from "../../src/core/ledger-math";
import type { Ledger } from "../../src/core/ports";

export function httpLedger(base: string, headers: Record<string, string> = {}): Ledger & { stored(): Promise<LedgerState>; reset(): Promise<void> } {
  const post = async (method: string, args: unknown[]) => {
    for (let attempt = 0; ; attempt++) {
      const res = await fetch(`${base}/${method}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(args) });
      if (res.ok) return res.json();
      // A transport failure is not a ledger answer; the ledger calls are idempotent, so retry.
      if (attempt >= 3) throw new Error(`${method}: HTTP ${res.status} ${await res.text()}`);
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  };
  const m = (name: string) => (...args: unknown[]) => post(name, args);
  return {
    reserve: m("reserve"),
    extend: m("extend"),
    beginAttempt: m("beginAttempt"),
    commitAttempt: m("commitAttempt"),
    expireAttempts: m("expireAttempts"),
    release: m("release"),
    reservationStatus: m("reservationStatus"),
    admissionView: m("admissionView"),
    reserveMany: m("reserveMany"),
    releaseMany: m("releaseMany"),
    openReservations: m("openReservations"),
    ingestAvailableMn: m("ingestAvailableMn"),
    keyAvailableMn: m("keyAvailableMn"),
    snapshot: m("snapshot"),
    stored: async () => (await (await fetch(`${base}/_stored`, { headers })).json()) as LedgerState,
    reset: async () => {
      await post("_reset", []);
    },
  } as Ledger & { stored(): Promise<LedgerState>; reset(): Promise<void> };
}
