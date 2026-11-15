/**
 * Pure ledger arithmetic for the daily Neuron budget.
 *
 * Every operation is (config, state, args) -> { state, result }: it returns a new state and never
 * mutates its input. All amounts are integer milli-Neurons.
 *
 * The model: a job (or a query) takes one Reservation for its whole estimate. Each model call is an
 * Attempt against that reservation. A returning call commits its actual cost; a call that never
 * returns is charged at its estimate after a timeout, and its retry is a new attempt that is charged
 * again. Neuron spend is not idempotent, so the ledger never treats a retry as free.
 *
 * Every id-keyed operation is idempotent, including across day rollover: finished reservations and
 * attempts are kept as tombstones for `tombstoneDays` after they close, so a step replayed after
 * midnight is recognised. A replay older than that is not; callers must not replay beyond it.
 */
import { DAY_MS, utcDay } from "./clock";

export type Pool = "ingest" | "query";

export interface LedgerConfig {
  /** Daily Workers AI allocation. */
  capMn: number;
  /** Held back from both pools to absorb commits that exceed their estimates. */
  safetyMarginMn: number;
  /** Reserved for /ask. Ingestion gets cap - safetyMargin - queryReserve. */
  queryReserveMn: number;
  /** Daily amount one API key may hold plus spend, across both pools. */
  keyQuotaMn: number;
  /** An attempt still open this long after it started is presumed spent. */
  attemptTimeoutMs: number;
  /** Days a finished reservation or attempt is kept after it closes, so late replays stay idempotent. */
  tombstoneDays: number;
}

export const DEFAULT_LEDGER_CONFIG: LedgerConfig = {
  capMn: 10_000_000,
  safetyMarginMn: 300_000,
  queryReserveMn: 2_000_000,
  keyQuotaMn: 3_850_000,
  attemptTimeoutMs: 900_000,
  // Matches the 3-day retention of completed Workflow instances on the Free plan.
  tombstoneDays: 3,
};

export interface Reservation {
  id: string;
  pool: Pool;
  apiKey: string;
  /** Everything ever admitted for this reservation (initial amount plus extensions). */
  grantedMn: number;
  /** Still held against the pool. */
  heldMn: number;
  /** Charged to this reservation over its lifetime. */
  committedMn: number;
  /** The part of committedMn that the hold could not cover. */
  beyondHoldMn: number;
  /** Returned to the pool on release. */
  releasedMn: number;
  /** Extensions already applied (id and amount), so a replayed extend is a no-op. */
  extensions: readonly { id: string; extraMn: number }[];
  status: "open" | "released";
  /** UTC day it was released, or null while open. */
  closedOn: string | null;
}

export interface Attempt {
  id: string;
  reservationId: string;
  model: string;
  step: string;
  attemptNo: number;
  estimateMn: number;
  startedAtMs: number;
  /** "presumed": no response within the timeout, charged at its estimate. */
  status: "open" | "committed" | "presumed";
  chargedMn: number;
  /** UTC day it was last committed or presumed, or null while open. */
  closedOn: string | null;
}

export interface LedgerState {
  /** UTC day, "YYYY-MM-DD". */
  day: string;
  /** Spend recorded against today's allocation. */
  committedMn: Record<Pool, number>;
  /**
   * Today's spend that no hold covered. The safety margin exists to absorb this; it is shared by
   * both pools, so a query overrun eats into the margin ingestion also relies on. This differs from
   * a commit's `overrunMn` result (actual minus estimate): spend over an attempt's estimate lands
   * here only once the reservation's whole hold is used up.
   */
  overrunMn: number;
  keyCommittedMn: Record<string, number>;
  reservations: Record<string, Reservation>;
  attempts: Record<string, Attempt>;
}

export type Outcome<R> = { state: LedgerState; result: R };

export type Refusal =
  | "insufficient_pool"
  | "key_quota"
  | "exceeds_daily_budget"
  | "released"
  | "unknown_reservation"
  | "unknown_attempt"
  | "insufficient_hold"
  | "open_attempts"
  /** The id exists with different parameters: a bug or an id collision, never a replay. */
  | "conflict";

export type Ok<T = object> = ({ ok: true; replay: boolean } & T) | { ok: false; reason: Refusal };

