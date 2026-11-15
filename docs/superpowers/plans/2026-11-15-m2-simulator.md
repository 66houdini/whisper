# M2 Deterministic Fault-Injecting Simulator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The real ingest pipeline logic in `src/core/`, driven thousands of times by a seeded discrete-event simulator that injects queue, workflow, model and vector-store faults and checks that vectors are exactly-once and spend stays inside the day.

**Architecture:** New pure core modules (PRNG, IDs, job states, chunking, ports, an in-memory ledger port, the ingest steps and the queue/cron admission logic). `sim/` supplies in-memory adapters, a Workflow emulator, a queue emulator, a mock model provider with a truth meter, a fault injector, a workload generator, invariants and metrics, plus three CLIs.

**Tech Stack:** TypeScript strict, vitest, fast-check, tsx (new dev dependency, CLI only).

**Spec:** `docs/superpowers/specs/2026-11-15-m2-simulator-design.md` (and the M1 design for ledger semantics).

## Global Constraints

- `src/core/` keeps the M1 purity rules (purity test). `sim/` may use anything except wall-clock time and `Math.random`; it gets randomness only from the seeded PRNG.
- Amounts are integer mN; Neuron figures in reports are mN / 1000.
- Defaults reused from M1: cap 10,000 N, margin 300 N, query reserve 2,000 N, key quota 3,850 N, attempt timeout 15 min, tombstones 3 days; chunks 120 s with 2 s overlap; turbo transcriber.
- Free-plan figures used by invariants come from `config/limits.ts` (`queues.opsPerDay`, `workersAi.neuronsPerDay`, `workflows.stepsPerInstance`, `workflows.stepResultMaxBytes`, `vectorize.upsertBatchBinding`).
- Tests first for every core module. No production-readiness claims.

## Design details settled while planning (rulings, to confirm at review)

1. **Attempt ids are distinct per execution.** A step that re-runs after a crash or error makes a new model call and is billed again, so it must open a new ledger attempt. The attempt number comes from `JobStore.nextAttemptNo(jobId, step)`, an atomic counter outside the step, giving `${jobId}:${step}:${n}`. A replay of a checkpointed step never reaches the counter.
2. **When billing is unknown, the attempt stays open.** `ModelError.billed` is `"no"` (validation error, provider budget refusal: commit 0) or `"unknown"` (timeout, lost response: leave the attempt open; `expireAttempts` presumes it spent at its estimate).
3. **Per-attempt estimates are upper bounds.** Audio cost is exact from chunk duration. LLM and embedding estimates use input tokens ≤ `ceil(chars / 3)` and output ≤ `max_tokens`. So a presumed attempt never under-counts. The mock provider honours the same bounds; invariant 6 checks it.
4. **Every step checks for its stored output first.** Segments, words, metadata, chunks and embeddings are written to the ObjectStore under deterministic keys. A step that finds its output skips the model call. This lets a later Workflow instance, such as a manual retry, resume without paying again for work already stored.
5. **A mid-job budget shortfall sleeps, it does not re-queue.** If a step cannot open an attempt and `extend` is refused, the instance sleeps until the next reset and tries again. A sleeping step does not count toward the 1,024-step limit, and the job costs no queue operations while it waits.
6. **The cleanup step produces metadata only** (`{ title, summary }`, `max_tokens` 400). Retrieval chunks are built from the timestamped words, because cleaned text cannot be aligned back to times. The M1 estimate still assumes cleaned output of 1.1x the transcript, so it over-estimates cleanup; drift is reported, not hidden.
7. **"Provider never exceeds 10,000" is enforced by the mock itself**, since Workers AI refuses calls past the allocation. The meaningful invariant is therefore: under SJF-aging and FIFO, **the provider never refuses a call for budget**, and no job fails or sleeps because of the provider. The naive baseline is expected to hit refusals.

## File structure

