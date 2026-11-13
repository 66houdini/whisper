# M1 Pricing, Ledger Math, Scheduler Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pure, property-tested budget logic: Neuron pricing, reserve/commit/release ledger arithmetic, and the admission and ordering scheduler.

**Architecture:** Four modules under `src/core/` with no I/O and no ambient time or randomness. Every ledger operation is `(config, state, args) => { state, result }` and never mutates its input. All amounts are integer milli-Neurons (mN). The scheduler is a single pure `decide` function whose output the ledger later confirms.

**Tech Stack:** TypeScript strict, vitest, fast-check (new devDependency).

**Spec:** `docs/superpowers/specs/2026-11-13-m1-core-budget-design.md`

## Global Constraints

- Nothing under `src/core/` may contain `Date.now`, `Math.random`, `cloudflare` or `@cloudflare`.
- Amounts are integer mN. Any amount argument that is negative, non-integer, `NaN` or infinite throws `RangeError`.
- No operation mutates its input state; tests deep-freeze inputs.
- Defaults: cap 10,000,000 mN; safety margin 300,000 mN; query reserve 2,000,000 mN; key quota 3,850,000 mN; attempt timeout 900,000 ms; aging 100,000 mN per hour; blocking age 86,400,000 ms.
- Rates: whisper 41.14 and turbo 46.63 N per audio-minute; Llama fp8-fast 4,119 in / 34,868 out, bge-base 6,058, reranker 283 N per million tokens.
- Tests first. Each test is watched failing before its implementation is written.
- Run `pnpm typecheck && pnpm test` before every commit. No production-readiness claims.

## Review Focus

1. Invalid amounts (negative, fractional, `NaN`, `Infinity`) reaching any ledger operation or `toMilliNeurons`: throw `RangeError`, state untouched.
2. Operations naming an unknown reservation or attempt: return `{ ok: false, reason: "unknown_reservation" | "unknown_attempt" }` with the state unchanged; never throw.
3. Duplicate job ids in the scheduler's pending list: first occurrence wins, no job appears twice in a decision.
4. Time going backwards: `rollover` to an earlier or equal day and `expireAttempts` with an earlier `nowMs` are no-ops.
5. Degenerate scheduler input: empty pending list, zero-cost job, zero or negative available budget: a valid decision, nothing thrown.

Each is a named test in the task that owns the code (Tasks 2, 3, 3, 3, 4).

---

### Task 1: Clock helpers and the purity guard

**Files:**
- Create: `src/core/clock.ts`
- Test: `test/core/clock.test.ts`, `test/core/purity.test.ts`
- Modify: `package.json` (add `fast-check`)

**Interfaces:**
- Produces:
  ```ts
  export interface Clock { nowMs(): number }
  export interface FakeClock extends Clock { advance(ms: number): void; set(ms: number): void }
  export const HOUR_MS = 3_600_000;
  export const DAY_MS = 86_400_000;
  export function utcDay(ms: number): string;          // "YYYY-MM-DD"
  export function nextUtcResetMs(ms: number): number;  // first 00:00 UTC strictly after ms
  export function fakeClock(startMs: number): FakeClock;
  ```

- [ ] **Step 1:** `pnpm add -D fast-check`.
- [ ] **Step 2:** Write `test/core/clock.test.ts`:
  - `utcDay(Date.UTC(2026, 10, 13, 23, 59, 59, 999)) === "2026-11-13"` and `utcDay(Date.UTC(2026, 10, 14)) === "2026-11-14"`.
  - `nextUtcResetMs(Date.UTC(2026, 10, 13, 12)) === Date.UTC(2026, 10, 14)`; at exactly midnight it returns the following midnight.
  - Property (any integer ms in 2000..2100): `nextUtcResetMs(t) > t`, `nextUtcResetMs(t) - t <= DAY_MS`, `nextUtcResetMs(t) % DAY_MS === 0`, and `utcDay(nextUtcResetMs(t)) !== utcDay(t)`.
  - `fakeClock(5)`: `nowMs()` is 5; after `advance(10)` it is 15; after `set(3)` it is 3.
