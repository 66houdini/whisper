import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, nextUtcResetMs } from "../../src/core/clock";
import { DEFAULT_LEDGER_CONFIG, poolBudgetMn } from "../../src/core/ledger-math";
import {
  DEFAULT_SCHEDULER_CONFIG,
  decide,
  effectiveCostMn,
  isBlocking,
  orderJobs,
  type PendingJob,
  type SchedulerConfig,
} from "../../src/core/scheduler";

const NOW = Date.UTC(2026, 10, 13, 12);
const cfg: SchedulerConfig = { policy: "sjf-aging", agingMnPerHour: 100, blockingAgeMs: DAY_MS, ingestBudgetMn: 7_700, keyQuotaMn: 7_700 };
const fifo: SchedulerConfig = { ...cfg, policy: "fifo" };
const job = (id: string, estimateMn: number, ageMs = 0, apiKey = "k1"): PendingJob => ({ id, apiKey, estimateMn, enqueuedAtMs: NOW - ageMs });
const input = (pending: PendingJob[], ingestAvailableMn: number, keyAvailableMn: Record<string, number> = {}) => ({
  nowMs: NOW,
  ingestAvailableMn,
  keyAvailableMn,
  pending,
});
const ids = (jobs: PendingJob[]) => jobs.map((j) => j.id);