```
src/core/prng.ts        mulberry32, forkable streams
src/core/ids.ts         pure SHA-256, job/vector/attempt ids
src/core/job-state.ts   Job record, states, legal transitions
src/core/chunking.ts    manifest validation, seam dedup, retrieval chunker
src/core/ports.ts       ModelClient, VectorStore, ObjectStore, JobStore, Ledger, StepRunner, Clock re-export
src/core/ledger.ts      LocalLedger: the Ledger port over ledger-math, auto rollover by clock
src/core/ingest.ts      runIngest(jobId, step, deps): the eight steps
src/core/admission.ts   onIngestRequest, onQueueMessage, onReset: dedup, scheduling, deferral
sim/memory.ts           in-memory JobStore, ObjectStore, VectorStore (eventual visibility)
sim/loop.ts             discrete-event loop and simulated clock
sim/provider.ts         mock ModelClient with truth meter and response faults
sim/workflows.ts        Workflow emulator: checkpoints, retries, sleep, crashes
sim/queue.ts            Queue emulator: ops counting, duplicates, reordering, delay
sim/faults.ts           fault plan from the PRNG, fire counters
sim/workload.ts         seeded uploads over days
sim/invariants.ts       end-state and per-event checks
sim/run.ts              one run: wire everything, return metrics + violations + trace
sim/cli.ts              pnpm sim / sim:fuzz / sim:compare
test/core/*.test.ts, test/sim/*.test.ts
```

## Review Focus

1. A manifest whose chunks overlap by more than the allowed 5 s, have gaps, or do not end at `totalSec`: rejected at ingest with a clear error, and no job is created.
2. Duplicate upload of the same content under a different API key: one job, and the second caller gets the existing job, not a second charge.
3. A step's stored output missing, or corrupt JSON in the ObjectStore: the step recomputes, never crashes the instance forever.
4. The LLM returning non-JSON, JSON with wrong types, or an empty string: defensive parse falls back to `{ title: null, summary: <first 300 chars> }`.
5. A job whose upsert is never visible (store delay longer than the verify retry budget): the job ends `failed` at `verify`, not `ready`, and the run still reports it.

Each is a named test in the owning task (Tasks 2, 4, 4, 4, 4).

---

### Task 1: PRNG and deterministic IDs

**Files:** create `src/core/prng.ts`, `src/core/ids.ts`; tests `test/core/prng.test.ts`, `test/core/ids.test.ts`.

**Interfaces (produced):**
```ts
export interface Rng {
  readonly seed: number;
  next(): number;                       // [0, 1)
  int(min: number, max: number): number; // inclusive
  chance(p: number): boolean;
  pick<T>(xs: readonly T[]): T;
  fork(label: string): Rng;             // independent stream; does not advance this one
}
export function mulberry32(seed: number): Rng;

export function sha256Hex(input: string): string;          // UTF-8 input
export const CHUNKER_VERSION = "v1";
export function jobIdFor(contentHash: string): string;      // "j_" + contentHash.slice(0, 32)
export function vectorIdFor(contentHash: string, chunkerVersion: string, chunkIndex: number): string; // sha256Hex(`${contentHash}|${chunkerVersion}|${chunkIndex}`).slice(0, 32)
export function attemptIdFor(jobId: string, step: string, attemptNo: number): string; // `${jobId}:${step}:${attemptNo}`
export function isContentHash(s: string): boolean;          // /^[0-9a-f]{64}$/
```

- [ ] **Step 1:** Tests: `mulberry32(1)` first three `next()` values pinned (record them from the reference algorithm in the test, computed by hand-checked constants `0x6D2B79F5`); same seed gives the same sequence; `fork("a")` twice gives equal streams and leaves the parent's next value unchanged; `fork("a")` and `fork("b")` differ; `int` stays in range (property); `chance(0)` never, `chance(1)` always. SHA-256 known vectors: `""` → `e3b0c442…b855`, `"abc"` → `ba7816bf…15ad`, the 56-byte NIST message, and a multi-byte UTF-8 string checked against `node:crypto` in the test (tests may use node APIs). `vectorIdFor` is ≤ 64 bytes and stable; different indices or versions differ; `jobIdFor` throws on a non-hash.
- [ ] **Step 2:** Run, expect FAIL (modules missing). **Step 3:** Implement. **Step 4:** `pnpm typecheck && pnpm test` PASS. **Step 5:** Commit `feat(core): seeded PRNG and deterministic ids (M2)`.

### Task 2: Job states and chunking

**Files:** create `src/core/job-state.ts`, `src/core/chunking.ts`; tests `test/core/job-state.test.ts`, `test/core/chunking.test.ts`, `test/core/chunking.property.test.ts`.

