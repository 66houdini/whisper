import { describe, expect, it } from "vitest";
import { DEFAULT_INGEST_CONFIG } from "../../src/core/ingest";
import { FatalError, ModelError, StepFailedError } from "../../src/core/ports";
import { mulberry32 } from "../../src/core/prng";
import { Faults, NO_FAULTS, type FaultKind } from "../../sim/faults";
import { SimLoop } from "../../sim/loop";
import { MockProvider } from "../../sim/provider";
import { QueueEmulator } from "../../sim/queue";
import { WorkflowEmulator } from "../../sim/workflows";

const T0 = Date.UTC(2026, 10, 15, 9);
const opts = { stepRetries: 3, retryDelayMs: 60_000, restartDelayMs: 30_000, stepLimit: 1024 };

/** Faults that fire exactly where a test says, by kind and occurrence number (1-based). */
function scripted(plan: Partial<Record<FaultKind, number[]>>): Faults {
  return new Faults(mulberry32(1), NO_FAULTS, (kind, n) => (plan[kind]?.includes(n) ? true : undefined));
}

describe("SimLoop", () => {
  it("runs events in time order, ties in insertion order, and advances its clock", async () => {
    const loop = new SimLoop(T0);
    const seen: string[] = [];
    loop.at(T0 + 20, "b", () => void seen.push(`b@${loop.nowMs() - T0}`));
    loop.at(T0 + 10, "a1", () => void seen.push(`a1@${loop.nowMs() - T0}`));
    loop.at(T0 + 10, "a2", () => void seen.push(`a2@${loop.nowMs() - T0}`));
    await loop.run(T0 + 100);
    expect(seen).toEqual(["a1@10", "a2@10", "b@20"]);
    expect(loop.nowMs()).toBe(T0 + 100);
  });

  it("sleeping tasks resume at their simulated time without real waiting", async () => {
    const loop = new SimLoop(T0);
    const log: number[] = [];
    loop.spawn("t", async () => {
      await loop.sleep(86_400_000);
      log.push(loop.nowMs() - T0);
    });
    await loop.run(T0 + 2 * 86_400_000);
    expect(log).toEqual([86_400_000]);
  });

  it("collects errors thrown by spawned tasks", async () => {
    const loop = new SimLoop(T0);
    loop.spawn("bad", async () => {
      throw new Error("boom");
    });
    await loop.run(T0 + 1);
    expect(loop.errors.map((e) => e.message)).toEqual(["bad: boom"]);
  });
});

describe("WorkflowEmulator", () => {
  it("replays checkpointed steps without running them again after a crash after the checkpoint", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({ crashAfterCheckpoint: [1] }), opts);
    const runs = { a: 0, b: 0 };
    await wf.create("i1", async (step) => {
      expect(await step.do("a", async () => ++runs.a)).toBe(1);
      await step.do("b", async () => ++runs.b);
    });
    await loop.run(T0 + 3_600_000);
    expect(runs).toEqual({ a: 1, b: 1 });
    expect(wf.instances.get("i1")).toMatchObject({ status: "complete", restarts: 1 });
  });

  it("a crash before the checkpoint loses the result: the step runs again", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({ crashBeforeCheckpoint: [1] }), opts);
    let runs = 0;
    await wf.create("i1", async (step) => {
      await step.do("a", async () => ++runs);
    });
    await loop.run(T0 + 3_600_000);
    expect(runs).toBe(2);
    expect(wf.instances.get("i1")!.status).toBe("complete");
  });

  it("retries any non-fatal error after the delay, then fails the step with StepFailedError", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({}), opts);
    const times: number[] = [];
    let caught: unknown;
    await wf.create("i1", async (step) => {
      try {
        await step.do("flaky", async () => {
          times.push(loop.nowMs() - T0);
          throw new Error("not yet");
        });
      } catch (e) {
        caught = e;
      }
    });
    await loop.run(T0 + 3_600_000);
    expect(times).toEqual([0, 60_000, 120_000, 180_000]);
    expect(caught).toBeInstanceOf(StepFailedError);
    expect((caught as StepFailedError).step).toBe("flaky");
  });

  it("does not retry a FatalError", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({}), opts);
    let runs = 0;
    let caught: unknown;
    await wf.create("i1", async (step) => {
      try {
        await step.do("bad", async () => {
          runs++;
          throw new FatalError("no");
        });
      } catch (e) {
        caught = e;
      }
    });
    await loop.run(T0 + 3_600_000);
    expect(runs).toBe(1);
    expect(caught).toBeInstanceOf(StepFailedError);
  });

  it("errors the instance when a step result exceeds 1 MiB or the step limit is passed", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({}), { ...opts, stepLimit: 3 });
    let big: unknown;
    await wf.create("big", async (step) => {
      try {
        await step.do("x", async () => "a".repeat(1_048_577));
      } catch (e) {
        big = e;
      }
    });
    await wf.create("many", async (step) => {
      for (let i = 0; i < 5; i++) await step.do(`s${i}`, async () => i);
    });
    await loop.run(T0 + 1000);
    expect(big).toBeInstanceOf(StepFailedError);
    expect(wf.instances.get("many")).toMatchObject({ status: "errored" });
    expect(wf.instances.get("many")!.error).toMatch(/step limit/);
  });

  it("sleepUntil resumes at the requested time and is not counted as a step", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({}), { ...opts, stepLimit: 1 });
    let woke = 0;
    await wf.create("i1", async (step) => {
      await step.sleepUntil("nap", T0 + 5_000);
      woke = loop.nowMs();
      await step.do("only", async () => 1);
    });
    await loop.run(T0 + 10_000);
    expect(woke).toBe(T0 + 5_000);
    expect(wf.instances.get("i1")).toMatchObject({ status: "complete", steps: 1 });
  });

  it("creating an existing instance id is a no-op", async () => {
    const loop = new SimLoop(T0);
    const wf = new WorkflowEmulator(loop, scripted({}), opts);
    let runs = 0;
    const body = async () => void runs++;
    await wf.create("i1", body);
    await wf.create("i1", body);
    await loop.run(T0 + 1000);
    expect(runs).toBe(1);
  });
});

