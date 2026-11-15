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
  type LedgerState,
  type Ok,
  type Pool,
} from "./ledger-math";
import type { Ledger } from "./ports";

export class LocalLedger implements Ledger {
  private state: LedgerState;

  constructor(
    private readonly cfg: LedgerConfig,
    private readonly clock: Clock,
  ) {
    this.state = emptyLedger(utcDay(clock.nowMs()));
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
  peek(): { day: string; committedMn: number; reservation: (id: string) => Readonly<LedgerState["reservations"][string]> | undefined } {
    this.now();
    const s = this.state;
    return { day: s.day, committedMn: s.committedMn.ingest + s.committedMn.query, reservation: (id) => s.reservations[id] };
  }
}