function assertMn(name: string, v: number): void {
  if (!Number.isInteger(v) || v < 0) throw new RangeError(`${name} must be a non-negative integer of milli-Neurons, got ${v}`);
}

function assertTime(name: string, v: number): void {
  if (!Number.isFinite(v)) throw new RangeError(`${name} must be a finite timestamp, got ${v}`);
}

const refuse = (state: LedgerState, reason: Refusal): Outcome<{ ok: false; reason: Refusal }> => ({
  state,
  result: { ok: false, reason },
});

export function emptyLedger(day: string): LedgerState {
  return { day, committedMn: { ingest: 0, query: 0 }, overrunMn: 0, keyCommittedMn: {}, reservations: {}, attempts: {} };
}

export function poolBudgetMn(cfg: LedgerConfig, pool: Pool): number {
  return pool === "query" ? cfg.queryReserveMn : cfg.capMn - cfg.safetyMarginMn - cfg.queryReserveMn;
}

/** Sum of holds of open reservations in a pool. */
export function reservedMn(state: LedgerState, pool: Pool): number {
  let sum = 0;
  for (const r of Object.values(state.reservations)) if (r.pool === pool && r.status === "open") sum += r.heldMn;
  return sum;
}

/** What a new reservation in this pool could still take. Negative after an overrun. */
export function availableMn(cfg: LedgerConfig, state: LedgerState, pool: Pool): number {
  return poolBudgetMn(cfg, pool) - reservedMn(state, pool) - state.committedMn[pool];
}

/** Today's spend plus current holds for one API key. */
export function keyUsedMn(state: LedgerState, apiKey: string): number {
  let sum = state.keyCommittedMn[apiKey] ?? 0;
  for (const r of Object.values(state.reservations)) if (r.apiKey === apiKey && r.status === "open") sum += r.heldMn;
  return sum;
}

export function committedTotalMn(state: LedgerState): number {
  return state.committedMn.ingest + state.committedMn.query;
}

/** True once recorded spend has passed the daily allocation: overruns outgrew the safety margin. */
export function isOverCap(cfg: LedgerConfig, state: LedgerState): boolean {
  return committedTotalMn(state) > cfg.capMn;
}

function sumExtensions(r: Reservation): number {
  return r.extensions.reduce((n, e) => n + e.extraMn, 0);
}

function putReservation(state: LedgerState, r: Reservation): LedgerState {
  return { ...state, reservations: { ...state.reservations, [r.id]: r } };
}

function putAttempt(state: LedgerState, a: Attempt): LedgerState {
  return { ...state, attempts: { ...state.attempts, [a.id]: a } };
}

/** Why a new hold of `amountMn` for this pool and key cannot be admitted, or null if it can. */
function admission(cfg: LedgerConfig, state: LedgerState, pool: Pool, apiKey: string, amountMn: number): Refusal | null {
  if (amountMn > availableMn(cfg, state, pool)) return "insufficient_pool";
  if (keyUsedMn(state, apiKey) + amountMn > cfg.keyQuotaMn) return "key_quota";
  return null;
}

/**
 * Records `x` mN of spend against a reservation. The hold pays for as much as it can; the rest is
 * an overrun. Spend is always recorded in full, because it has already happened.
 */
function charge(state: LedgerState, r: Reservation, x: number): LedgerState {
  if (x === 0) return state;
  const fromHold = Math.min(x, r.heldMn);
  const beyond = x - fromHold;
  const next = putReservation(state, {
    ...r,
    heldMn: r.heldMn - fromHold,
    committedMn: r.committedMn + x,
    beyondHoldMn: r.beyondHoldMn + beyond,
  });
  return {
    ...next,
    committedMn: { ...state.committedMn, [r.pool]: state.committedMn[r.pool] + x },
    overrunMn: state.overrunMn + beyond,
    keyCommittedMn: { ...state.keyCommittedMn, [r.apiKey]: (state.keyCommittedMn[r.apiKey] ?? 0) + x },
  };
}

