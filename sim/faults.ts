/** Seeded fault injection. Every decision to inject a fault is drawn here and counted. */
import type { Rng } from "../src/core/prng";

export interface FaultRates {
  /** A queue message is delivered a second time. */
  queueDuplicate: number;
  /** Extra delivery delay, uniform in [0, max]: produces reordering. */
  queueDelayMaxMs: number;
  /** A step's function ran (side effects happened) but the instance died before the checkpoint. */
  crashBeforeCheckpoint: number;
  /** The instance died just after a checkpoint. */
  crashAfterCheckpoint: number;
  /** A model call fails before anything is billed. */
  modelTransient: number;
  /** A model call is billed, but the response never arrives. */
  modelLostResponse: number;
  /** A vector write becomes readable after a delay, uniform in [0, max]. */
  vectorVisibilityMaxMs: number;
  /** The first write of a vector never becomes readable (a later write of the same id does). */
  vectorNeverVisible: number;
  /** A queue consumer or cron pass dies before one of its writes (a reserve, a job write, a start). */
  consumerCrash: number;
  /** A crashed instance takes hours, not a minute, to come back: long enough for a user to retry the job meanwhile. */
  slowRestart: number;
  slowRestartMaxMs: number;
  /** Per vector read: vectors read before read as missing again, for up to readRegressMaxMs; processedUpTo reads one mutation back. */
  readRegress: number;
  readRegressMaxMs: number;
  /** Per step: the platform ends the instance as errored after the step ran, before its checkpoint, and never restarts it. */
  instanceKilled: number;
  /** Per question: the request dies at one of its ledger calls and never comes back (M6); the sweep must release its hold. */
  askAbandoned: number;
}

export type FaultKind = "queueDuplicate" | "crashBeforeCheckpoint" | "crashAfterCheckpoint" | "modelTransient" | "modelLostResponse" | "vectorNeverVisible" | "consumerCrash" | "slowRestart" | "instanceKilled" | "readRegress" | "askAbandoned";
export type DelayKind = "queueDelayMaxMs" | "vectorVisibilityMaxMs" | "slowRestartMaxMs" | "readRegressMaxMs";

export const DEFAULT_FAULTS: FaultRates = {
  queueDuplicate: 0.1,
  queueDelayMaxMs: 30 * 60_000,
  crashBeforeCheckpoint: 0.02,
  crashAfterCheckpoint: 0.02,
  modelTransient: 0.03,
  modelLostResponse: 0.03,
  vectorVisibilityMaxMs: 10 * 60_000,
  vectorNeverVisible: 0.002,
  consumerCrash: 0.01,
  slowRestart: 0.1,
  slowRestartMaxMs: 6 * 3_600_000,
  readRegress: 0.05,
  readRegressMaxMs: 10 * 60_000,
  instanceKilled: 0.0005, // a 90-step job is killed in ~4.5% of runs; four in a row would exhaust the sim user's retries
  askAbandoned: 0.03,
};

export const NO_FAULTS: FaultRates = {
  queueDuplicate: 0,
  queueDelayMaxMs: 0,
  crashBeforeCheckpoint: 0,
  crashAfterCheckpoint: 0,
  modelTransient: 0,
  modelLostResponse: 0,
  vectorVisibilityMaxMs: 0,
  vectorNeverVisible: 0,
  consumerCrash: 0,
  slowRestart: 0,
  slowRestartMaxMs: 0,
  readRegress: 0,
  readRegressMaxMs: 0,
  instanceKilled: 0,
  askAbandoned: 0,
};

export class Faults {
  readonly fired: Record<string, number> = {};
  private readonly seen: Record<string, number> = {};

  /** `override(kind, n)` can force the n-th opportunity of a kind (1-based); tests use it to place faults exactly. */
  constructor(
    private readonly rng: Rng,
    private readonly rates: FaultRates,
    private readonly override?: (kind: FaultKind, n: number) => boolean | undefined,
  ) {}

  roll(kind: FaultKind): boolean {
    const n = (this.seen[kind] = (this.seen[kind] ?? 0) + 1);
    const forced = this.override?.(kind, n);
    const hit = forced ?? (this.rates[kind] > 0 && this.rng.next() < this.rates[kind]);
    if (hit) this.fired[kind] = (this.fired[kind] ?? 0) + 1;
    return hit;
  }

  delayMs(kind: DelayKind): number {
    const max = this.rates[kind];
    if (max <= 0) return 0;
    const d = this.rng.int(0, max);
    if (d > 0) this.fired[kind] = (this.fired[kind] ?? 0) + 1;
    return d;
  }
}