describe("QueueEmulator", () => {
  it("counts a write, a read and a delete per delivered message", async () => {
    const loop = new SimLoop(T0);
    const got: string[] = [];
    const q = new QueueEmulator(loop, scripted({}), async (m) => void got.push(m.jobId));
    await q.send({ jobId: "a" });
    await loop.run(T0 + 3_600_000);
    expect(got).toEqual(["a"]);
    expect([...q.opsByDay.values()]).toEqual([3]);
  });

  it("a duplicate delivery runs the consumer twice and costs a read and a delete more", async () => {
    const loop = new SimLoop(T0);
    const got: string[] = [];
    const q = new QueueEmulator(loop, scripted({ queueDuplicate: [1] }), async (m) => void got.push(m.jobId));
    await q.send({ jobId: "a" });
    await loop.run(T0 + 3_600_000);
    expect(got).toEqual(["a", "a"]);
    expect([...q.opsByDay.values()]).toEqual([5]);
  });
});

describe("MockProvider", () => {
  const chunk = { index: 0, startSec: 0, durationSec: 120 };
  const make = (plan: Partial<Record<FaultKind, number[]>>, capMn = 10_000_000) => {
    const loop = new SimLoop(T0);
    const p = new MockProvider(loop, mulberry32(5), scripted(plan), { capMn, pricing: DEFAULT_INGEST_CONFIG.pricing, models: DEFAULT_INGEST_CONFIG.models });
    return { loop, p };
  };
  const call = async (loop: SimLoop, f: () => Promise<unknown>) => {
    let out: unknown;
    loop.spawn("call", async () => {
      try {
        out = await f();
      } catch (e) {
        out = e;
      }
    });
    await loop.run(loop.nowMs() + 60_000);
    return out;
  };

  it("bills the meter exactly at the published rate and reports it", async () => {
    const { loop, p } = make({});
    const r = (await call(loop, () => p.transcribe({ jobId: "j", audioKey: "k", audioSha256: "a".repeat(64), chunk, measuredSec: chunk.durationSec }))) as { neurons: number; words: unknown[] };
    expect(r.neurons).toBeCloseTo(93.26, 6);
    expect([...p.meterMn.values()]).toEqual([93_260]);
    expect(r.words.length).toBeGreaterThan(0);
  });

  it("a lost response is billed and then fails with billing unknown", async () => {
    const { loop, p } = make({ modelLostResponse: [1] });
    const e = await call(loop, () => p.transcribe({ jobId: "j", audioKey: "k", audioSha256: "a".repeat(64), chunk, measuredSec: chunk.durationSec }));
    expect(e).toBeInstanceOf(ModelError);
    expect(e).toMatchObject({ kind: "transient", billed: "unknown" });
    expect([...p.meterMn.values()]).toEqual([93_260]);
  });

  it("a transient fault fails before billing", async () => {
    const { loop, p } = make({ modelTransient: [1] });
    const e = await call(loop, () => p.transcribe({ jobId: "j", audioKey: "k", audioSha256: "a".repeat(64), chunk, measuredSec: chunk.durationSec }));
    expect(e).toMatchObject({ kind: "transient", billed: "no" });
    expect([...p.meterMn.values()].reduce((a, b) => a + b, 0)).toBe(0);
  });

  it("refuses a call that would pass the day's allocation, without billing it", async () => {
    const { loop, p } = make({}, 100_000);
    await call(loop, () => p.transcribe({ jobId: "j", audioKey: "k", audioSha256: "a".repeat(64), chunk, measuredSec: chunk.durationSec }));
    const e = await call(loop, () => p.transcribe({ jobId: "j", audioKey: "k", audioSha256: "a".repeat(64), chunk, measuredSec: chunk.durationSec }));
    expect(e).toMatchObject({ kind: "budget_exhausted", billed: "no" });
    expect(p.refusals).toBe(1);
    expect([...p.meterMn.values()]).toEqual([93_260]);
  });

  it("keeps actual token counts within the ingest step's upper bounds", async () => {
    const { loop, p } = make({});
    const user = "word ".repeat(2000);
    const r = (await call(loop, () => p.complete({ jobId: "j", system: "sys", user, maxTokens: 400 }))) as { inputTokens: number; outputTokens: number };
    expect(r.inputTokens).toBeLessThanOrEqual(Math.ceil((3 + user.length) / 3));
    expect(r.outputTokens).toBeLessThanOrEqual(400);
  });
});

describe("determinism", () => {
  it("the same seed gives the same trace", async () => {
    const scenario = async (seed: number) => {
      const loop = new SimLoop(T0);
      const faults = new Faults(mulberry32(seed).fork("faults"), { ...NO_FAULTS, crashAfterCheckpoint: 0.3, queueDuplicate: 0.5, queueDelayMaxMs: 60_000 });
      const wf = new WorkflowEmulator(loop, faults, opts);
      const q = new QueueEmulator(loop, faults, async (m) => {
        await wf.create(m.jobId, async (step) => {
          for (let i = 0; i < 5; i++) await step.do(`s${i}`, async () => i);
        });
      });
      for (const id of ["a", "b", "c"]) await q.send({ jobId: id });
      await loop.run(T0 + 3_600_000);
      return loop.trace;
    };
    expect(await scenario(11)).toEqual(await scenario(11));
    expect(await scenario(11)).not.toEqual(await scenario(12));
  });
});