**Interfaces (produced):**
```ts
export type JobState = "queued" | "deferred" | "running" | "ready" | "failed" | "rejected";
export interface Job {
  id: string; contentHash: string; apiKey: string; manifest: ChunkManifest;
  state: JobState; runNo: number; estimateMn: number;
  enqueuedAtMs: number; updatedAtMs: number; eligibleAfterMs: number | null;
  failure: { step: string; error: string } | null;
}
export const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>>;
// queued -> running | deferred | rejected; deferred -> running | deferred | rejected;
// running -> ready | failed | deferred; failed -> queued (manual retry); ready, rejected: terminal
export function transition(job: Job, to: JobState, at: { nowMs: number; eligibleAfterMs?: number; failure?: { step: string; error: string } }): { ok: true; job: Job } | { ok: false; reason: "illegal_transition" };
// failed -> queued increments runNo. Same-state transition is legal only deferred -> deferred.

export interface AudioChunk { index: number; startSec: number; durationSec: number }
export interface ChunkManifest { contentHash: string; totalSec: number; chunks: AudioChunk[] }
export const MAX_OVERLAP_SEC = 5;
export const MAX_CHUNK_SEC = 600;
export function validateManifest(m: ChunkManifest): { ok: true } | { ok: false; error: string };
export interface Word { word: string; start: number; end: number }   // absolute seconds
export function assembleWords(manifest: ChunkManifest, perChunk: readonly (readonly Word[])[]): Word[];
export interface RetrievalChunk { index: number; text: string; startSec: number; endSec: number; tokenCount: number }
export interface ChunkerOptions { minTokens: number; maxTokens: number; tokensPerWord: number } // defaults 200, 400, 1.4
export const DEFAULT_CHUNKER: ChunkerOptions;
export function chunkTranscript(words: readonly Word[], o?: ChunkerOptions): RetrievalChunk[];
```
Rules the tests pin:
- `validateManifest`: indices 0..n-1 in order; `chunks[0].startSec === 0`; each next start equals previous end minus an overlap in `[0, MAX_OVERLAP_SEC]`; `0 < durationSec <= MAX_CHUNK_SEC`; last end equals `totalSec` within 0.01 s; `contentHash` is a hash; at least one chunk.
- `assembleWords`: for the seam between chunks i and i+1, `m = (end_i + start_{i+1}) / 2`. Keep chunk i's words whose midpoint is `< m` and chunk i+1's whose midpoint is `>= m`. Output is sorted by start.
- `chunkTranscript`: words in order, each in exactly one chunk; token count = `ceil(words * tokensPerWord)`; close a chunk at a sentence end (`/[.?!]["')\]]*$/`) once it reaches `minTokens`, or unconditionally at `maxTokens`; `startSec`/`endSec` are the first word's start and last word's end; the final chunk may be short.

- [ ] **Step 1:** Unit tests for each rule, Review Focus 1 (overlap 6 s, a gap, wrong total, empty) as `rejects malformed manifests`, and the transition table (every illegal pair refused). Property tests: for generated manifests and per-chunk words that duplicate the overlap region, `assembleWords` has no two words with the same text and overlapping time and drops no word outside overlaps; `chunkTranscript` round-trips the word list (concatenated chunk texts equal the joined words), chunk times are non-decreasing, and every chunk except the last has `tokenCount >= minTokens` or ended at `maxTokens`.
- [ ] **Steps 2-5:** FAIL, implement, PASS, commit `feat(core): job states, manifests, seam dedup and retrieval chunking (M2)`.

### Task 3: Ports and the in-memory ledger port

**Files:** create `src/core/ports.ts`, `src/core/ledger.ts`; test `test/core/ledger-port.test.ts`.

