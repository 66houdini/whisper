# M1 design: pricing, ledger math, scheduler

Date: 2026-11-13. Status: awaiting owner approval.

## Intent

The project's claim is that the 10,000-Neuron day is handled as a scheduling
constraint and that the budget arithmetic never pretends retries are free. M1 is
where that claim becomes code: three pure modules whose invariants are stated as
properties and checked with fast-check. Everything later (simulator, Durable Object
ledger, workflow) is a wrapper around these.

## Goals

- `src/core/pricing.ts`: Neuron cost of a model call from its usage; conservative
  cost estimate for a whole ingestion job.
- `src/core/ledger-math.ts`: reserve / commit / release / attempt-expiry / day
  rollover as pure state transitions.
- `src/core/scheduler.ts`: admission and ordering as a pure function, with
  shortest-job-first plus aging as the default policy and FIFO for comparison.
- `src/core/clock.ts`: the `Clock` interface and UTC-day helpers.
- Unit tests and property tests for each. The four properties in the project spec
  are each a named test.

## Non-goals

- No Durable Object, no storage, no HTTP, no Workflow (M3-M5).
- No simulator and no PRNG module (M2).
- No chunking, IDs, job state machine or RAG modules; they arrive with the
  milestone that first exercises them.

## Anti-goals

- Any import of Cloudflare types, `Date.now()` or `Math.random()` under `src/core/`.
  A test scans the directory and fails on any of them.
- Floating-point budget arithmetic. Conservation properties must hold exactly.
- A scheduler that passes its tests only because the generator never produces the
  adversarial case (a stream of small jobs behind one large one).

## Constraints

- TypeScript strict, vitest, fast-check as the only new dependency.
- Rates and the daily cap come from `config/limits.ts`; `src/core/` receives them as
  plain values and does not import the config file's Cloudflare-specific notes.
- Decisions already made: turbo is the default transcriber; chunks are pre-split
  client-side, default 120 s with 2 s overlap.

## Approaches

**Budget unit**

1. **Integer milli-Neurons (picked).** Every amount in the ledger is an integer
   number of mN; a cost is rounded up once, where it enters the ledger. Conservation
   is exact, so the properties can use `===`. Rounding up over-counts by under 1 mN
   per call, which is the conservative direction.
2. Floating-point Neurons. Rejected: `reserve` then `release` would not return
   exactly to the starting value, so "never creates or loses budget" could only be
   tested with a tolerance, which hides real bugs.

**Where a lost attempt is charged**

1. **Attempt-level accounting inside a job reservation (picked).** A job reserves
   its whole estimate once. Each model call opens an attempt against that
   reservation with its own estimate; returning commits the actual; an attempt still
   open after a timeout is committed at its estimate as "presumed spent". A retry is
   a new attempt. If the reservation can no longer cover the next attempt, the job
   asks to extend; if the pool refuses, the job is deferred and resumes later.
2. One commit per job at the end. Rejected: a crash mid-job would lose the record of
   Neurons already spent, which is exactly what the spec says must not happen.
3. Reserve per call, nothing per job. Rejected: a job could start and then find the
   pool empty at 70 % done.

**Starvation**

1. **Aging plus a blocking rule (picked).** Jobs are ordered by estimated cost minus
   an age credit. Once a job has waited longer than a threshold it becomes
   *blocking*: if it does not fit now, nothing ordered after it may start. At the
   next reset the pool is full and it runs.
2. Aging alone. Rejected, for a narrower reason than first written here. With an
   unbounded age credit an old job does reach the front of the order, and if the
   budget is whole at the reset it starts. It starves only when the budget is never
   whole: small jobs backfilled around it keep holds running across each midnight.
   `test/core/scheduler.property.test.ts` builds exactly that case (one 1 mN job
   started each evening) and shows the target still waiting after 30 days with aging
   alone, and starting on day 2 with the blocking rule. (Corrected during
   implementation.)
3. Strict head-of-line always. Rejected: that is FIFO-like blocking and throws away
   the benefit of shortest-job-first.

## Decisions in this design (mine, for the owner to correct)

- **Pools.** `ingestBudget = cap - safetyMargin - queryReserve`; `queryBudget =
  queryReserve`. Defaults: cap 10,000 N, safety margin 3 % (300 N), query reserve
  20 % (2,000 N), leaving 7,700 N for ingestion. Pools are strict: `/ask` does not
  borrow unused ingestion budget and ingestion never touches the query reserve.
- **Safety margin's job.** It absorbs commits that exceed their estimate. An
  over-estimate commit is always recorded in full, because the spend is real; it is
  flagged as an overrun. "Committed never exceeds the cap" is therefore proved under
  the stated condition that total overrun stays within the safety margin, and the
  ledger reports `overCap` if it does not.
- **Idempotency.** `reserve` is idempotent on reservation id, `commit` on attempt id,
  `release` on reservation id. Replays change nothing.
- **Day rollover.** Committed totals reset. Reservations still open carry their
  unspent hold into the new day, because that spend will land on the new day's
  allocation.
- **Per-key quota.** One configurable daily amount per API key (default 50 % of the
  ingestion budget), checked at `reserve` alongside the pool.
- **Jobs larger than a whole day's ingestion budget** are rejected at admission with
  reason `exceeds_daily_budget`, not deferred forever. With the defaults that is
  roughly 2.5 hours of audio.
- **Job estimate.** Transcription from exact chunk durations (overlap included);
  cleanup and embedding from assumed words-per-minute and tokens-per-word, times a
  safety factor. Defaults: 170 wpm, 1.4 tokens per word, factor 1.15. All are
  parameters, to be reconciled against real runs in M7.
- **Aging defaults.** Age credit of 100 N per hour waited; blocking after 24 h.
- **Scheduler output is advisory.** It returns an ordered list of jobs to start and
  jobs to defer with `eligibleAfterMs` (next UTC reset) and a reason. The ledger's
  `reserve` remains the authority; a start the ledger refuses becomes a deferral.

## Left to the builder

- Internal representation of ledger state, as long as it is a plain serialisable
  object and every operation returns a new state without mutating its input.
- fast-check generator design, beyond the adversarial cases named in the plan.
