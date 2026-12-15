import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fakeClock } from "../../src/core/clock";
import { LocalLedger } from "../../src/core/ledger";
import { applyDiff, diffLedger, diffLedgerByRef, type LedgerDiff } from "../../src/core/ledger-diff";
import { DEFAULT_LEDGER_CONFIG, type LedgerState, type Pool } from "../../src/core/ledger-math";

type Op =
  | { t: "reserve"; id: number; pool: Pool; key: number; amountMn: number }
  | { t: "extend"; id: number; ext: number; extraMn: number }
  | { t: "begin"; att: number; id: number; estimateMn: number }
  | { t: "commit"; att: number; actualMn: number }
  | { t: "release"; id: number }
  | { t: "expire" }
  | { t: "tick"; ms: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ t: fc.constant("reserve" as const), id: fc.nat(5), pool: fc.constantFrom<Pool>("ingest", "query"), key: fc.nat(2), amountMn: fc.integer({ min: 0, max: 900_000 }) }),
  fc.record({ t: fc.constant("extend" as const), id: fc.nat(5), ext: fc.nat(2), extraMn: fc.integer({ min: 0, max: 200_000 }) }),
  fc.record({ t: fc.constant("begin" as const), att: fc.nat(9), id: fc.nat(5), estimateMn: fc.integer({ min: 0, max: 100_000 }) }),
  fc.record({ t: fc.constant("commit" as const), att: fc.nat(9), actualMn: fc.integer({ min: 0, max: 150_000 }) }),
  fc.record({ t: fc.constant("release" as const), id: fc.nat(5) }),
  fc.constant({ t: "expire" as const }),
  // Up to a day and a bit: crosses rollovers and tombstone expiry.
  fc.record({ t: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 30 * 3_600_000 }) }),
);

async function run(l: LocalLedger, clock: ReturnType<typeof fakeClock>, ops: Op[]): Promise<void> {
  for (const o of ops) {
    if (o.t === "tick") clock.advance(o.ms);
    else if (o.t === "reserve") await l.reserve({ id: `r${o.id}`, pool: o.pool, apiKey: `k${o.key}`, amountMn: o.amountMn });
    else if (o.t === "extend") await l.extend({ id: `r${o.id}`, extensionId: `e${o.ext}`, extraMn: o.extraMn });
    else if (o.t === "begin") await l.beginAttempt({ attemptId: `a${o.att}`, reservationId: `r${o.id}`, model: "m", step: "s", attemptNo: 1, estimateMn: o.estimateMn });
    else if (o.t === "commit") await l.commitAttempt({ attemptId: `a${o.att}`, actualMn: o.actualMn });
    else if (o.t === "release") await l.release({ id: `r${o.id}` });
    else await l.expireAttempts();
  }
}

/** Two states from one history: `before` after the first ops, `after` after the rest. */
const pairArb = fc.tuple(fc.array(opArb, { maxLength: 60 }), fc.array(opArb, { maxLength: 60 }));

async function pair([first, second]: [Op[], Op[]]): Promise<[LedgerState, LedgerState]> {
  const clock = fakeClock(Date.UTC(2026, 11, 12, 8));
  const l = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
  await run(l, clock, first);
  await l.snapshot(); // brings the state to the clock's day
  const before = l.exportState();
  await run(l, clock, second);
  await l.snapshot();
  return [before, l.exportState()];
}

const isEmpty = (d: LedgerDiff) =>
  d.meta === null && [d.keyCommitted, d.reservations, d.attempts].every((t) => t.upsert.length === 0 && t.delete.length === 0);

describe("diffLedger", () => {
  it("diffLedger then applyDiff restores the after-state", async () => {
    await fc.assert(
      fc.asyncProperty(pairArb, async (ops) => {
        const [before, after] = await pair(ops);
        const frozen = structuredClone(before);
        expect(applyDiff(before, diffLedger(before, after))).toEqual(after);
        expect(before).toEqual(frozen); // neither function mutates its input
      }),
      { numRuns: 300 },
    );
  });

  it("the diff of a state with itself is empty", async () => {
    await fc.assert(
      fc.asyncProperty(pairArb, async (ops) => {
        const [, after] = await pair(ops);
        expect(isEmpty(diffLedger(after, structuredClone(after)))).toBe(true);
      }),
      { numRuns: 100 },
    );
  });

  it("a single attempt changes one attempt row and at most the meta row", async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 12, 8));
    const l = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
    await l.reserve({ id: "r", pool: "ingest", apiKey: "k", amountMn: 50_000 });
    const before = l.exportState();
    await l.beginAttempt({ attemptId: "a", reservationId: "r", model: "m", step: "s", attemptNo: 1, estimateMn: 1_000 });
    const d = diffLedger(before, l.exportState());
    expect(d.attempts.upsert.map((a) => a.id)).toEqual(["a"]);
    expect(d.reservations.upsert).toEqual([]);
    expect(d.keyCommitted.upsert).toEqual([]);
  });
});

// The Durable Object diffs by reference: ledger operations never change a record in place, so a record
// whose object is unchanged is unchanged. This costs pointer comparisons, not a clone and JSON of every record.
describe("diffLedgerByRef", () => {
  it("restores the after-state from the live states of one ledger, and leaves the before-state alone", async () => {
    await fc.assert(
      fc.asyncProperty(pairArb, async ([first, second]) => {
        const clock = fakeClock(Date.UTC(2026, 11, 12, 8));
        const l = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
        await run(l, clock, first);
        await l.snapshot();
        const before = l.current();
        const frozen = structuredClone(before);
        await run(l, clock, second);
        await l.snapshot();
        const after = l.current();
        const d = diffLedgerByRef(before, after);
        expect(applyDiff(before, d)).toEqual(after);
        expect(before).toEqual(frozen); // the ledger replaced records, never changed them in place
        // never more rows than the full diff finds, beyond records rewritten with equal contents
        const full = diffLedger(before, after);
        expect(d.reservations.delete.sort()).toEqual(full.reservations.delete.sort());
        expect(d.attempts.delete.sort()).toEqual(full.attempts.delete.sort());
      }),
      { numRuns: 300 },
    );
  });

  it("a single attempt yields one attempt row", async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 12, 8));
    const l = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
    for (let i = 0; i < 20; i++) await l.reserve({ id: `r${i}`, pool: "ingest", apiKey: "k", amountMn: 50_000 });
    const before = l.current();
    await l.beginAttempt({ attemptId: "a", reservationId: "r3", model: "m", step: "s", attemptNo: 1, estimateMn: 1_000 });
    const d = diffLedgerByRef(before, l.current());
    expect(d.attempts.upsert.map((a) => a.id)).toEqual(["a"]);
    expect(d.reservations.upsert).toEqual([]);
    expect(d.meta).toBeNull();
  });
});