**Interfaces (produced):**
```ts
// ports.ts
export type ModelErrorKind = "budget_exhausted" | "invalid_input" | "transient";
export class ModelError extends Error { constructor(readonly kind: ModelErrorKind, readonly billed: "no" | "unknown", message: string) }
export interface ModelClient {
  transcribe(req: { jobId: string; audioKey: string; chunk: AudioChunk }): Promise<{ words: Word[]; neurons: number }>; // words relative to chunk start
  complete(req: { jobId: string; system: string; user: string; maxTokens: number }): Promise<{ text: string; inputTokens: number; outputTokens: number; neurons: number }>;
  embed(req: { jobId: string; texts: string[] }): Promise<{ vectors: number[][]; inputTokens: number }>;
}
export interface VectorRecord { id: string; values: number[]; metadata: { jobId: string; chunkIndex: number; startSec: number; endSec: number; text: string } }
export interface VectorStore { upsert(v: VectorRecord[]): Promise<void>; getByIds(ids: string[]): Promise<VectorRecord[]> }
export interface ObjectStore { put(key: string, value: string): Promise<void>; get(key: string): Promise<string | null> }
export interface JobStore {
  get(id: string): Promise<Job | null>;
  put(job: Job): Promise<void>;
  byContentHash(hash: string): Promise<Job | null>;
  listByState(states: readonly JobState[]): Promise<Job[]>;   // ordered by enqueuedAtMs, id
  nextAttemptNo(jobId: string, step: string): Promise<number>; // 1, 2, 3 ... atomic
}
export interface Ledger { /* async, same arguments and results as ledger-math minus cfg/state */
  reserve(a): Promise<Ok>; extend(a): Promise<Ok>; beginAttempt(a): Promise<Ok>; commitAttempt(a): Promise<Ok<{ overrunMn: number }>>;
  expireAttempts(): Promise<{ presumed: string[] }>; release(a): Promise<Ok<{ releasedMn: number }>>;
  ingestAvailableMn(): Promise<number>; keyAvailableMn(apiKey: string): Promise<number>;
  snapshot(): Promise<LedgerState>;
}
export class RetryableError extends Error {}            // the step should be retried after a delay
export interface StepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>; // checkpointed: replays return the stored result
  sleepUntil(name: string, atMs: number): Promise<void>;
}
// ledger.ts
export class LocalLedger implements Ledger { constructor(cfg: LedgerConfig, clock: Clock) }
```
`LocalLedger` rolls the state over to `utcDay(clock.nowMs())` before every call, and passes `clock.nowMs()` to `beginAttempt` and `expireAttempts`.

- [ ] **Step 1:** Tests: operations after the fake clock crosses midnight see a rolled-over day; `expireAttempts` uses the clock; replays are idempotent through the port; `snapshot` is a copy (mutating it changes nothing).
- [ ] **Steps 2-5:** FAIL, implement, PASS, commit `feat(core): ports and in-memory ledger port (M2)`.

### Task 4: Ingest steps and admission

**Files:** create `src/core/ingest.ts`, `src/core/admission.ts`, `sim/memory.ts`; tests `test/core/ingest.test.ts`, `test/core/admission.test.ts`.

**Interfaces (produced):**
```ts
// ingest.ts
export interface IngestConfig { embedBatch: number; upsertBatch: number; cleanMaxTokens: number; cleanInputCharCap: number; pricing: PricingTable; models: { transcribe: string; llm: string; embed: string } }
export const DEFAULT_INGEST_CONFIG: IngestConfig; // 100, 1000, 400, 60_000, DEFAULT_PRICING, MODELS (turbo)
export interface IngestDeps { models: ModelClient; vectors: VectorStore; objects: ObjectStore; jobs: JobStore; ledger: Ledger; clock: Clock; config: IngestConfig }
export type IngestOutcome = { kind: "ready"; vectorCount: number } | { kind: "deferred"; eligibleAfterMs: number } | { kind: "failed"; step: string; error: string };
export function reservationIdFor(job: Job): string; // `${job.id}:run${job.runNo}`
export function runIngest(jobId: string, step: StepRunner, deps: IngestDeps): Promise<IngestOutcome>;
export function parseCleanOutput(text: string): { title: string | null; summary: string };
export const OBJECT_KEYS: { segment(jobId: string, i: number): string; words(jobId: string): string; meta(jobId: string): string; chunks(jobId: string): string; embeddings(jobId: string, batch: number): string };

// admission.ts
export interface AdmissionDeps { jobs: JobStore; ledger: Ledger; clock: Clock; scheduler: SchedulerConfig; startWorkflow(instanceId: string, jobId: string): Promise<void>; enqueue(jobId: string): Promise<void> }
export function onIngestRequest(req: { apiKey: string; manifest: ChunkManifest }, deps: AdmissionDeps & { pricing: PricingTable; models: IngestConfig["models"] }): Promise<{ ok: true; jobId: string; existing: boolean } | { ok: false; error: string }>;
export function onQueueMessage(msg: { jobId: string }, deps: AdmissionDeps): Promise<"started" | "deferred" | "rejected" | "ignored">;
export function onReset(deps: AdmissionDeps): Promise<{ started: string[]; deferred: string[]; rejected: string[] }>;
export function instanceIdFor(job: Job): string; // `${job.id}-run${job.runNo}`
```
Step sequence in `runIngest`, each inside `step.do(name, ...)`:
1. `plan`: load job; reserve `job.estimateMn` under `reservationIdFor(job)`; on refusal, transition to `deferred` with `eligibleAfterMs = nextUtcResetMs(now)` and return `deferred`. Under the policies this is rare: admission already checked.
2. `transcribe:<i>` for each chunk: if `OBJECT_KEYS.segment` exists and parses, return. Else `attempt(...)` (below) with estimate `costMn(turbo, chunk.durationSec)`. Offset words by `chunk.startSec`, store, return the word count.
3. `assemble`: `assembleWords` from stored segments; store.
4. `clean`: an attempt with an estimate from `ceil(chars / 3)` input tokens and `cleanMaxTokens` output; `parseCleanOutput`; store meta.
5. `chunk`: `chunkTranscript`; store; return the count.
6. `embed:<b>` per batch of `embedBatch` chunks: an attempt with estimate `ceil(chars / 3)`; store vectors.
7. `upsert:<b>` per batch of `upsertBatch`: upsert records with `vectorIdFor(contentHash, CHUNKER_VERSION, i)`.
8. `verify:<b>`: `getByIds`; if any is missing, throw `RetryableError`.
9. `finalize`: transition to `ready`.
10. `release`: `ledger.release`; on `open_attempts`, call `ledger.expireAttempts()` and throw `RetryableError`.