- [ ] **Step 3:** Write `test/core/purity.test.ts`: read every `.ts` file under `src/core/` and assert none matches `/Date\.now|Math\.random|cloudflare/`. Assert at least one file was scanned.
- [ ] **Step 4:** Run `pnpm test`. Expected: clock tests FAIL (module missing); purity test FAILS on "at least one file".
- [ ] **Step 5:** Implement `src/core/clock.ts` (arithmetic on `DAY_MS`; `utcDay` via `new Date(ms).toISOString().slice(0, 10)`).
- [ ] **Step 6:** Run `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 7:** Commit: `feat(core): clock helpers and purity guard (M1)`.

### Task 2: Pricing

**Files:**
- Create: `src/core/pricing.ts`
- Test: `test/core/pricing.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type MilliNeurons = number;
  export type Rate =
    | { kind: "audio"; neuronsPerAudioMinute: number }
    | { kind: "tokens"; inputPerM: number; outputPerM: number };
  export type Usage =
    | { kind: "audio"; seconds: number }
    | { kind: "tokens"; inputTokens: number; outputTokens: number };
  export type PricingTable = Readonly<Record<string, Rate>>;
  export const DEFAULT_PRICING: PricingTable;   // the five model IDs in config/limits.ts MODELS
  export function toMilliNeurons(neurons: number): MilliNeurons;   // Math.ceil(neurons * 1000 - 1e-6)
  export function costMn(table: PricingTable, model: string, usage: Usage): MilliNeurons;
  export interface EstimateAssumptions {
    wordsPerMinute: number; tokensPerWord: number;
    cleanPromptOverheadTokens: number; cleanOutputRatio: number; safetyFactor: number;
  }
  export const DEFAULT_ASSUMPTIONS: EstimateAssumptions; // 170, 1.4, 300, 1.1, 1.15
  export interface JobShape { chunkSeconds: readonly number[]; transcribeModel: string; llmModel: string; embedModel: string }
  export interface JobEstimate { transcribeMn: number; cleanMn: number; embedMn: number; totalMn: number }
  export function estimateJobMn(table: PricingTable, shape: JobShape, a?: EstimateAssumptions): JobEstimate;
  ```
  `costMn` throws `Error("unknown model: <id>")` for a model not in the table and `Error("usage kind mismatch")` when the usage kind differs from the rate kind. In `estimateJobMn`: transcript tokens = `sum(chunkSeconds) / 60 * wordsPerMinute * tokensPerWord`; clean input = transcript tokens + overhead, clean output = transcript tokens x `cleanOutputRatio`; embed input = transcript tokens; `totalMn = Math.ceil((transcribeMn + cleanMn + embedMn) * safetyFactor)`.

- [ ] **Step 1:** Write `test/core/pricing.test.ts`:
  - `DEFAULT_PRICING` rates equal the `neurons.*` values in `config/limits.ts`, and its keys equal `Object.values(MODELS)`.
  - Spike-anchored values: turbo 300 s is `233_150`; turbo 60 s is `46_630`; whisper 60 s is `41_140`; Llama `{ inputTokens: 56, outputTokens: 13 }` is `684`; bge-base 1,000 input tokens is `6_058`.
  - `costMn` throws on an unknown model and on a kind mismatch.
  - Review Focus 1: `toMilliNeurons` throws `RangeError` for `-1`, `NaN`, `Infinity`; `costMn` throws `RangeError` for negative seconds or tokens.
  - Property: `costMn` is a non-negative integer; monotone (more usage never costs less); and for audio `costMn(a) + costMn(b) - costMn(a + b)` is `0` or `1`.
  - `estimateJobMn` for five 120 s chunks on turbo: `transcribeMn === 466_300`; `totalMn >= transcribeMn + cleanMn + embedMn`; all four fields are integers. Property: adding a chunk never lowers `totalMn`.
- [ ] **Step 2:** Run `pnpm test test/core/pricing.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3:** Implement `src/core/pricing.ts`.
- [ ] **Step 4:** Run `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(core): neuron pricing and job cost estimate (M1)`.

### Task 3: Ledger math

**Files:**
- Create: `src/core/ledger-math.ts`
- Test: `test/core/ledger-math.test.ts`, `test/core/ledger-math.property.test.ts`

