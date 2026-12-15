/**
 * The Ledger port over ledger-math, holding state in memory. The simulator uses it directly; the
 * M5 Durable Object will hold the same state and do the same rollover before every call.
 */
import { utcDay, type Clock } from "./clock";
import {
  beginAttempt,
  commitAttempt,
  emptyLedger,
  expireAttempts,
  extend,
  keyUsedMn,
  availableMn,
  release,
  reserve,
  rollover,
  type LedgerConfig,
  reservedMn,
  type LedgerState,
  type Ok,
  type Pool,
} from "./ledger-math";
import type { Ledger } from "./ports";

export class LocalLedger implements Ledger {
  private state: LedgerState;

  /** `initial` restores a state saved with exportState() (the ledger Durable Object does this). */
  constructor(
    private readonly cfg: LedgerConfig,
    private readonly clock: Clock,
    initial?: LedgerState,
  ) {
    this.state = initial ? structuredClone(initial) : emptyLedger(utcDay(clock.nowMs()));
  }

  /**
   * The live state, not a copy: for diffing by reference (diffLedgerByRef). Operations replace
   * records rather than change them, so a state returned here never changes afterwards. Do not mutate.
   */
  current(): Readonly<LedgerState> {
    return this.state;
  }

  /** A copy of the whole state, for persisting. */
  exportState(): LedgerState {
    return structuredClone(this.state);
  }

  /** Brings the state to the clock's UTC day. Called before every operation. */
  private now(): number {
    const nowMs = this.clock.nowMs();
    this.state = rollover(this.cfg, this.state, utcDay(nowMs));
    return nowMs;
  }

  async reserve(a: { id: string; pool: Pool; apiKey: string; amountMn: number }): Promise<Ok> {
    this.now();
    const out = reserve(this.cfg, this.state, a);
    this.state = out.state;
    return out.result;
  }

  async extend(a: { id: string; extensionId: string; extraMn: number }): Promise<Ok> {
    this.now();
    const out = extend(this.cfg, this.state, a);
    this.state = out.state;
    return out.result;
  }

  async beginAttempt(a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number }): Promise<Ok> {
    const nowMs = this.now();
    const out = beginAttempt(this.cfg, this.state, { ...a, nowMs });
    this.state = out.state;
    return out.result;
  }

  async commitAttempt(a: { attemptId: string; actualMn: number }): Promise<Ok<{ overrunMn: number }>> {
    this.now();
    const out = commitAttempt(this.cfg, this.state, a);
    this.state = out.state;
    return out.result;
  }

  async expireAttempts(): Promise<{ presumed: string[] }> {
    const nowMs = this.now();
    const out = expireAttempts(this.cfg, this.state, nowMs);
    this.state = out.state;
    return out.result;
  }

  async release(a: { id: string }): Promise<Ok<{ releasedMn: number }>> {
    this.now();
    const out = release(this.cfg, this.state, a);
    this.state = out.state;
    return out.result;
  }

  async reservationStatus(id: string): Promise<"open" | "released" | "none"> {
    this.now();
    const r = this.state.reservations[id];
    return r ? r.status : "none";
  }

  async admissionView(a: { apiKeys: string[]; reservationIds: string[] }) {
    this.now();
    const keyAvailableMn: Record<string, number> = {};
    for (const k of a.apiKeys) keyAvailableMn[k] = this.cfg.keyQuotaMn - keyUsedMn(this.state, k);
    return {
      ingestAvailableMn: availableMn(this.cfg, this.state, "ingest"),
      keyAvailableMn,
      open: a.reservationIds.filter((id) => this.state.reservations[id]?.status === "open"),
    };
  }

  async reserveMany(items: { id: string; pool: Pool; apiKey: string; amountMn: number }[]): Promise<Ok[]> {
    const out: Ok[] = [];
    for (const a of items) out.push(await this.reserve(a));
    return out;
  }

  async releaseMany(ids: string[]): Promise<Ok<{ releasedMn: number }>[]> {
    await this.expireAttempts();
    const out: Ok<{ releasedMn: number }>[] = [];
    for (const id of ids) out.push(await this.release({ id }));
    return out;
  }

  async openReservations(): Promise<string[]> {
    this.now();
    return Object.values(this.state.reservations).filter((r) => r.status === "open").map((r) => r.id);
  }

  async ingestAvailableMn(): Promise<number> {
    this.now();
    return availableMn(this.cfg, this.state, "ingest");
  }

  async keyAvailableMn(apiKey: string): Promise<number> {
    this.now();
    return this.cfg.keyQuotaMn - keyUsedMn(this.state, apiKey);
  }

  async snapshot(): Promise<LedgerState> {
    this.now();
    return structuredClone(this.state);
  }

  /** Cheap synchronous views for the simulator's invariants (not part of the Ledger port). */
  peek(): {
    day: string;
    committedMn: number;
    overrunMn: number;
    /** A pool's committed spend and the holds of its open reservations (M6). */
    pool: (p: Pool) => { committedMn: number; heldMn: number };
    reservation: (id: string) => Readonly<LedgerState["reservations"][string]> | undefined;
  } {
    this.now();
    const s = this.state;
    return {
      day: s.day,
      committedMn: s.committedMn.ingest + s.committedMn.query,
      overrunMn: s.overrunMn,
      pool: (p) => ({ committedMn: s.committedMn[p], heldMn: reservedMn(s, p) }),
      reservation: (id) => s.reservations[id],
    };
  }
}