`attempt(step, estimateMn, call)`: `n = jobs.nextAttemptNo`; `beginAttempt`. On `insufficient_hold`, `extend(extensionId = attemptId, extraMn = estimateMn)`. If that is refused, `step.sleepUntil("wait:<attemptId>", nextReset)` and retry `extend` once more. If still refused, the outcome is `deferred`. Call the model. On success, commit the reported neurons converted with `toMilliNeurons` (embeddings: `costMn` from `inputTokens`). On `ModelError` with `billed: "no"`, commit 0. Then `budget_exhausted` sleeps to the next reset and throws `RetryableError`; `invalid_input` fails the job; `transient` throws `RetryableError`. On `billed: "unknown"`, leave the attempt open and throw `RetryableError`.

Admission: `onIngestRequest` validates the manifest and dedups by `contentHash`, returning the existing job whatever its state. It creates the job (`queued`, `estimateMn` from `estimateJobMn`, `runNo` 1) and enqueues it. `onQueueMessage` ignores a job that is not `queued` (a duplicate delivery). Otherwise it calls `decide` over all `queued` jobs with the ledger's availability: starting → `running` + `startWorkflow`; deferral → `deferred`; rejection → `rejected`. `onReset` does the same over `queued` and `deferred` jobs. `startWorkflow` with an instance id that already exists is a no-op (the emulator and Workflows both behave this way).

- [ ] **Step 1:** Tests with `sim/memory.ts` stores, `LocalLedger`, a scripted `ModelClient` and a trivial in-test `StepRunner` (checkpoints in a Map, no faults):
  - Happy path: 3-chunk job → `ready`. The vector ids equal `vectorIdFor(...)` for each chunk index. The ledger shows one committed attempt per model call, and the reservation is released.
  - Re-running `runIngest` with a fresh StepRunner after `ready` makes no model calls (stored outputs) and leaves the store identical.
  - A lost response (`billed: "unknown"`) on chunk 1 leaves an open attempt. The retry uses attempt number 2. After the timeout `release` presumes the first, and the reservation's committed total is two chunks' cost.
  - A mid-job shortfall sleeps until the reset, then completes.
  - Review Focus 3: a corrupt stored segment is recomputed.
  - Review Focus 4: `parseCleanOutput` table of bad inputs.
  - Review Focus 5: a store that never shows the vectors fails the job at `verify:0` after the runner's retry limit.
  - Admission: duplicate content, including under another API key (Review Focus 2); a duplicate queue message is ignored; deferral sets `eligibleAfterMs` to the next reset; `onReset` starts jobs in scheduler order; a rejected oversize job.
- [ ] **Steps 2-5:** FAIL, implement, PASS, commit `feat(core): ingest steps and admission over ports (M2)`.

### Task 5: Simulation engine

**Files:** create `sim/loop.ts`, `sim/provider.ts`, `sim/workflows.ts`, `sim/queue.ts`, `sim/faults.ts`; test `test/sim/engine.test.ts`.

