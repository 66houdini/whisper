import { describe, expect, it, vi } from "vitest";
import { DEFAULT_FAULTS, NO_FAULTS } from "../../sim/faults";
import { DEFAULT_RUN, runSim, type PlantedBug } from "../../sim/run";

// Each test simulates one or many whole weeks: 5-45 s alone, longer beside the rest of the suite.
vi.setConfig({ testTimeout: 240_000 });

describe("runSim", () => {
  it("seed 1 without faults: no violations, and every distinct upload ends ready", async () => {
    const r = await runSim({ ...DEFAULT_RUN, seed: 1, faults: NO_FAULTS });
    expect(r.violations).toEqual([]);
    expect(r.metrics.jobsReady).toBe(r.metrics.jobs);
    expect(r.metrics.workflowRestarts).toBe(0);
  });

  it("seeds 1-4 with default faults: no violations under SJF-aging or FIFO (the fuzzer covers many more)", async () => {
    for (let seed = 1; seed <= 4; seed++) {
      for (const policy of ["sjf-aging", "fifo"] as const) {
        const r = await runSim({ ...DEFAULT_RUN, seed, policy });
        expect(r.violations, `seed ${seed} ${policy}`).toEqual([]);
        expect(r.metrics.providerRefusals).toBe(0);
        expect(r.metrics.maxCallsPerInvocation).toBeGreaterThan(0);
        expect(r.metrics.maxCallsPerInvocation).toBeLessThanOrEqual(50);
        expect(r.metrics.ledgerOverMeterNeurons).toBeGreaterThanOrEqual(0);
      }
    }
  }, 240_000); // M6 questions make each run several times slower: the ledger copies its records per write

  it("instances the platform kills (1% per step) never leave a job stranded as running", async () => {
    for (let seed = 1; seed <= 2; seed++) {
      const r = await runSim({ ...DEFAULT_RUN, seed, faults: { ...DEFAULT_FAULTS, instanceKilled: 0.01 } });
      expect(r.metrics.faultsFired["instanceKilled"] ?? 0, `seed ${seed}`).toBeGreaterThan(0);
      // A job killed four times in a row is an unrecovered failure the user sees; never one left running.
      expect(r.violations.filter((v) => v.invariant !== "unrecovered-failure"), `seed ${seed}`).toEqual([]);
    }
  }, 120_000);

  it("reads that go backwards (20% of vector reads) never let a job be marked ready unreadable or written twice", async () => {
    const r = await runSim({ ...DEFAULT_RUN, seed: 3, faults: { ...DEFAULT_FAULTS, readRegress: 0.2 } });
    expect(r.metrics.faultsFired["readRegress"] ?? 0).toBeGreaterThan(0);
    expect(r.violations).toEqual([]);
  }, 120_000);

  it("is deterministic: the same seed gives identical metrics and trace", async () => {
    const a = await runSim({ ...DEFAULT_RUN, seed: 7, trace: true });
    const b = await runSim({ ...DEFAULT_RUN, seed: 7, trace: true });
    expect(b.metrics).toEqual(a.metrics);
    expect(b.trace).toEqual(a.trace);
    const c = await runSim({ ...DEFAULT_RUN, seed: 8 });
    expect(c.metrics).not.toEqual(a.metrics);
  });

  it("the naive baseline runs out of budget part-way through jobs", async () => {
    let paused = 0;
    for (let seed = 1; seed <= 4; seed++) paused += (await runSim({ ...DEFAULT_RUN, seed, policy: "naive" })).metrics.midJobBudgetPauses;
    expect(paused).toBeGreaterThan(0);
  });
});

describe("planted bugs are caught", () => {
  const cases: [PlantedBug, string[]][] = [
    ["unstable-vector-ids", ["exactly-once-vectors", "no-orphan-vectors"]],
    ["reused-attempt-ids", ["ledger-not-below-meter"]],
    ["ledger-bypassed", ["admitted-before-spend", "no-provider-refusals"]],
    ["verify-lies", ["ready-implies-readable"]],
    ["unbatched-calls", ["calls-per-invocation"]],
    ["audio-swapped", ["transcribe-within-measured"]],
    ["sweep-ignores-status", ["no-stranded-running"]],
    ["ask-skips-release", ["ask-released"]],
    ["ask-ignores-key", ["ask-own-key"]],
  ];
  for (const [bug, invariants] of cases) {
    it(`${bug} is found within 50 seeds`, async () => {
      for (let seed = 1; seed <= 50; seed++) {
        const r = await runSim({ ...DEFAULT_RUN, seed, plantBug: bug });
        if (r.violations.some((v) => invariants.includes(v.invariant))) return;
      }
      throw new Error(`${bug} not detected in 50 seeds`);
    });
  }
});

describe("questions in the simulator (M6)", () => {
  it("seed 1 asks questions every day: some answered with citations, some retrieved, some abandoned, none left holding", async () => {
    const r = await runSim({ ...DEFAULT_RUN, seed: 1 });
    expect(r.violations).toEqual([]);
    const q = r.metrics.questions;
    expect(q.asked).toBeGreaterThan(100);
    expect(q.answer).toBeGreaterThan(0);
    expect(q.retrieved).toBeGreaterThan(0);
    expect(q.embeddingCached).toBeGreaterThan(0);
    expect(q.abandoned).toBeGreaterThan(0); // requests that died mid-question, left for the sweep
    expect(r.metrics.neuronsQueryMaxDay).toBeLessThanOrEqual(2_000);
  });
});
