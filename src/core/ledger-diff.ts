/**
 * The difference between two ledger states, as rows to write and delete (M5). Lets the ledger's
 * Durable Object save only what a call changed, while the ledger logic stays the M1 code.
 */
import type { Attempt, LedgerState, Pool, Reservation } from "./ledger-math";

export interface LedgerMeta {
  day: string;
  committedMn: Record<Pool, number>;
  overrunMn: number;
}

export interface TableDiff<T> {
  upsert: T[];
  delete: string[];
}

export interface LedgerDiff {
  /** null: unchanged. */
  meta: LedgerMeta | null;
  keyCommitted: TableDiff<[string, number]>;
  reservations: TableDiff<Reservation>;
  attempts: TableDiff<Attempt>;
}

export function metaOf(s: LedgerState): LedgerMeta {
  return { day: s.day, committedMn: { ...s.committedMn }, overrunMn: s.overrunMn };
}

function diffRecords<T>(before: Record<string, T>, after: Record<string, T>): TableDiff<T> {
  const upsert: T[] = [];
  for (const [id, v] of Object.entries(after)) {
    const old = before[id];
    if (old === undefined || JSON.stringify(old) !== JSON.stringify(v)) upsert.push(v);
  }
  return { upsert, delete: Object.keys(before).filter((id) => !(id in after)) };
}

export function diffLedger(before: LedgerState, after: LedgerState): LedgerDiff {
  const keys = diffRecords(before.keyCommittedMn, after.keyCommittedMn);
  return {
    meta: JSON.stringify(metaOf(before)) === JSON.stringify(metaOf(after)) ? null : metaOf(after),
    keyCommitted: {
      upsert: Object.entries(after.keyCommittedMn).filter(([k, v]) => before.keyCommittedMn[k] !== v),
      delete: keys.delete,
    },
    reservations: diffRecords(before.reservations, after.reservations),
    attempts: diffRecords(before.attempts, after.attempts),
  };
}

export function applyDiff(state: LedgerState, d: LedgerDiff): LedgerState {
  const out = structuredClone(state);
  if (d.meta) {
    out.day = d.meta.day;
    out.committedMn = { ...d.meta.committedMn };
    out.overrunMn = d.meta.overrunMn;
  }
  for (const [k, v] of d.keyCommitted.upsert) out.keyCommittedMn[k] = v;
  for (const k of d.keyCommitted.delete) delete out.keyCommittedMn[k];
  for (const r of d.reservations.upsert) out.reservations[r.id] = structuredClone(r);
  for (const id of d.reservations.delete) delete out.reservations[id];
  for (const a of d.attempts.upsert) out.attempts[a.id] = structuredClone(a);
  for (const id of d.attempts.delete) delete out.attempts[id];
  return out;
}