**Interfaces (produced):**
```ts
// loop.ts
export class SimLoop implements Clock {
  constructor(startMs: number);
  nowMs(): number;
  at(ms: number, label: string, fn: () => void | Promise<void>): void; // ties ordered by insertion sequence
  sleep(ms: number): Promise<void>;
  run(untilMs: number): Promise<void>;  // processes events in (time, seq) order; awaits each callback, then drains microtasks
  readonly trace: string[];             // "<ms> <label>" per event, for --trace
}
// faults.ts
export interface FaultRates { queueDuplicate: number; queueDelayMaxMs: number; crashBeforeCheckpoint: number; crashAfterCheckpoint: number; modelTransient: number; modelLostResponse: number; vectorVisibilityMaxMs: number; vectorNeverVisible: number }
export const DEFAULT_FAULTS: FaultRates; // 0.1, 30 min, 0.05, 0.05, 0.03, 0.03, 10 min, 0
export class Faults { constructor(rng: Rng, rates: FaultRates); roll(kind: keyof FaultRates): boolean; delayMs(kind: "queueDelayMaxMs" | "vectorVisibilityMaxMs"): number; readonly fired: Record<string, number> }
// provider.ts
export class MockProvider implements ModelClient {
  constructor(loop: SimLoop, rng: Rng, faults: Faults, opts: { capMn: number; pricing: PricingTable; models: IngestConfig["models"] });
  readonly meterMn: Map<string, number>;   // per UTC day: everything billed, including lost responses
  readonly refusals: number;               // calls refused because the day's cap would be exceeded
  readonly callsByJob: Map<string, number>;
  onCall?: (jobId: string) => void;        // invariant 5 hook
}
// workflows.ts
export class WorkflowEmulator {
  constructor(loop: SimLoop, faults: Faults, opts: { stepRetries: number; retryDelayMs: number; restartDelayMs: number; stepLimit: number });
  create(instanceId: string, body: (step: StepRunner) => Promise<void>): Promise<void>; // no-op if it exists
  readonly instances: Map<string, { status: "running" | "complete" | "errored"; steps: number; checkpoints: Map<string, string> }>;
}
// queue.ts
export class QueueEmulator {
  constructor(loop: SimLoop, faults: Faults, consumer: (msg: { jobId: string }) => Promise<unknown>);
  send(msg: { jobId: string }): Promise<void>;
  readonly opsByDay: Map<string, number>;  // write + read per delivery + delete per ack; 64 KB granularity is moot for id-only messages
}
```
Emulator semantics the tests pin:
- `do(name)` with an existing checkpoint returns the stored result (JSON round-trip) without running `fn`.
- A crash before the checkpoint aborts the run after `fn` returns (the result is lost); a crash after the checkpoint aborts it after storing. Either way the instance restarts from the beginning after `restartDelayMs`, replaying checkpoints.
- `RetryableError` retries the step after `retryDelayMs` up to `stepRetries`. Any other error, or exhausted retries, marks the instance `errored`; the body's caller marks the job `failed` with the step name.
- Each `do` call that runs `fn` counts toward `stepLimit` (1,024); exceeding it marks the instance `errored`.
- A step result larger than 1 MiB as JSON is an error, as on Workflows.
- `sleepUntil` checkpoints its own name and does not count toward the step limit.
- Provider latency: transcription 3-15 s and others 0.2-2 s, drawn from the PRNG. A lost response bills the meter and then throws `ModelError("transient", "unknown")` after the latency. A transient fault throws before billing with `billed: "no"`. A call that would push the day's meter past the cap is refused with `budget_exhausted`, `billed: "no"`. Actual tokens are random but within the upper bounds of Ruling 3.

- [ ] **Step 1:** Engine tests for every semantic above, plus determinism: two runs of a small scripted scenario with the same seed produce identical traces.
- [ ] **Steps 2-5:** FAIL, implement, PASS, commit `feat(sim): event loop, workflow and queue emulators, mock provider (M2)`.

### Task 6: Workload, invariants, runs, CLI, CI

**Files:** create `sim/workload.ts`, `sim/invariants.ts`, `sim/run.ts`, `sim/cli.ts`; tests `test/sim/run.test.ts`; modify `package.json` (scripts, `tsx`), `.github/workflows/ci.yml`, `tsconfig.json` (include `sim`).

