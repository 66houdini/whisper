import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS } from "../../src/core/clock";
import { decide, type PendingJob, type SchedulerConfig } from "../../src/core/scheduler";

const BUDGET = 1_000;
const sjf: SchedulerConfig = { policy: "sjf-aging", agingMnPerHour: 10, blockingAgeMs: DAY_MS, ingestBudgetMn: BUDGET };
const fifo: SchedulerConfig = { ...sjf, policy: "fifo" };
const policies = fc.constantFrom(sjf, fifo);

// ---------- single-decision properties ----------

const NOW = Date.UTC(2026, 10, 13, 12);
const jobArb: fc.Arbitrary<PendingJob> = fc.record({
  id: fc.integer({ min: 0, max: 30 }).map((n) => `j${n}`),
  apiKey: fc.constantFrom("k0", "k1", "k2"),
  estimateMn: fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: BUDGET + 200 })),
  // A few fixed times as well as arbitrary ones, so that exact ties in cost and age actually occur.
  enqueuedAtMs: fc.oneof(fc.constantFrom(NOW, NOW - HOUR_MS, NOW - 2 * DAY_MS), fc.integer({ min: NOW - 3 * DAY_MS, max: NOW })),
});
const inputArb = fc.record({
  nowMs: fc.constant(NOW),
  ingestAvailableMn: fc.integer({ min: -100, max: BUDGET }),
  keyAvailableMn: fc.dictionary(fc.constantFrom("k0", "k1"), fc.integer({ min: 0, max: BUDGET })),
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

  it("puts every distinct job in exactly one of start, defer, reject", () => {
    fc.assert(
      fc.property(policies, inputArb, (cfg, input) => {
        const d = decide(cfg, input);
        const all = [...d.start, ...d.defer.map((x) => x.id), ...d.reject.map((x) => x.id)];
        expect(all.slice().sort()).toEqual([...firstById(input.pending).keys()].sort());
        // rejected exactly when the job could never fit in a whole day
        const oversize = [...firstById(input.pending).values()].filter((j) => j.estimateMn > cfg.ingestBudgetMn).map((j) => j.id);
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
// Jobs that start hold their estimate until they finish, and may finish after midnight, so the
// budget at a reset is not always whole. That carried-over hold is what can starve a large job.

interface Arrival {
  id?: string;
  estimateMn: number;
  durationMs: number;
}
interface Call {
  /** Offset into the day. The first call of every day is at the reset itself (offset 0). */
  offsetMs: number;
  arrivals: Arrival[];
}
type Script = Call[][]; // per day, calls in time order

/** Runs the scheduler over a scripted timeline and returns the day index on which each job started. */
function simulate(cfg: SchedulerConfig, script: Script): Map<string, number> {
  const base = Date.UTC(2026, 0, 1);
  const startedOn = new Map<string, number>();
  const duration = new Map<string, number>();
  let pending: PendingJob[] = [];
  let inFlight: { estimateMn: number; doneAtMs: number }[] = [];
  let spentToday = 0;
  let n = 0;

  script.forEach((calls, day) => {
    spentToday = 0; // the allocation resets
    const dayStart = base + day * DAY_MS;
    for (const call of calls) {
      const nowMs = dayStart + call.offsetMs;
      for (const a of call.arrivals) {
        const id = a.id ?? `adv${n++}`;
        duration.set(id, a.durationMs);
        pending.push({ id, apiKey: "k", estimateMn: a.estimateMn, enqueuedAtMs: nowMs });
      }
      const finished = inFlight.filter((f) => f.doneAtMs <= nowMs);
      inFlight = inFlight.filter((f) => f.doneAtMs > nowMs);
      // Spend lands on the day the job finishes; anything finished before today's reset is gone.
      for (const f of finished) if (f.doneAtMs >= dayStart) spentToday += f.estimateMn;
      const held = inFlight.reduce((sum, f) => sum + f.estimateMn, 0);

      const d = decide(cfg, { nowMs, ingestAvailableMn: cfg.ingestBudgetMn - spentToday - held, keyAvailableMn: {}, pending });
      for (const id of d.start) {
        const job = pending.find((j) => j.id === id)!;
        startedOn.set(id, day);
        inFlight.push({ estimateMn: job.estimateMn, doneAtMs: nowMs + duration.get(id)! });
      }
      pending = pending.filter((j) => !d.start.includes(j.id));
    }
  });
  return startedOn;
}

const estimateArb = fc.oneof(fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: BUDGET }), fc.constant(BUDGET));
const durationArb = fc.integer({ min: 1, max: DAY_MS - 1 });
const arrivalArb: fc.Arbitrary<Arrival> = fc.record({ estimateMn: estimateArb, durationMs: durationArb });

/** k older jobs and the target arrive on day 0; an adversary adds fresh jobs before every later decision. */
const starvationScript = fc
  .integer({ min: 0, max: 3 })
  .chain((k) =>
    fc.record({
      k: fc.constant(k),
      older: fc.array(arrivalArb, { minLength: k, maxLength: k }),
      target: arrivalArb,
      days: fc.array(
        fc.array(fc.record({ offsetMs: fc.integer({ min: 1, max: DAY_MS - 1 }), arrivals: fc.array(arrivalArb, { maxLength: 6 }) }), { maxLength: 5 }),
        { minLength: 2 * k + 6, maxLength: 2 * k + 6 },
      ),
      resetArrivals: fc.array(fc.array(arrivalArb, { maxLength: 3 }), { minLength: 2 * k + 6, maxLength: 2 * k + 6 }),
    }),
  )
  .map(({ k, older, target, days, resetArrivals }) => {
    const script: Script = days.map((calls, day) => [
      {
        offsetMs: 0,
        arrivals:
          day === 0
            ? [...older.map((o, i) => ({ ...o, id: `older${i}` })), { ...target, id: "target" }]
            : resetArrivals[day]!,
      },
      ...calls.slice().sort((a, b) => a.offsetMs - b.offsetMs),
    ]);
    return { k, script };
  });

describe("scheduler: starvation", () => {
  it("every job that fits a day's budget starts within a bounded number of days, under both policies", () => {
    // Older jobs can each hold budget across one midnight before the target's turn: 2 days per older job, plus slack.
    fc.assert(
      fc.property(policies, starvationScript, (cfg, { k, script }) => {
        const startedOn = simulate(cfg, script);
        expect(startedOn.get("target"), `target never started in ${script.length} days`).toBeDefined();
        expect(startedOn.get("target")!).toBeLessThanOrEqual(2 * k + 5);
      }),
      { numRuns: 400 },
    );
  });

  // One small job started late each evening keeps a hold across every midnight, so a job that needs
  // the whole day's budget never sees it whole.
  const eveningTrickle = (days: number): Script =>
    Array.from({ length: days }, (_, day) => [
      { offsetMs: 0, arrivals: day === 0 ? [{ id: "first", estimateMn: 1, durationMs: 23.5 * HOUR_MS }] : [] },
      { offsetMs: 12 * HOUR_MS, arrivals: day === 0 ? [{ id: "target", estimateMn: BUDGET, durationMs: HOUR_MS }] : [] },
      { offsetMs: 23 * HOUR_MS, arrivals: [{ estimateMn: 1, durationMs: 2 * HOUR_MS }] },
    ]);

  it("the blocking rule is what prevents starvation: with it the target starts on day 2", () => {
    expect(simulate(sjf, eveningTrickle(30)).get("target")).toBe(2);
  });

  it("fifo is not starved by the same trickle: its head of line blocks, and the target starts on day 1", () => {
    expect(simulate(fifo, eveningTrickle(30)).get("target")).toBe(1);
  });

  it("without the blocking rule, aging alone leaves the same target waiting after 30 days", () => {
    const agingOnly: SchedulerConfig = { ...sjf, blockingAgeMs: Number.POSITIVE_INFINITY };
    expect(simulate(agingOnly, eveningTrickle(30)).has("target")).toBe(false);
  });
});