describe("defaults", () => {
  it("match the design", () => {
    expect(DEFAULT_SCHEDULER_CONFIG).toEqual({ policy: "sjf-aging", agingMnPerHour: 100_000, blockingAgeMs: DAY_MS, ingestBudgetMn: 7_700_000, keyQuotaMn: 3_850_000 });
  });

  it("take their budgets from the ledger defaults, so the two cannot drift apart", () => {
    expect(DEFAULT_SCHEDULER_CONFIG.ingestBudgetMn).toBe(poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest"));
    expect(DEFAULT_SCHEDULER_CONFIG.keyQuotaMn).toBe(DEFAULT_LEDGER_CONFIG.keyQuotaMn);
  });
});

describe("ordering", () => {
  it("sjf-aging puts the cheapest job first", () => {
    expect(ids(orderJobs(cfg, [job("a", 500), job("b", 100), job("c", 300)], NOW))).toEqual(["b", "c", "a"]);
  });

  it("an age credit lets an older, larger job overtake a fresh, smaller one", () => {
    const old = job("old", 500, 2 * HOUR_MS);
    expect(effectiveCostMn(cfg, old, NOW)).toBe(300);
    expect(ids(orderJobs(cfg, [job("fresh", 350), old], NOW))).toEqual(["old", "fresh"]);
  });

  it("jobs waiting past the blocking age go first, oldest first, whatever their size", () => {
    const a = job("a", 7_000, DAY_MS + 5);
    const b = job("b", 6_000, DAY_MS + 9);
    expect(isBlocking(cfg, a, NOW)).toBe(true);
    expect(isBlocking(cfg, job("young", 1, DAY_MS - 1), NOW)).toBe(false);
    expect(ids(orderJobs(cfg, [job("tiny", 1), a, b], NOW))).toEqual(["b", "a", "tiny"]);
  });

  it("ties break by enqueue time, then id", () => {
    expect(ids(orderJobs(cfg, [job("b", 100), job("a", 100)], NOW))).toEqual(["a", "b"]);
  });

  it("fifo orders by enqueue time only", () => {
    expect(ids(orderJobs(fifo, [job("big-old", 5_000, 10), job("small-new", 1, 0)], NOW))).toEqual(["big-old", "small-new"]);
  });
});

describe("decide", () => {
  it("starts the jobs that fit, cheapest first, and defers the rest to the next reset", () => {
    const d = decide(cfg, input([job("a", 500), job("b", 100), job("c", 300)], 450));
    expect(d.start).toEqual(["b", "c"]);
    expect(d.defer).toEqual([{ id: "a", reason: "insufficient_budget", eligibleAfterMs: nextUtcResetMs(NOW) }]);
    expect(d.reject).toEqual([]);
  });

  it("a blocking job that does not fit stops everything behind it", () => {
    const d = decide(cfg, input([job("tiny", 10), job("big", 6_000, DAY_MS + 1)], 5_000));
    expect(d.start).toEqual([]);
    expect(d.defer).toEqual([
      { id: "big", reason: "insufficient_budget", eligibleAfterMs: nextUtcResetMs(NOW) },
      { id: "tiny", reason: "blocked_by_older_job", eligibleAfterMs: nextUtcResetMs(NOW) },
    ]);
  });

  it("a job that does not fit but is younger than the blocking age lets smaller jobs through", () => {
    const d = decide(cfg, input([job("tiny", 10), job("big", 6_000, DAY_MS - 1)], 5_000));
    expect(d.start).toEqual(["tiny"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([["big", "insufficient_budget"]]);
  });

  it("a blocking job that fits starts, and later jobs use what is left", () => {
    const d = decide(cfg, input([job("tiny", 10), job("big", 4_000, DAY_MS + 1), job("mid", 2_000)], 5_000));
    expect(d.start).toEqual(["big", "tiny"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([["mid", "insufficient_budget"]]);
  });

  it("fifo: a head of line that does not fit blocks everything behind it", () => {
    const d = decide(fifo, input([job("small", 10, 0), job("head", 6_000, 5)], 5_000));
    expect(d.start).toEqual([]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([
      ["head", "insufficient_budget"],
      ["small", "blocked_by_older_job"],
    ]);
  });

  it("a job over its key quota is deferred without blocking other keys", () => {
    const d = decide(cfg, input([job("mine", 500, DAY_MS + 1, "k1"), job("theirs", 600, 0, "k2")], 5_000, { k1: 400 }));
    expect(d.start).toEqual(["theirs"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([["mine", "key_quota"]]);
  });

  it("counts a key's earlier starts in the same decision against its quota", () => {
    const d = decide(cfg, input([job("a", 300), job("b", 300), job("c", 300, 0, "k2")], 5_000, { k1: 500 }));
    expect(d.start).toEqual(["a", "c"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([["b", "key_quota"]]);
  });

  it("rejects a job larger than one key's whole daily quota (review I1)", () => {
    const d = decide({ ...cfg, keyQuotaMn: 500 }, input([job("big", 600, DAY_MS * 400)], 7_700));
    expect(d.reject).toEqual([{ id: "big", reason: "exceeds_daily_budget" }]);
  });

  it("an old job held back by its key quota stops newer jobs of the same key, not other keys (review I2)", () => {
    const d = decide(cfg, input([job("old", 500, DAY_MS + 1, "k1"), job("new", 10, 0, "k1"), job("other", 10, 0, "k2")], 5_000, { k1: 400 }));
    expect(d.start).toEqual(["other"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([
      ["old", "key_quota"],
      ["new", "blocked_by_older_job"],
    ]);
  });

  it("fifo: a key-quota deferral holds back later jobs of that key", () => {
    const d = decide(fifo, input([job("head", 500, 5, "k1"), job("next", 10, 0, "k1"), job("other", 10, 0, "k2")], 5_000, { k1: 400 }));
    expect(d.start).toEqual(["other"]);
    expect(d.defer.map((x) => [x.id, x.reason])).toEqual([
      ["head", "key_quota"],
      ["next", "blocked_by_older_job"],
    ]);
  });

  it("rejects a job that could never fit in a whole day", () => {
    const d = decide(cfg, input([job("huge", 7_701, DAY_MS * 3), job("ok", 100)], 7_700));
    expect(d.reject).toEqual([{ id: "huge", reason: "exceeds_daily_budget" }]);
    expect(d.start).toEqual(["ok"]);
  });
});

describe("review focus", () => {
  it("duplicate ids: the first occurrence wins and no job appears twice", () => {
    const d = decide(cfg, input([job("a", 100), job("a", 9_999), job("b", 50)], 1_000));
    expect(d.start).toEqual(["b", "a"]);
    expect(d.defer).toEqual([]);
    expect(d.reject).toEqual([]);
  });

  it("degenerate inputs give a valid decision", () => {
    expect(decide(cfg, input([], 1_000))).toEqual({ start: [], defer: [], reject: [] });
    expect(decide(cfg, input([job("free", 0)], 0)).start).toEqual(["free"]);
    const negative = decide(cfg, input([job("free", 0), job("a", 10)], -50));
    expect(negative.start).toEqual([]);
    expect(negative.defer.map((x) => x.id).sort()).toEqual(["a", "free"]);
  });

  it("rejects invalid estimates", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => decide(cfg, input([job("x", bad)], 1_000))).toThrow(RangeError);
    }
  });
});
