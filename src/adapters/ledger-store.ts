/**
 * The ledger's state inside a Durable Object (M5). The M1 ledger runs in memory; after each call that
 * changes it, only the records that changed are written, one row each, in one transaction. A Durable
 * Object runs one call at a time, so each ledger operation is atomic; after an eviction the next call
 * reloads every row. Changed records are found by reference (diffLedgerByRef), so a call serialises
 * only what it touched.
 *
 * Tables: ledger_meta (one row), ledger_key_committed, ledger_reservations, ledger_attempts. A ledger
 * saved by M4 as one JSON row (ledger_state) is split into rows on first load, and that table dropped.
 */
import type { Clock } from "../core/clock";
import { LocalLedger } from "../core/ledger";
import { diffLedger, diffLedgerByRef, type LedgerDiff } from "../core/ledger-diff";
import { availableMn, reservedMn, type Attempt, type LedgerConfig, type LedgerState, type Ok, type Pool, type Reservation } from "../core/ledger-math";
import type { Ledger } from "../core/ports";

/** The part of a Durable Object's SqlStorage the store uses. */
export interface SqlLike {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

/** The part of DurableObjectStorage the store uses. */
export interface StorageLike {
  sql: SqlLike;
  transactionSync<T>(fn: () => T): T;
}

export interface LedgerSummary {
  day: string;
  committedN: number;
  ingestAvailableN: number;
  ingestHeldN: number;
  queryAvailableN: number;
  openReservations: number;
}

/** What empty storage holds, as a state: diffing against it writes everything. */
const NOTHING_SAVED: LedgerState = { day: "", committedMn: { ingest: 0, query: 0 }, overrunMn: 0, keyCommittedMn: {}, reservations: {}, attempts: {} };

export class LedgerStore implements Ledger {
  private inner: LocalLedger | undefined;
  /** The ledger's live state as last written to storage (a reference: see diffLedgerByRef). */
  private saved: Readonly<LedgerState> | undefined;

