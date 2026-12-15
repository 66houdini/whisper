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

/** Records whose object changed between two states of one ledger: pointer comparisons only. */
function diffByRef<T>(before: Record<string, T>, after: Record<string, T>): TableDiff<T> {
  if (before === after) return { upsert: [], delete: [] };
  const upsert: T[] = [];
  for (const id in after) if (before[id] !== after[id]) upsert.push(after[id]!);
  const del: string[] = [];
  for (const id in before) if (!(id in after)) del.push(id);
  return { upsert, delete: del };
}

/**
 * diffLedger for two states of the same ledger, where `after` came from `before` through the
 * ledger-math operations. Those never change a record in place, they replace it, so an unchanged
 * object is an unchanged record. Costs a pointer comparison per record instead of a clone and two
 * JSON serialisations of every record (M5 review: CPU per call grew with stored records).
 * Not for states read from storage or cloned: every record would count as changed.
 */
export function diffLedgerByRef(before: LedgerState, after: LedgerState): LedgerDiff {
  const sameMeta =
    before.day === after.day &&
    before.overrunMn === after.overrunMn &&
    before.committedMn.ingest === after.committedMn.ingest &&
    before.committedMn.query === after.committedMn.query;
  const keys = diffByRef(before.keyCommittedMn, after.keyCommittedMn);
  return {
    meta: sameMeta ? null : metaOf(after),
    keyCommitted: { upsert: Object.entries(after.keyCommittedMn).filter(([k, v]) => before.keyCommittedMn[k] !== v), delete: keys.delete },
    reservations: diffByRef(before.reservations, after.reservations),
    attempts: diffByRef(before.attempts, after.attempts),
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
