import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS } from "../../src/core/clock";
import { decide, type PendingJob, type SchedulerConfig } from "../../src/core/scheduler";

const BUDGET = 1_000;
const KEY_QUOTA = 600;
const KEYS = ["k0", "k1", "k2"] as const;
const sjf: SchedulerConfig = { policy: "sjf-aging", agingMnPerHour: 10, blockingAgeMs: DAY_MS, ingestBudgetMn: BUDGET, keyQuotaMn: KEY_QUOTA };
const fifo: SchedulerConfig = { ...sjf, policy: "fifo" };
const policies = fc.constantFrom(sjf, fifo);

// ---------- single-decision properties ----------

const NOW = Date.UTC(2026, 10, 13, 12);
const jobArb: fc.Arbitrary<PendingJob> = fc.record({
  id: fc.integer({ min: 0, max: 30 }).map((n) => `j${n}`),
  apiKey: fc.constantFrom(...KEYS),
  estimateMn: fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: BUDGET + 200 })),
  // A few fixed times as well as arbitrary ones, so that exact ties in cost and age actually occur.
  enqueuedAtMs: fc.oneof(fc.constantFrom(NOW, NOW - HOUR_MS, NOW - 2 * DAY_MS), fc.integer({ min: NOW - 3 * DAY_MS, max: NOW })),
});
const inputArb = fc.record({
  nowMs: fc.constant(NOW),
  ingestAvailableMn: fc.integer({ min: -100, max: BUDGET }),
  keyAvailableMn: fc.dictionary(fc.constantFrom("k0", "k1"), fc.integer({ min: 0, max: KEY_QUOTA })),
  pending: fc.array(jobArb, { maxLength: 40, size: "max" }),
});

function firstById(pending: readonly PendingJob[]): Map<string, PendingJob> {
  const m = new Map<string, PendingJob>();
  for (const j of pending) if (!m.has(j.id)) m.set(j.id, j);
  return m;
}

describe("scheduler: single decision", () => {
  it("never starts more than fits the budget or a key's quota", () => {
    fc.assert(
      fc.property(policies, inputArb, (cfg, input) => {
        const jobs = firstById(input.pending);
        const d = decide(cfg, input);
        const perKey = new Map<string, number>();
        let total = 0;
        for (const id of d.start) {
          const j = jobs.get(id)!;
          total += j.estimateMn;
          perKey.set(j.apiKey, (perKey.get(j.apiKey) ?? 0) + j.estimateMn);
        }
        expect(total).toBeLessThanOrEqual(Math.max(0, input.ingestAvailableMn));
        for (const [key, used] of perKey) expect(used).toBeLessThanOrEqual(input.keyAvailableMn[key] ?? Infinity);
      }),
      { numRuns: 500 },
    );
  });

  it("puts every distinct job in exactly one of start, defer, reject; rejects exactly the jobs that can never fit", () => {
    fc.assert(
      fc.property(policies, inputArb, (cfg, input) => {
        const d = decide(cfg, input);
        const all = [...d.start, ...d.defer.map((x) => x.id), ...d.reject.map((x) => x.id)];
        expect(all.slice().sort()).toEqual([...firstById(input.pending).keys()].sort());
        const ceiling = Math.min(cfg.ingestBudgetMn, cfg.keyQuotaMn);
        const oversize = [...firstById(input.pending).values()].filter((j) => j.estimateMn > ceiling).map((j) => j.id);
        expect(d.reject.map((r) => r.id).sort()).toEqual(oversize.sort());
      }),
      { numRuns: 500 },
    );
  });

  it("does not depend on the order of the pending list", () => {
    // Distinct ids: with duplicates, "first occurrence wins" makes order matter by design.
    const distinct = inputArb.map((i) => ({ ...i, pending: [...firstById(i.pending).values()] }));
    fc.assert(
      fc.property(policies, distinct, fc.infiniteStream(fc.nat()), (cfg, input, keys) => {
        const it = keys[Symbol.iterator]();
        const shuffled = input.pending
          .map((j) => ({ j, k: it.next().value as number }))
          .sort((a, b) => a.k - b.k)
          .map((x) => x.j);
        expect(decide(cfg, { ...input, pending: shuffled })).toEqual(decide(cfg, input));
      }),
      { numRuns: 300 },
    );
  });
});

// ---------- multi-day starvation model ----------
//
// A started job holds its estimate until it finishes, possibly after one or two midnights, then
// spends some fraction of it; the rest is released, so budget can come back mid-day. Spend lands on
// the day the job finishes. Pool and key availability are what a ledger would report.

const MAX_HOLD_MS = 1.5 * DAY_MS;

interface Arrival {
  id?: string;
  apiKey: string;
  estimateMn: number;
  durationMs: number;
  /** Fraction of the estimate actually spent, in [0, 1]. */
  spend: number;
}
interface Call {
  offsetMs: number;
  arrivals: Arrival[];
}
type Script = Call[][];