  constructor(
    private readonly storage: StorageLike,
    private readonly cfg: LedgerConfig,
    private readonly clock: Clock,
  ) {
    const sql = storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS ledger_meta (id INTEGER PRIMARY KEY CHECK (id = 1), day TEXT NOT NULL, committed_ingest INTEGER NOT NULL, committed_query INTEGER NOT NULL, overrun INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS ledger_key_committed (api_key TEXT PRIMARY KEY, mn INTEGER NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS ledger_reservations (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
    sql.exec("CREATE TABLE IF NOT EXISTS ledger_attempts (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
  }

  private readSaved(): LedgerState {
    const sql = this.storage.sql;
    const meta = sql.exec("SELECT day, committed_ingest, committed_query, overrun FROM ledger_meta WHERE id = 1").toArray()[0];
    if (!meta) return NOTHING_SAVED;
    const state: LedgerState = {
      day: String(meta["day"]),
      committedMn: { ingest: Number(meta["committed_ingest"]), query: Number(meta["committed_query"]) },
      overrunMn: Number(meta["overrun"]),
      keyCommittedMn: {},
      reservations: {},
      attempts: {},
    };
    for (const r of sql.exec("SELECT api_key, mn FROM ledger_key_committed").toArray()) state.keyCommittedMn[String(r["api_key"])] = Number(r["mn"]);
    for (const r of sql.exec("SELECT id, json FROM ledger_reservations").toArray()) state.reservations[String(r["id"])] = JSON.parse(String(r["json"])) as Reservation;
    for (const r of sql.exec("SELECT id, json FROM ledger_attempts").toArray()) state.attempts[String(r["id"])] = JSON.parse(String(r["json"])) as Attempt;
    return state;
  }

  private write(d: LedgerDiff): void {
    const sql = this.storage.sql;
    for (const r of d.reservations.upsert) sql.exec("INSERT INTO ledger_reservations (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json", r.id, JSON.stringify(r));
    for (const id of d.reservations.delete) sql.exec("DELETE FROM ledger_reservations WHERE id = ?", id);
    for (const a of d.attempts.upsert) sql.exec("INSERT INTO ledger_attempts (id, json) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json", a.id, JSON.stringify(a));
    for (const id of d.attempts.delete) sql.exec("DELETE FROM ledger_attempts WHERE id = ?", id);
    for (const [k, mn] of d.keyCommitted.upsert) sql.exec("INSERT INTO ledger_key_committed (api_key, mn) VALUES (?, ?) ON CONFLICT(api_key) DO UPDATE SET mn = excluded.mn", k, mn);
    for (const k of d.keyCommitted.delete) sql.exec("DELETE FROM ledger_key_committed WHERE api_key = ?", k);
    if (d.meta) {
      sql.exec(
        "INSERT INTO ledger_meta (id, day, committed_ingest, committed_query, overrun) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET day = excluded.day, committed_ingest = excluded.committed_ingest, committed_query = excluded.committed_query, overrun = excluded.overrun",
        d.meta.day,
        d.meta.committedMn.ingest,
        d.meta.committedMn.query,
        d.meta.overrunMn,
      );
    }
  }

  /** Splits an M4 single-row ledger into rows, once. */
  private migrateM4(): void {
    const sql = this.storage.sql;
    if (!sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ledger_state'").toArray().length) return;
    this.storage.transactionSync(() => {
      const row = sql.exec("SELECT json FROM ledger_state WHERE id = 1").toArray()[0];
      if (row) this.write(diffLedger(this.readSaved(), JSON.parse(String(row["json"])) as LedgerState));
      sql.exec("DROP TABLE ledger_state");
    });
  }

  private load(): LocalLedger {
    if (!this.inner) {
      this.migrateM4();
      const saved = this.readSaved();
      this.inner = new LocalLedger(this.cfg, this.clock, saved === NOTHING_SAVED ? undefined : saved);
      // Diffs compare references, so "saved" must be the ledger's own copy of what storage holds.
      this.saved = saved === NOTHING_SAVED ? NOTHING_SAVED : this.inner.current();
    }
    return this.inner;
  }

  /**
   * Runs one ledger call and writes the rows it changed (every call may roll the day over), in one
   * transaction. If the write fails, memory is dropped so the change the caller saw fail is not saved
   * later.
   */
  private async op<T>(f: (l: LocalLedger) => Promise<T>): Promise<T> {
    const l = this.load();
    const r = await f(l);
    try {
      const now = l.current();
      this.storage.transactionSync(() => this.write(diffLedgerByRef(this.saved!, now)));
      this.saved = now;
    } catch (e) {
      this.inner = undefined;
      this.saved = undefined;
      throw e;
    }
    return r;
  }

  /** Runs a call that changes nothing but a day rollover, which replays identically after a reload. */
  private read<T>(f: (l: LocalLedger) => Promise<T>): Promise<T> {
    return f(this.load());
  }

  reserve(a: { id: string; pool: Pool; apiKey: string; amountMn: number }): Promise<Ok> {
    return this.op((l) => l.reserve(a));
  }
  extend(a: { id: string; extensionId: string; extraMn: number }): Promise<Ok> {
    return this.op((l) => l.extend(a));
  }
  beginAttempt(a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number }): Promise<Ok> {
    return this.op((l) => l.beginAttempt(a));
  }
  commitAttempt(a: { attemptId: string; actualMn: number }): Promise<Ok<{ overrunMn: number }>> {
    return this.op((l) => l.commitAttempt(a));
  }
  expireAttempts(): Promise<{ presumed: string[] }> {
    return this.op((l) => l.expireAttempts());
  }
  release(a: { id: string }): Promise<Ok<{ releasedMn: number }>> {
    return this.op((l) => l.release(a));
  }
  reservationStatus(id: string): Promise<"open" | "released" | "none"> {
    return this.read((l) => l.reservationStatus(id));
  }
  admissionView(a: { apiKeys: string[]; reservationIds: string[] }) {
    return this.read((l) => l.admissionView(a));
  }
  reserveMany(items: { id: string; pool: Pool; apiKey: string; amountMn: number }[]): Promise<Ok[]> {
    return this.op((l) => l.reserveMany(items));
  }
  releaseMany(ids: string[]): Promise<Ok<{ releasedMn: number }>[]> {
    return this.op((l) => l.releaseMany(ids));
  }
  openReservations(): Promise<string[]> {
    return this.read((l) => l.openReservations());
  }
  ingestAvailableMn(): Promise<number> {
    return this.read((l) => l.ingestAvailableMn());
  }
  keyAvailableMn(apiKey: string): Promise<number> {
    return this.read((l) => l.keyAvailableMn(apiKey));
  }
  snapshot(): Promise<LedgerState> {
    return this.read((l) => l.snapshot());
  }

  /** Today's budget at a glance, for GET /v1/budget. */
  summary(): Promise<LedgerSummary> {
    return this.read(async (l) => {
      const s = await l.snapshot();
      return {
        day: s.day,
        committedN: (s.committedMn.ingest + s.committedMn.query) / 1000,
        ingestAvailableN: availableMn(this.cfg, s, "ingest") / 1000,
        ingestHeldN: reservedMn(s, "ingest") / 1000,
        queryAvailableN: availableMn(this.cfg, s, "query") / 1000,
        openReservations: Object.values(s.reservations).filter((r) => r.status === "open").length,
      };
    });
  }
}