**Interfaces (produced):**
```ts
export type Policy = "sjf-aging" | "fifo" | "naive";
export interface RunOptions { seed: number; policy: Policy; days: number; faults: FaultRates; trace: boolean }
export interface Metrics { jobsSubmitted: number; jobsReady: number; jobsReadyByDay: number[]; meanHoursToReady: number; maxHoursToReady: number; neuronsBilled: number; neuronsWastedOnUnfinished: number; providerRefusals: number; queueOpsMaxDay: number; ledgerOverMeterMn: number; faultsFired: Record<string, number> }
export interface Violation { invariant: string; detail: string; atMs: number }
export function runSim(o: RunOptions): Promise<{ metrics: Metrics; violations: Violation[]; trace: string[] }>;
```
- Workload: `days` from the CLI (default 7). 20-60 uploads per run. Lengths are long-tailed between 1 and 56 min: `ceil(56 * u^2)` minutes with `u` from the PRNG. Arrivals are bursty (Poisson-like, with 1-3 bursts per day of 3-10 uploads within 10 min). There are three keys with weights 0.6 / 0.3 / 0.1, and 10 % of uploads repeat an earlier `contentHash`. Content hashes are `sha256Hex("sim-" + seed + "-" + n)`. The mock transcript words are generated from the PRNG per chunk, with duplicated overlap words at seams.
- Wiring: cron at every 00:00 UTC calls `onReset`, and every 15 minutes calls `ledger.expireAttempts`. The naive policy uses a `PermissiveLedger` (admits everything, records nothing). Its jobs start on arrival, and a job that the provider refuses sleeps to the next reset (Ruling 5).
- Invariants (end of run unless noted), each with a name used in `Violation.invariant`:
  `exactly-once-vectors` (ready jobs have exactly their expected ids, with matching metadata); `no-orphan-vectors`; `no-lost-jobs`; `no-provider-refusals` (sjf/fifo only); `admitted-before-spend` (per call, sjf/fifo only); `ledger-not-below-meter` (per UTC day, ledger committed ≥ meter); `queue-ops-under-free-limit`; `step-limit`; `no-budget-failures` (sjf/fifo: no job `failed` for a budget reason).
  The run is also stopped with a violation if a job is still `running` 3 days after the last upload: the system must settle.
- CLI: `pnpm sim --seed N [--policy P] [--days D] [--trace]` prints metrics and violations and exits 1 on any violation. `pnpm sim:fuzz --seeds N [--from S]` runs sjf-aging and fifo per seed, stops at the first violation and prints `pnpm sim --seed <s> --policy <p> --trace` to reproduce. It exits 1 if any fault kind never fired across the run. `pnpm sim:compare --seeds N` runs all three policies on seeds 1..N and writes `docs/sim-results.md` (a table per metric: mean, p50, p95, max).

- [ ] **Step 1:** `test/sim/run.test.ts`:
  - Seed 1 with all faults off is violation-free and every non-duplicate job is ready.
  - Seeds 1-50 with default faults are violation-free under both policies.
  - Two runs of seed 7 give deep-equal metrics.
  - **Planted bugs the simulator must find within 200 seeds**, each injected through a test-only option on `runSim` (`plantBug`):
    - (a) `vectorIdFor` gets a per-attempt suffix → `exactly-once-vectors` or `no-orphan-vectors`;
    - (b) attempt ids reuse attempt number 1 → `ledger-not-below-meter`;
    - (c) `admission` skips `decide` and always starts → `no-provider-refusals`;
    - (d) `verify` is skipped → `exactly-once-vectors` under visibility delay.
- [ ] **Steps 2-4:** FAIL, implement, PASS.
- [ ] **Step 5:** Time `pnpm sim:fuzz --seeds 1000`. Set the CI fuzz count to the largest of 1000, 2000 or 5000 that finishes in under 3 minutes locally. Add a CI step `pnpm sim:fuzz --seeds <n>` and record the count and timing in the ledger.
- [ ] **Step 6:** Commit `feat(sim): workload, invariants, CLI and CI fuzzing (M2)`.

### Task 7: Scheduler comparison

**Files:** create `docs/sim-results.md` (generated).

- [ ] **Step 1:** `pnpm sim:compare --seeds 300`.
- [ ] **Step 2:** Add a short hand-written section to the top of `docs/sim-results.md`. It says what the workload is (synthetic, seeded), what each policy does, what the numbers show, and what they do not show (no real Cloudflare latency, synthetic arrivals). No production claims.
- [ ] **Step 3:** Commit `docs: M2 scheduler comparison from the simulator`.