**Interfaces:**
- Consumes: `utcDay` from Task 1.
- Produces:
  ```ts
  export type Pool = "ingest" | "query";
  export interface LedgerConfig { capMn: number; safetyMarginMn: number; queryReserveMn: number; keyQuotaMn: number; attemptTimeoutMs: number }
  export const DEFAULT_LEDGER_CONFIG: LedgerConfig;
  export interface Reservation { id: string; pool: Pool; apiKey: string; grantedMn: number; heldMn: number; committedMn: number; releasedMn: number; status: "open" | "released" }
  export interface Attempt { id: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number; startedAtMs: number; status: "open" | "committed" | "presumed"; chargedMn: number }
  export interface LedgerState { day: string; committedMn: Record<Pool, number>; overrunMn: number; keyCommittedMn: Record<string, number>; reservations: Record<string, Reservation>; attempts: Record<string, Attempt> }
  export type Outcome<R> = { state: LedgerState; result: R };
  export type Refusal = "insufficient_pool" | "key_quota" | "exceeds_daily_budget" | "released" | "unknown_reservation" | "unknown_attempt" | "insufficient_hold" | "open_attempts";
  export type Ok<T = {}> = ({ ok: true; replay: boolean } & T) | { ok: false; reason: Refusal };

  export function emptyLedger(day: string): LedgerState;
  export function poolBudgetMn(cfg: LedgerConfig, pool: Pool): number;
  export function reservedMn(state: LedgerState, pool: Pool): number;        // sum of heldMn over open reservations
  export function availableMn(cfg: LedgerConfig, state: LedgerState, pool: Pool): number; // budget - reserved - committed; may go negative after overrun
  export function keyUsedMn(state: LedgerState, apiKey: string): number;     // keyCommitted + held of that key's open reservations
  export function committedTotalMn(state: LedgerState): number;
  export function isOverCap(cfg: LedgerConfig, state: LedgerState): boolean;

  export function reserve(cfg, state, a: { id: string; pool: Pool; apiKey: string; amountMn: number }): Outcome<Ok>;
  export function extend(cfg, state, a: { id: string; extraMn: number }): Outcome<Ok>;
  export function beginAttempt(cfg, state, a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number; nowMs: number }): Outcome<Ok>;
  export function commitAttempt(cfg, state, a: { attemptId: string; actualMn: number }): Outcome<Ok<{ overrunMn: number }>>;
  export function expireAttempts(cfg, state, nowMs: number): Outcome<{ presumed: string[] }>;
  export function release(cfg, state, a: { id: string }): Outcome<Ok<{ releasedMn: number }>>;
  export function rollover(cfg, state, day: string): LedgerState;
  ```
- Semantics the tests pin:
  - `reserve` admits iff `amountMn <= poolBudget` (else `exceeds_daily_budget`), `amountMn <= availableMn` (else `insufficient_pool`) and `keyUsedMn + amountMn <= keyQuotaMn` (else `key_quota`). Same id again: `{ ok: true, replay: true }`, state unchanged; same id after release: `released`.
  - `beginAttempt` requires `estimateMn <= heldMn - sum(estimateMn of that reservation's open attempts)`, else `insufficient_hold`. Same attemptId again is a replay.
  - A charge of `x` mN against a reservation: `heldMn -= min(x, heldMn)`, `committedMn += x` on the reservation, the pool and the key; the part beyond the hold is added to `state.overrunMn`.
  - `commitAttempt` on an open attempt charges `actualMn`; `result.overrunMn = max(0, actualMn - estimateMn)`. On a committed attempt it is a replay. On a presumed attempt it reconciles: if `actualMn > chargedMn` it charges the difference; if lower, it refunds the difference to the reservation's hold when the reservation is open, otherwise to nothing (the pool simply shows less committed).
  - `expireAttempts` turns every open attempt with `startedAtMs + attemptTimeoutMs <= nowMs` into `presumed`, charged at its estimate.
  - `release` refuses with `open_attempts` while any attempt of the reservation is open; otherwise moves `heldMn` to `releasedMn` and marks it released. Replay returns `releasedMn: 0`.
  - `rollover` to a later day zeroes `committedMn`, `overrunMn` and `keyCommittedMn`, drops released reservations and non-open attempts, and keeps open reservations with their holds.