interface Outcome {
  startedAtMs: Map<string, number>;
  enqueuedAtMs: Map<string, number>;
  rejected: Set<string>;
}

const BASE = Date.UTC(2026, 0, 1);

function simulate(cfg: SchedulerConfig, script: Script): Outcome {
  const startedAtMs = new Map<string, number>();
  const enqueuedAtMs = new Map<string, number>();
  const rejected = new Set<string>();
  const meta = new Map<string, Arrival>();
  let pending: PendingJob[] = [];
  let inFlight: { key: string; estimateMn: number; spentMn: number; doneAtMs: number }[] = [];
  let n = 0;

  script.forEach((calls, day) => {
    const dayStart = BASE + day * DAY_MS;
    let spentToday = 0;
    const keySpentToday = new Map<string, number>();
    for (const call of calls) {
      const nowMs = dayStart + call.offsetMs;
      for (const a of call.arrivals) {
        const id = a.id ?? `adv${n++}`;
        meta.set(id, a);
        enqueuedAtMs.set(id, nowMs);
        pending.push({ id, apiKey: a.apiKey, estimateMn: a.estimateMn, enqueuedAtMs: nowMs });
      }
      for (const f of inFlight.filter((x) => x.doneAtMs <= nowMs && x.doneAtMs >= dayStart)) {
        spentToday += f.spentMn;
        keySpentToday.set(f.key, (keySpentToday.get(f.key) ?? 0) + f.spentMn);
      }
      inFlight = inFlight.filter((x) => x.doneAtMs > nowMs);
      const held = inFlight.reduce((s, x) => s + x.estimateMn, 0);
      const keyAvailableMn: Record<string, number> = {};
      for (const k of KEYS) {
        const keyHeld = inFlight.filter((x) => x.key === k).reduce((s, x) => s + x.estimateMn, 0);
        keyAvailableMn[k] = cfg.keyQuotaMn - (keySpentToday.get(k) ?? 0) - keyHeld;
      }

      const d = decide(cfg, { nowMs, ingestAvailableMn: cfg.ingestBudgetMn - spentToday - held, keyAvailableMn, pending });
      for (const id of d.start) {
        const a = meta.get(id)!;
        startedAtMs.set(id, nowMs);
        inFlight.push({ key: a.apiKey, estimateMn: a.estimateMn, spentMn: Math.floor(a.estimateMn * a.spend), doneAtMs: nowMs + a.durationMs });
      }
      for (const r of d.reject) rejected.add(r.id);
      const gone = new Set([...d.start, ...d.reject.map((r) => r.id)]);
      pending = pending.filter((j) => !gone.has(j.id));
    }
  });
  return { startedAtMs, enqueuedAtMs, rejected };
}

const estimateArb = fc.oneof(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: KEY_QUOTA }), fc.constant(KEY_QUOTA), fc.integer({ min: KEY_QUOTA + 1, max: BUDGET + 100 }));
const arrivalArb: fc.Arbitrary<Arrival> = fc.record({
  apiKey: fc.constantFrom(...KEYS),
  estimateMn: estimateArb,
  durationMs: fc.oneof(fc.integer({ min: 1, max: DAY_MS - 1 }), fc.integer({ min: 1, max: MAX_HOLD_MS })),
  spend: fc.oneof(fc.constant(1), fc.double({ min: 0, max: 1, noNaN: true })),
});
const callsArb = (minOffset: number) =>
  fc
    .array(fc.record({ offsetMs: fc.integer({ min: minOffset, max: DAY_MS - 1 }), arrivals: fc.array(arrivalArb, { maxLength: 4 }) }), { maxLength: 4 })
    .map((cs) => cs.sort((a, b) => a.offsetMs - b.offsetMs));

const DAYS = 14;
/**
 * Day 0: k older jobs at the reset, the target at a random time, then adversary arrivals after it.
 * Every later day: a call at the reset plus up to four more, each bringing up to four new jobs.
 */
const starvationScript = fc
  .record({
    older: fc.array(arrivalArb, { maxLength: 2 }),
    target: arrivalArb.filter((a) => a.estimateMn <= KEY_QUOTA),
    targetOffsetMs: fc.integer({ min: 1, max: DAY_MS - 2 }),
  })
  .chain(({ older, target, targetOffsetMs }) =>
    fc.record({
      older: fc.constant(older),
      target: fc.constant(target),
      targetOffsetMs: fc.constant(targetOffsetMs),
      day0: callsArb(targetOffsetMs + 1),
      later: fc.array(fc.record({ reset: fc.array(arrivalArb, { maxLength: 3 }), calls: callsArb(1) }), { minLength: DAYS - 1, maxLength: DAYS - 1 }),
    }),
  )
  .map(({ older, target, targetOffsetMs, day0, later }): Script => [
    [
      { offsetMs: 0, arrivals: older.map((o, i) => ({ ...o, id: `older${i}` })) },
      { offsetMs: targetOffsetMs, arrivals: [{ ...target, id: "target" }] },
      ...day0,
    ],
    ...later.map((d) => [{ offsetMs: 0, arrivals: d.reset }, ...d.calls]),
  ]);

