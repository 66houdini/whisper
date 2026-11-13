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
 */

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
}

export const DEFAULT_LEDGER_CONFIG: LedgerConfig = {
  capMn: 10_000_000,
  safetyMarginMn: 300_000,
  queryReserveMn: 2_000_000,
  keyQuotaMn: 3_850_000,
  attemptTimeoutMs: 900_000,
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
  /** Extension ids already applied, so a replayed extend is a no-op. */
  extensions: readonly string[];
  status: "open" | "released";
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
}

export interface LedgerState {
  /** UTC day, "YYYY-MM-DD". */
  day: string;
  /** Spend recorded against today's allocation. */
  committedMn: Record<Pool, number>;
  /** Today's spend that no hold covered. The safety margin exists to absorb this. */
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
  | "open_attempts";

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
  if (existing) return existing.status === "released" ? refuse(state, "released") : { state, result: { ok: true, replay: true } };
  if (a.amountMn > poolBudgetMn(cfg, a.pool)) return refuse(state, "exceeds_daily_budget");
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
  if (r.extensions.includes(a.extensionId)) return { state, result: { ok: true, replay: true } };
  const no = admission(cfg, state, r.pool, r.apiKey, a.extraMn);
  if (no) return refuse(state, no);
  const next: Reservation = {
    ...r,
    grantedMn: r.grantedMn + a.extraMn,
    heldMn: r.heldMn + a.extraMn,
    extensions: [...r.extensions, a.extensionId],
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
  if (state.attempts[a.attemptId]) return { state, result: { ok: true, replay: true } };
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
    state: putAttempt(charging, { ...attempt, status: "committed", chargedMn: charged }),
    result: { ok: true, replay: false, overrunMn: Math.max(0, charged - attempt.estimateMn) },
  };
}

/** Charges every attempt that has been open for the timeout at its estimate: a lost call is presumed billed. */
export function expireAttempts(cfg: LedgerConfig, state: LedgerState, nowMs: number): Outcome<{ presumed: string[] }> {
  assertTime("nowMs", nowMs);
  const presumed: string[] = [];
  let next = state;
  for (const id of Object.keys(state.attempts).sort()) {
    const attempt = next.attempts[id];
    if (!attempt || attempt.status !== "open" || attempt.startedAtMs + cfg.attemptTimeoutMs > nowMs) continue;
    const r = next.reservations[attempt.reservationId];
    if (!r) continue;
    next = putAttempt(charge(next, r, attempt.estimateMn), { ...attempt, status: "presumed", chargedMn: attempt.estimateMn });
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
    state: putReservation(state, { ...r, heldMn: 0, releasedMn: r.releasedMn + releasedMn, status: "released" }),
    result: { ok: true, replay: false, releasedMn },
  };
}

/**
 * Starts a new UTC day. Spend totals reset with the allocation. Reservations still open keep
 * their holds, because what they have yet to spend will land on the new day. Finished
 * reservations and attempts are dropped. A day that is not later than the current one is a no-op.
 */
export function rollover(cfg: LedgerConfig, state: LedgerState, day: string): LedgerState {
  void cfg;
  if (day <= state.day) return state;
  const reservations: Record<string, Reservation> = {};
  for (const r of Object.values(state.reservations)) if (r.status === "open") reservations[r.id] = r;
  const attempts: Record<string, Attempt> = {};
  for (const a of Object.values(state.attempts)) if (a.status === "open" && reservations[a.reservationId]) attempts[a.id] = a;
  return { day, committedMn: { ingest: 0, query: 0 }, overrunMn: 0, keyCommittedMn: {}, reservations, attempts };
}