- [ ] **Step 1:** Write `test/core/ledger-math.test.ts`, one test per semantic bullet above, using a small config (`capMn: 10_000, safetyMarginMn: 300, queryReserveMn: 2_000, keyQuotaMn: 5_000, attemptTimeoutMs: 1_000`), plus:
  - Lifecycle: reserve 1,000; attempt est 400 commits 350; attempt est 400 commits 400; release returns `releasedMn: 250`; `availableMn` ingest is `7_700 - 750`.
  - Lost attempt: attempt est 400 expires as presumed; retry attempt est 400 commits 400; reservation `committedMn === 800`.
  - Review Focus 1, 2 and 4 as named tests (`rejects invalid amounts`, `unknown ids are refused without throwing`, `time going backwards is a no-op`).
  - Every test passes a deep-frozen input state.
- [ ] **Step 2:** Run `pnpm test test/core/ledger-math.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3:** Implement `src/core/ledger-math.ts`.
- [ ] **Step 4:** Run `pnpm test test/core/ledger-math.test.ts`. Expected: PASS.
- [ ] **Step 5:** Write `test/core/ledger-math.property.test.ts`. A fast-check command generator produces sequences (length up to 200) of reserve / extend / beginAttempt / commitAttempt / expireAttempts / release / rollover over a small pool of ids (so replays and collisions are frequent), two pools and three API keys, with a monotonically advancing clock. After **every** command assert:
  - `conservation`: for each reservation, `grantedMn === heldMn + releasedMn + (committedMn - beyondHold)` where the test's shadow model tracks `beyondHold` per reservation; and `state.overrunMn` equals the shadow's total `beyondHold` for the current day.
  - `spend is never lost`: `committedTotalMn(state)` equals the shadow model's sum of charges made on the current day.
  - `cap`: `committedTotalMn + reservedMn(ingest) + reservedMn(query) <= capMn - safetyMarginMn + state.overrunMn`; and in a second run where the generator forces `actualMn <= estimateMn`, `state.overrunMn === 0` and `committedTotalMn <= capMn - safetyMarginMn`.
  - `admission`: whenever a `reserve` or `extend` returned `{ ok: true, replay: false }`, the amount was `<=` the pool's `availableMn` and the key's remaining quota in the state **before** the command.
  - `pool isolation`: a command on one pool leaves the other pool's `availableMn` unchanged.
  - `idempotency`: applying the same command twice yields a state deep-equal to applying it once.
  - `no mutation`: the input state (deep-frozen) is unchanged.
- [ ] **Step 6:** Run `pnpm test test/core/ledger-math.property.test.ts`. Expected: PASS. To prove the properties bite, temporarily change the charge rule to `heldMn -= x` without the `min`, confirm `conservation` FAILS with a shrunk counterexample, and revert.
- [ ] **Step 7:** Run `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 8:** Commit: `feat(core): ledger math with conservation properties (M1)`.

### Task 4: Scheduler

**Files:**
- Create: `src/core/scheduler.ts`
- Test: `test/core/scheduler.test.ts`, `test/core/scheduler.property.test.ts`

**Interfaces:**
- Consumes: `nextUtcResetMs`, `HOUR_MS`, `DAY_MS` from Task 1.
- Produces:
  ```ts
  export type PolicyName = "sjf-aging" | "fifo";
  export interface PendingJob { id: string; apiKey: string; estimateMn: number; enqueuedAtMs: number }
  export interface SchedulerConfig { policy: PolicyName; agingMnPerHour: number; blockingAgeMs: number; ingestBudgetMn: number }
  export const DEFAULT_SCHEDULER_CONFIG: SchedulerConfig; // sjf-aging, 100_000, DAY_MS, 7_700_000
  export interface SchedulerInput { nowMs: number; ingestAvailableMn: number; keyAvailableMn: Readonly<Record<string, number>>; pending: readonly PendingJob[] }
  export type DeferReason = "insufficient_budget" | "key_quota" | "blocked_by_older_job";
  export interface Decision {
    start: string[];
    defer: { id: string; reason: DeferReason; eligibleAfterMs: number }[];
    reject: { id: string; reason: "exceeds_daily_budget" }[];
  }
  export function isBlocking(cfg: SchedulerConfig, job: PendingJob, nowMs: number): boolean;
  export function effectiveCostMn(cfg: SchedulerConfig, job: PendingJob, nowMs: number): number;
  export function orderJobs(cfg: SchedulerConfig, pending: readonly PendingJob[], nowMs: number): PendingJob[];
  export function decide(cfg: SchedulerConfig, input: SchedulerInput): Decision;
  ```