/** Admits or refuses a hold for a whole job or query. Idempotent on `id`. */
export function reserve(
  cfg: LedgerConfig,
  state: LedgerState,
  a: { id: string; pool: Pool; apiKey: string; amountMn: number },
): Outcome<Ok> {
  assertMn("amountMn", a.amountMn);
  const existing = state.reservations[a.id];
  if (existing) {
    if (existing.status === "released") return refuse(state, "released");
    const same = existing.pool === a.pool && existing.apiKey === a.apiKey && existing.grantedMn - sumExtensions(existing) === a.amountMn;
    return same ? { state, result: { ok: true, replay: true } } : refuse(state, "conflict");
  }
  // Could never be admitted, even on an empty day: refuse outright rather than defer forever.
  if (a.amountMn > Math.min(poolBudgetMn(cfg, a.pool), cfg.keyQuotaMn)) return refuse(state, "exceeds_daily_budget");
  const no = admission(cfg, state, a.pool, a.apiKey, a.amountMn);
  if (no) return refuse(state, no);
  const r: Reservation = {
    id: a.id,
    pool: a.pool,
    apiKey: a.apiKey,
    grantedMn: a.amountMn,
    heldMn: a.amountMn,
    committedMn: 0,
    beyondHoldMn: 0,
    releasedMn: 0,
    extensions: [],
    status: "open",
    closedOn: null,
  };
  return { state: putReservation(state, r), result: { ok: true, replay: false } };
}

/** Adds to an open reservation's hold, for a job whose lost attempts used up its estimate. Idempotent on `extensionId`. */
export function extend(
  cfg: LedgerConfig,
  state: LedgerState,
  a: { id: string; extensionId: string; extraMn: number },
): Outcome<Ok> {
  assertMn("extraMn", a.extraMn);
  const r = state.reservations[a.id];
  if (!r) return refuse(state, "unknown_reservation");
  if (r.status === "released") return refuse(state, "released");
  const prior = r.extensions.find((e) => e.id === a.extensionId);
  if (prior) return prior.extraMn === a.extraMn ? { state, result: { ok: true, replay: true } } : refuse(state, "conflict");
  const no = admission(cfg, state, r.pool, r.apiKey, a.extraMn);
  if (no) return refuse(state, no);
  const next: Reservation = {
    ...r,
    grantedMn: r.grantedMn + a.extraMn,
    heldMn: r.heldMn + a.extraMn,
    extensions: [...r.extensions, { id: a.extensionId, extraMn: a.extraMn }],
  };
  return { state: putReservation(state, next), result: { ok: true, replay: false } };
}

/** Opens one model-call attempt. The hold must cover it on top of every other open attempt. Idempotent on `attemptId`. */
export function beginAttempt(
  cfg: LedgerConfig,
  state: LedgerState,
  a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number; nowMs: number },
): Outcome<Ok> {
  void cfg;
  assertMn("estimateMn", a.estimateMn);
  assertTime("nowMs", a.nowMs);
  const prior = state.attempts[a.attemptId];
  if (prior) {
    const same =
      prior.reservationId === a.reservationId &&
      prior.model === a.model &&
      prior.step === a.step &&
      prior.attemptNo === a.attemptNo &&
      prior.estimateMn === a.estimateMn;
    return same ? { state, result: { ok: true, replay: true } } : refuse(state, "conflict");
  }
  const r = state.reservations[a.reservationId];
  if (!r) return refuse(state, "unknown_reservation");
  if (r.status === "released") return refuse(state, "released");
  let earmarked = 0;
  for (const o of Object.values(state.attempts)) if (o.reservationId === r.id && o.status === "open") earmarked += o.estimateMn;
  if (a.estimateMn > r.heldMn - earmarked) return refuse(state, "insufficient_hold");
  const attempt: Attempt = {
    id: a.attemptId,
    reservationId: a.reservationId,
    model: a.model,
    step: a.step,
    attemptNo: a.attemptNo,
    estimateMn: a.estimateMn,
    startedAtMs: a.nowMs,
    status: "open",
    chargedMn: 0,
    closedOn: null,
  };
  return { state: putAttempt(state, attempt), result: { ok: true, replay: false } };
}

/**
 * Records the actual cost of a returned call. Idempotent on `attemptId`.
 * If the attempt was already presumed spent, only the amount above the presumed charge is added.
 * A lower actual is not refunded: the ledger stays on the conservative side.
 */
