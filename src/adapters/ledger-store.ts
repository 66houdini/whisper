/**
 * The ledger's state inside a Durable Object: the M1 ledger, kept in memory and written back to the
 * object's SQLite storage after every call. A Durable Object runs one call at a time, so each ledger
 * operation is atomic; after an eviction the next call reloads the saved state.
 *
 * Basic version for M4 (moved forward from M5 with the owner's approval): the whole state is one row.
 * M5 adds per-row storage and the concurrency tests.
 */
import type { Clock } from "../core/clock";
import { LocalLedger } from "../core/ledger";
import { availableMn, reservedMn, type LedgerConfig, type LedgerState, type Ok, type Pool } from "../core/ledger-math";
import type { Ledger } from "../core/ports";

/** The part of a Durable Object's SqlStorage the store uses. */
export interface SqlLike {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Record<string, unknown>[] };
}

export interface LedgerSummary {
  day: string;
  committedN: number;
  ingestAvailableN: number;
  ingestHeldN: number;
  queryAvailableN: number;
  openReservations: number;
}

export class LedgerStore implements Ledger {
  private inner: LocalLedger | undefined;

  constructor(
    private readonly sql: SqlLike,
    private readonly cfg: LedgerConfig,
    private readonly clock: Clock,
  ) {
    sql.exec("CREATE TABLE IF NOT EXISTS ledger_state (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)");
  }

  private load(): LocalLedger {
    if (!this.inner) {
      const row = this.sql.exec("SELECT json FROM ledger_state WHERE id = 1").toArray()[0];
      this.inner = new LocalLedger(this.cfg, this.clock, row ? (JSON.parse(String(row["json"])) as LedgerState) : undefined);
    }
    return this.inner;
  }

  /**
   * Runs one ledger call and saves the state it leaves (every call may roll the day over). If the
   * write fails the in-memory state is dropped, so the change the caller saw fail is not saved later.
   */
  private async op<T>(f: (l: LocalLedger) => Promise<T>): Promise<T> {
    const l = this.load();
    const r = await f(l);
    try {
      this.sql.exec(
        "INSERT INTO ledger_state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
        JSON.stringify(l.exportState()),
      );
    } catch (e) {
      this.inner = undefined;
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