- Algorithm (the tests alone do not determine it):
  ```
  effectiveCost = estimateMn - agingMnPerHour * max(0, nowMs - enqueuedAtMs) / HOUR_MS
  order, sjf-aging: blocking jobs first by (enqueuedAtMs, id); then the rest by (effectiveCost, enqueuedAtMs, id)
  order, fifo:      all by (enqueuedAtMs, id)
  decide: dedupe pending by id (first wins); remaining = ingestAvailableMn; blocked = false
    for job in order:
      if estimateMn > ingestBudgetMn            -> reject exceeds_daily_budget
      else if blocked                           -> defer blocked_by_older_job
      else if keyAvailable(job.apiKey) < estimateMn -> defer key_quota
      else if estimateMn <= remaining           -> start; remaining -= estimateMn; keyAvailable -= estimateMn
      else -> defer insufficient_budget; if policy is fifo or isBlocking(job) then blocked = true
  eligibleAfterMs = nextUtcResetMs(nowMs) for every deferral; an API key missing from keyAvailableMn is unlimited
  ```

- [ ] **Step 1:** Write `test/core/scheduler.test.ts`:
  - SJF: jobs of 500 / 100 / 300 mN enqueued together with 450 available start as `["100", "300"]`; the 500 job defers with `insufficient_budget`.
  - Aging: a 500 mN job two hours old (credit 200 with `agingMnPerHour: 100`) orders before a fresh 350 mN job.
  - Blocking: a 6,000 mN job older than `blockingAgeMs` with 5,000 available defers, and a fresh 10 mN job defers with `blocked_by_older_job`. The same input with the large job younger than `blockingAgeMs` starts the 10 mN job.
  - FIFO: head of line that does not fit blocks everything behind it.
  - Key quota: a job whose key has less available than its estimate defers with `key_quota` and does not block a later job from another key.
  - `exceeds_daily_budget` for `estimateMn > ingestBudgetMn`.
  - Every deferral's `eligibleAfterMs === nextUtcResetMs(nowMs)`.
  - Review Focus 3 and 5 as named tests (`duplicate ids`, `degenerate inputs`).
- [ ] **Step 2:** Run `pnpm test test/core/scheduler.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3:** Implement `src/core/scheduler.ts`.
- [ ] **Step 4:** Run `pnpm test test/core/scheduler.test.ts`. Expected: PASS.
- [ ] **Step 5:** Write `test/core/scheduler.property.test.ts`:
  - `fits`: for arbitrary input, the sum of `estimateMn` over `start` is `<= max(0, ingestAvailableMn)`, and per key `<=` that key's available.
  - `partition`: every distinct pending id appears in exactly one of `start`, `defer`, `reject`.
  - `deterministic`: shuffling `pending` does not change the decision.
  - `no starvation`: a multi-day model. Each simulated day begins at a UTC reset with `ingestAvailableMn = ingestBudgetMn`; started jobs consume their estimate and leave the queue; `decide` is called at the reset and at 1-6 further random times that day. A target job with `estimateMn <= ingestBudgetMn` is enqueued on day 0 behind `k` older jobs (each also `<= ingestBudgetMn`). An adversary enqueues 0-20 fresh jobs before every `decide` call, sized 1 mN up to the full budget. Assert the target starts no later than day `k + 3`. Run the same generator under `fifo` and assert the same bound.
  - `aging matters`: the same adversarial model with `blockingAgeMs: Infinity` and a target of the full budget produces at least one run in which the target is still pending after 30 days (use `fc.assert` on the negation with a fixed seed found during development, documenting the seed in the test). This shows the blocking rule is what prevents starvation.
- [ ] **Step 6:** Run `pnpm test test/core/scheduler.property.test.ts`. Expected: PASS. To prove `no starvation` bites, temporarily order blocking jobs with the rest by effective cost, confirm it FAILS, and revert.
- [ ] **Step 7:** Run `pnpm typecheck && pnpm test`. Expected: PASS.
- [ ] **Step 8:** Commit: `feat(core): admission scheduler with aging and blocking (M1)`.
