/**
 * Admission and ordering policy for ingestion jobs. A pure function of the budget and the queue.
 *
 * The decision is advisory: the ledger's reserve() is the authority, and a start the ledger refuses
 * becomes a deferral. Nothing here retries; a deferred job waits for the next UTC reset.
 */
import { HOUR_MS, nextUtcResetMs } from "./clock";
import { DEFAULT_LEDGER_CONFIG, poolBudgetMn } from "./ledger-math";

export type PolicyName = "sjf-aging" | "fifo";

export interface PendingJob {
  id: string;
  apiKey: string;
  /** Conservative whole-job estimate in milli-Neurons. */
  estimateMn: number;
  enqueuedAtMs: number;
}

export interface SchedulerConfig {
  policy: PolicyName;
  /** sjf-aging: milli-Neurons taken off a job's cost, for ordering, per hour it has waited. */
  agingMnPerHour: number;
  /**
   * sjf-aging: a job that has waited this long goes to the front. If the pool cannot cover it, it
   * holds back every job behind it; if only its key quota cannot, it holds back later jobs of that key.
   */
  blockingAgeMs: number;
  /** A whole day's ingestion budget. A job estimated above it can never run. */
  ingestBudgetMn: number;
  /** One API key's whole daily quota. A job estimated above it can never run either. */
  keyQuotaMn: number;
}

export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig = {
  policy: "sjf-aging",
  agingMnPerHour: 100_000,
  blockingAgeMs: 86_400_000,
  ingestBudgetMn: poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest"),
  keyQuotaMn: DEFAULT_LEDGER_CONFIG.keyQuotaMn,
};

export interface SchedulerInput {
  nowMs: number;
  /** Ingestion budget not yet held or spent today. */
  ingestAvailableMn: number;
  /** Remaining daily quota per API key. A key that is absent is unlimited. */
  keyAvailableMn: Readonly<Record<string, number>>;
  pending: readonly PendingJob[];
}

export type DeferReason = "insufficient_budget" | "key_quota" | "blocked_by_older_job";

export interface Decision {
  /** Job ids to start now, in order. Their estimates fit the available budget together. */
  start: string[];
  /** eligibleAfterMs is the next reset: advisory, not a lower bound (a release can free budget sooner). */
  defer: { id: string; reason: DeferReason; eligibleAfterMs: number }[];
  reject: { id: string; reason: "exceeds_daily_budget" }[];
}

function ageMs(job: PendingJob, nowMs: number): number {
  return Math.max(0, nowMs - job.enqueuedAtMs);
}

export function isBlocking(cfg: SchedulerConfig, job: PendingJob, nowMs: number): boolean {
  return cfg.policy === "sjf-aging" && ageMs(job, nowMs) >= cfg.blockingAgeMs;
}

/** A job's cost for ordering purposes: its estimate less a credit for time waited. */
export function effectiveCostMn(cfg: SchedulerConfig, job: PendingJob, nowMs: number): number {
  return job.estimateMn - (cfg.agingMnPerHour * ageMs(job, nowMs)) / HOUR_MS;
}

function byArrival(a: PendingJob, b: PendingJob): number {
  return a.enqueuedAtMs - b.enqueuedAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * fifo: by arrival.
 * sjf-aging: jobs past the blocking age first, oldest first; then the rest by effective cost.
 */
export function orderJobs(cfg: SchedulerConfig, pending: readonly PendingJob[], nowMs: number): PendingJob[] {
  if (cfg.policy === "fifo") return [...pending].sort(byArrival);
  const blocking = pending.filter((j) => isBlocking(cfg, j, nowMs)).sort(byArrival);
  const rest = pending
    .filter((j) => !isBlocking(cfg, j, nowMs))
    .sort((a, b) => effectiveCostMn(cfg, a, nowMs) - effectiveCostMn(cfg, b, nowMs) || byArrival(a, b));
  return [...blocking, ...rest];
}

export function decide(cfg: SchedulerConfig, input: SchedulerInput): Decision {
  const seen = new Set<string>();
  const unique: PendingJob[] = [];
  for (const job of input.pending) {
    if (!Number.isInteger(job.estimateMn) || job.estimateMn < 0) {
      throw new RangeError(`estimateMn must be a non-negative integer of milli-Neurons, got ${job.estimateMn} for job ${job.id}`);
    }
    if (seen.has(job.id)) continue;
    seen.add(job.id);
    unique.push(job);
  }

  const decision: Decision = { start: [], defer: [], reject: [] };
  const eligibleAfterMs = nextUtcResetMs(input.nowMs);
  const keyLeft = new Map<string, number>();
  const keyAvailable = (key: string): number => keyLeft.get(key) ?? input.keyAvailableMn[key] ?? Number.POSITIVE_INFINITY;
  let remaining = input.ingestAvailableMn;
  let blocked = false;
  const blockedKeys = new Set<string>();
  const ceiling = Math.min(cfg.ingestBudgetMn, cfg.keyQuotaMn);

  for (const job of orderJobs(cfg, unique, input.nowMs)) {
    if (job.estimateMn > ceiling) {
      decision.reject.push({ id: job.id, reason: "exceeds_daily_budget" });
    } else if (blocked || blockedKeys.has(job.apiKey)) {
      decision.defer.push({ id: job.id, reason: "blocked_by_older_job", eligibleAfterMs });
    } else if (keyAvailable(job.apiKey) < job.estimateMn) {
      decision.defer.push({ id: job.id, reason: "key_quota", eligibleAfterMs });
      // Without this, newer jobs of the same key could keep its quota held across every midnight.
      if (cfg.policy === "fifo" || isBlocking(cfg, job, input.nowMs)) blockedKeys.add(job.apiKey);
    } else if (job.estimateMn <= remaining) {
      decision.start.push(job.id);
      remaining -= job.estimateMn;
      keyLeft.set(job.apiKey, keyAvailable(job.apiKey) - job.estimateMn);
    } else {
      decision.defer.push({ id: job.id, reason: "insufficient_budget", eligibleAfterMs });
      // Holding back later jobs is what lets budget accumulate for this one.
      if (cfg.policy === "fifo" || isBlocking(cfg, job, input.nowMs)) blocked = true;
    }
  }
  return decision;
}
