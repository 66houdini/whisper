/**
 * The StepRunner contract (src/core/ports.ts) over Cloudflare Workflows' step API.
 *
 * - Every step retries for longer than the ledger's 15-minute attempt timeout and Vectorize's
 *   measured visibility delay (up to 240 s in M3): 10 retries, 5 minutes apart.
 * - FatalError becomes Workflows' NonRetryableError, so it is not retried.
 * - A step that finally fails surfaces to core as StepFailedError naming the step.
 * - Workflows throws if a sleep's time has already passed; such a sleep is skipped instead, which
 *   replays the same way.
 */
import { FatalError, StepFailedError, type StepRunner } from "../core/ports";

export const STEP_CONFIG = {
  retries: { limit: 10, delay: "5 minutes", backoff: "constant" },
  timeout: "10 minutes",
} as const;

/** The part of Workflows' WorkflowStep this adapter uses. */
export interface WorkflowStepLike {
  do<T>(name: string, config: typeof STEP_CONFIG, fn: () => Promise<T>): Promise<T>;
  sleepUntil(name: string, at: Date): Promise<void>;
}

export function workflowStepRunner(step: WorkflowStepLike, nonRetryable: (message: string) => Error, nowMs: () => number): StepRunner {
  return {
    async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
      try {
        return await step.do(name, STEP_CONFIG, async () => {
          try {
            return await fn();
          } catch (e) {
            if (e instanceof FatalError) throw nonRetryable(e.message);
            throw e;
          }
        });
      } catch (e) {
        throw new StepFailedError(name, e instanceof Error ? e.message : String(e));
      }
    },
    async sleepUntil(name: string, atMs: number): Promise<void> {
      if (atMs > nowMs()) await step.sleepUntil(name, new Date(atMs));
    },
  };
}
