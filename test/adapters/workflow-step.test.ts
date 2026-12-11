import { describe, expect, it } from "vitest";
import { STEP_CONFIG, workflowStepRunner, type WorkflowStepLike } from "../../src/adapters/workflow-step";
import { FatalError, RetryableError, StepFailedError } from "../../src/core/ports";

class NonRetryable extends Error {}

/** Behaves like Workflows' step: memoises results by name, retries up to config.retries.limit, stops on NonRetryable. */
function fakeStep(): WorkflowStepLike & { attempts: Record<string, number>; configs: unknown[]; sleeps: { name: string; at: Date }[] } {
  const done = new Map<string, unknown>();
  const attempts: Record<string, number> = {};
  const configs: unknown[] = [];
  const sleeps: { name: string; at: Date }[] = [];
  return {
    attempts,
    configs,
    sleeps,
    async do(name, config, fn) {
      configs.push(config);
      if (done.has(name)) return done.get(name) as never;
      for (let i = 0; ; i++) {
        attempts[name] = (attempts[name] ?? 0) + 1;
        try {
          const r = await fn();
          done.set(name, r);
          return r;
        } catch (e) {
          if (e instanceof NonRetryable || i >= config.retries.limit) throw e;
        }
      }
    },
    async sleepUntil(name, at) {
      sleeps.push({ name, at });
    },
  };
}

describe("workflowStepRunner", () => {
  it("runs every step with retries that outlast the 15-minute attempt timeout", async () => {
    const step = fakeStep();
    const r = workflowStepRunner(step, (m) => new NonRetryable(m), () => 0);
    expect(await r.do("a", async () => 7)).toBe(7);
    expect(step.configs[0]).toEqual(STEP_CONFIG);
    expect(STEP_CONFIG).toEqual({ retries: { limit: 10, delay: "5 minutes", backoff: "constant" }, timeout: "10 minutes" });
  });

  it("a FatalError is not retried and surfaces as StepFailedError naming the step", async () => {
    const step = fakeStep();
    const r = workflowStepRunner(step, (m) => new NonRetryable(m), () => 0);
    const e = await r.do("bad", async () => {
      throw new FatalError("no audio");
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepFailedError);
    expect(e).toMatchObject({ step: "bad", message: "no audio" });
    expect(step.attempts["bad"]).toBe(1);
  });

  it("other errors are retried; when retries run out the step fails with StepFailedError", async () => {
    const step = fakeStep();
    const r = workflowStepRunner(step, (m) => new NonRetryable(m), () => 0);
    let n = 0;
    expect(await r.do("flaky", async () => (++n < 3 ? Promise.reject(new RetryableError("not yet")) : "ok"))).toBe("ok");
    const e = await r.do("never", async () => {
      throw new Error("still failing");
    }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(StepFailedError);
    expect(step.attempts["never"]).toBe(11);
  });

  it("sleeps until a future time, and skips a sleep whose time has passed (Workflows would throw)", async () => {
    const step = fakeStep();
    const r = workflowStepRunner(step, (m) => new NonRetryable(m), () => 1_000);
    await r.sleepUntil("wait:a", 5_000);
    await r.sleepUntil("wait:b", 500);
    expect(step.sleeps).toEqual([{ name: "wait:a", at: new Date(5_000) }]);
  });
});