export function commitAttempt(
  cfg: LedgerConfig,
  state: LedgerState,
  a: { attemptId: string; actualMn: number },
): Outcome<Ok<{ overrunMn: number }>> {
  void cfg;
  assertMn("actualMn", a.actualMn);
  const attempt = state.attempts[a.attemptId];
  if (!attempt) return refuse(state, "unknown_attempt");
  if (attempt.status === "committed") {
    return { state, result: { ok: true, replay: true, overrunMn: Math.max(0, attempt.chargedMn - attempt.estimateMn) } };
  }
  const r = state.reservations[attempt.reservationId];
  if (!r) return refuse(state, "unknown_reservation");
  const charged = Math.max(attempt.chargedMn, a.actualMn);
  const charging = charge(state, r, charged - attempt.chargedMn);
  return {
    state: putAttempt(charging, { ...attempt, status: "committed", chargedMn: charged, closedOn: state.day }),
    result: { ok: true, replay: false, overrunMn: Math.max(0, charged - attempt.estimateMn) },
  };
}

/**
 * Charges every attempt that has been open for the timeout at its estimate: a lost call is presumed
 * billed. The charge lands on the ledger's current day, so an attempt open across midnight is charged
 * to the new day if rollover runs first. Callers should roll over before expiring.
 */
export function expireAttempts(cfg: LedgerConfig, state: LedgerState, nowMs: number): Outcome<{ presumed: string[] }> {
  assertTime("nowMs", nowMs);
  const presumed: string[] = [];
  let next = state;
  for (const id of Object.keys(state.attempts).sort()) {
    const attempt = next.attempts[id];
    if (!attempt || attempt.status !== "open" || attempt.startedAtMs + cfg.attemptTimeoutMs > nowMs) continue;
    const r = next.reservations[attempt.reservationId];
    if (!r) continue;
    next = putAttempt(charge(next, r, attempt.estimateMn), { ...attempt, status: "presumed", chargedMn: attempt.estimateMn, closedOn: next.day });
    presumed.push(id);
  }
  return { state: next, result: { presumed } };
}

/** Returns a reservation's unspent hold to the pool. Refused while an attempt is open. Idempotent on `id`. */
export function release(cfg: LedgerConfig, state: LedgerState, a: { id: string }): Outcome<Ok<{ releasedMn: number }>> {
  void cfg;
  const r = state.reservations[a.id];
  if (!r) return refuse(state, "unknown_reservation");
  if (r.status === "released") return { state, result: { ok: true, replay: true, releasedMn: 0 } };
  for (const o of Object.values(state.attempts)) if (o.reservationId === r.id && o.status === "open") return refuse(state, "open_attempts");
  const releasedMn = r.heldMn;
  return {
    state: putReservation(state, { ...r, heldMn: 0, releasedMn: r.releasedMn + releasedMn, status: "released", closedOn: state.day }),
    result: { ok: true, replay: false, releasedMn },
  };
}

/**
 * Starts a new UTC day. Spend totals reset with the allocation. Reservations still open keep
 * their holds, because what they have yet to spend will land on the new day. Finished
 * reservations and attempts are kept as tombstones until `tombstoneDays` after they closed, then
 * dropped. A day that is not later than the current one is a no-op.
 */
export function rollover(cfg: LedgerConfig, state: LedgerState, day: string): LedgerState {
  if (day <= state.day) return state;
  const cutoff = utcDay(Date.parse(day) - cfg.tombstoneDays * DAY_MS);
  const keep = (closedOn: string | null) => closedOn === null || closedOn >= cutoff;
  const attempts: Record<string, Attempt> = {};
  for (const a of Object.values(state.attempts)) if (keep(a.closedOn)) attempts[a.id] = a;
  // A reservation lives as long as its last attempt: a late commit can close an attempt days after
  // its reservation was released, and dropping the reservation first would free the attempt id.
  const anchored = new Set(Object.values(attempts).map((a) => a.reservationId));
  const reservations: Record<string, Reservation> = {};
  for (const r of Object.values(state.reservations)) if (keep(r.closedOn) || anchored.has(r.id)) reservations[r.id] = r;
  return { day, committedMn: { ingest: 0, query: 0 }, overrunMn: 0, keyCommittedMn: {}, reservations, attempts };
}