/**
 * Why the bound holds. Let B be when the target starts holding back others: its enqueue time under
 * fifo, enqueue + blockingAgeMs under sjf-aging. From B on, while the target waits, every decision
 * either starts a job ordered before it (there are finitely many: the jobs enqueued earlier) or holds
 * back the jobs behind it, globally or for its key. Once nothing new can start, every hold drains
 * within MAX_HOLD_MS and the next reset gives a whole budget and a whole key quota, so the job at the
 * head starts. Each job ordered before the target can cost at most one such cycle, and the target's
 * own key-then-pool transition at most one more: B + (older + 2) * (MAX_HOLD_MS + DAY_MS).
 */
function boundFor(cfg: SchedulerConfig, out: Outcome): number {
  const enq = out.enqueuedAtMs.get("target")!;
  const older = [...out.enqueuedAtMs].filter(([id, t]) => id !== "target" && !out.rejected.has(id) && (t < enq || (t === enq && id < "target"))).length;
  const b = cfg.policy === "fifo" ? enq : enq + cfg.blockingAgeMs;
  return b + (older + 2) * (MAX_HOLD_MS + DAY_MS);
}

describe("scheduler: starvation", () => {
  it("a job that can fit starts within a bound set by the jobs ahead of it and the longest hold, under both policies", () => {
    let worst = 0;
    fc.assert(
      fc.property(policies, starvationScript, (cfg, script) => {
        const out = simulate(cfg, script);
        const bound = boundFor(cfg, out);
        expect(bound, "script must outlast the bound").toBeLessThanOrEqual(BASE + DAYS * DAY_MS);
        const started = out.startedAtMs.get("target");
        expect(started, "target never started").toBeDefined();
        expect(started!).toBeLessThanOrEqual(bound);
        const enq = out.enqueuedAtMs.get("target")!;
        worst = Math.max(worst, (started! - enq) / (bound - enq));
      }),
      { numRuns: 400 },
    );
    expect(worst, "the generator produced at least one real wait").toBeGreaterThan(0);
  });

  // One small job started late each evening keeps a hold across every midnight, so a job that needs
  // a whole day's budget (or a whole key quota) never sees it whole unless something holds the trickle back.
  const eveningTrickle = (days: number, key: string, target: number): Script =>
    Array.from({ length: days }, (_, day) => [
      { offsetMs: 0, arrivals: day === 0 ? [{ id: "first", apiKey: key, estimateMn: 1, durationMs: 23.5 * HOUR_MS, spend: 1 }] : [] },
      { offsetMs: 12 * HOUR_MS, arrivals: day === 0 ? [{ id: "target", apiKey: "k0", estimateMn: target, durationMs: HOUR_MS, spend: 1 }] : [] },
      { offsetMs: 23 * HOUR_MS, arrivals: [{ apiKey: key, estimateMn: 1, durationMs: 2 * HOUR_MS, spend: 1 }] },
    ]);
  const agingOnly: SchedulerConfig = { ...sjf, blockingAgeMs: Number.POSITIVE_INFINITY };
  const wholeDay: SchedulerConfig = { ...sjf, keyQuotaMn: BUDGET };

  it("pool: with the blocking rule a whole-budget job starts on day 2; fifo on day 1", () => {
    expect(simulate(wholeDay, eveningTrickle(30, "k1", BUDGET)).startedAtMs.has("target")).toBe(true);
    expect(dayOf(simulate(wholeDay, eveningTrickle(30, "k1", BUDGET)), "target")).toBe(2);
    expect(dayOf(simulate({ ...wholeDay, policy: "fifo" }, eveningTrickle(30, "k1", BUDGET)), "target")).toBe(1);
  });

  it("pool: without the blocking rule, aging alone leaves the same job waiting after 30 days", () => {
    expect(simulate({ ...agingOnly, keyQuotaMn: BUDGET }, eveningTrickle(30, "k1", BUDGET)).startedAtMs.has("target")).toBe(false);
  });

  it("key quota: a whole-quota job behind a same-key trickle starts on day 2; fifo on day 1 (review I2)", () => {
    expect(dayOf(simulate(sjf, eveningTrickle(30, "k0", KEY_QUOTA)), "target")).toBe(2);
    expect(dayOf(simulate(fifo, eveningTrickle(30, "k0", KEY_QUOTA)), "target")).toBe(1);
  });

  it("key quota: without the blocking rule the same job waits forever", () => {
    expect(simulate(agingOnly, eveningTrickle(30, "k0", KEY_QUOTA)).startedAtMs.has("target")).toBe(false);
  });
});

function dayOf(out: Outcome, id: string): number | undefined {
  const t = out.startedAtMs.get(id);
  return t === undefined ? undefined : Math.floor((t - BASE) / DAY_MS);
}
