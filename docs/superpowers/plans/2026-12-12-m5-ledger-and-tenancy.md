# M5 Ledger, Concurrency and Tenancy Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the ledger Durable Object scale and prove it can't be jointly overspent, and close the M4 trust gaps: separate storage per key, server-measured audio length, audio pinned to its job, recovery from Workflows the platform ended, and safe Vectorize reads.

**Architecture:**
- The M1 ledger logic stays unchanged. A pure `diffLedger` lets the Durable Object save only the rows that changed.
- Admission, ingest and the HTTP API gain:
  - a per-key namespace;
  - measured durations with a checksum for every chunk;
  - an instance-status check in the sweep.
- Every behaviour lands in core with tests, and in the simulator, before it reaches an adapter.

**Tech Stack:** TypeScript strict, pnpm, vitest, fast-check, wrangler, Cloudflare Workers (Durable Objects with SQLite, Workflows, R2, D1, Vectorize, Queues). No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-12-m5-ledger-and-tenancy-design.md`

## Global Constraints

- **`src/core/` is pure.** No Cloudflare types, no `Math.random()`, no `Date.now()`. `test/core/purity.test.ts` enforces this.
- **Integer milli-Neurons** everywhere in the ledger.
- **Key names:** `^[a-z0-9_-]{1,32}$`.
- **Duration tolerance:** 0.25 s between declared and measured chunk length.
- **Chunk byte cap:** `MAX_CHUNK_BYTES` = 1,900,000 (kept from M4).
- **Calls per invocation:** at most 50 per step and per sweep invocation (the sim's `calls-per-invocation` invariant).
- **Neurons:** every M5 test and measurement spends 0. The optional re-ingest of the 4-minute clip (about 200 N) runs only after the owner says yes at the time.
- **Production ledger untouched by tests:** the production ledger object is `idFromName("global")`. The concurrency test uses `test-<runId>` only.
- **No production-readiness claims anywhere.**
- **Commits:** each task ends in a commit whose message names M5 and ends with the attribution line.

## Review Focus

1. **An MP3 with a large ID3v2 tag or trailing junk** (album art, an APE tag) should be measured from its audio frames alone, not refused. Test: `mp3: skips a 300 KB ID3v2 tag and trailing APE tag` (Task 4).
2. **A free-format or MPEG-2.5 frame** (8 kHz) should be measured correctly or refused with a clear message, never mis-measured silently. Test: `mp3: MPEG-2.5 at 8 kHz measures; free-format bitrate is refused` (Task 4).
3. **A ledger saved in the M4 single-row format** must load identically after the upgrade, including tombstones. Test: `ledger-store: migrates the M4 single row, then drops it` (Task 1).
4. **The same file ingested by two keys while both are running** must give two jobs, two vector sets and two reservations, with no shared R2 keys. Test: `admission: two keys, same hash, two independent jobs` (Task 3).
5. **A sweep page where every running job's instance has ended** must fail them all without passing 50 calls. Test: `sweep: 20 ended instances in one page stay under the call budget` (Task 6).

---

### Task 1: Ledger diff and row-per-record storage

**Files:**
- Create: `src/core/ledger-diff.ts`, `test/core/ledger-diff.property.test.ts`
- Modify: `src/adapters/ledger-store.ts` (persistence only), `src/worker.ts` (constructor passes storage), `test/adapters/ledger-store.test.ts`

**Interfaces:**
- Produces, in `src/core/ledger-diff.ts`:
  ```ts
  export interface LedgerDiff {
    meta: { day: string; committedMn: Record<Pool, number>; overrunMn: number } | null; // null = unchanged
    keyCommitted: { upsert: [string, number][]; delete: string[] };
    reservations: { upsert: Reservation[]; delete: string[] };
    attempts: { upsert: Attempt[]; delete: string[] };
  }
  export function diffLedger(before: LedgerState, after: LedgerState): LedgerDiff;
  export function applyDiff(state: LedgerState, d: LedgerDiff): LedgerState; // used by tests and by load-time checks
  ```
  `Reservation` and `Attempt` carry their own `id` field; if they don't today, the diff keys on the record key, and the row stores `(id, json)`.
- Produces, in `src/adapters/ledger-store.ts`:
  ```ts
  export interface StorageLike { sql: SqlLike; transactionSync<T>(fn: () => T): T }
  constructor(storage: StorageLike, cfg: LedgerConfig, clock: Clock) // was (sql, cfg, clock)
  ```
- Tables: `ledger_meta(id=1, day, committed_ingest, committed_query, overrun)`, `ledger_key_committed(api_key PK, mn)`, `ledger_reservations(id PK, json)`, `ledger_attempts(id PK, json)`.

- [ ] **Step 1: Write the failing property test.** `diffLedger then applyDiff restores the after-state`.
  - Use the operation generators from `test/core/ledger-math.property.test.ts`: move them to `test/core/ledger-arbs.ts` and import them in both files.
  - Run two random operation sequences from one start state, giving `before` and `after`.
  - Assert `applyDiff(before, diffLedger(before, after))` deep-equals `after`.
  - Assert `diffLedger(s, s)` is empty: `meta` null, all arrays empty.
- [ ] **Step 2:** `pnpm exec vitest run test/core/ledger-diff.property.test.ts`. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement `diffLedger` / `applyDiff`.** Compare records by `JSON.stringify` per id.
- [ ] **Step 4:** Run step 2's command again. Expected: PASS. Then run `pnpm exec vitest run test/core/purity.test.ts`. Expected: PASS.
- [ ] **Step 5: Write the failing store tests** in `test/adapters/ledger-store.test.ts`. The `StorageLike` fake wraps node:sqlite, with `transactionSync` running `BEGIN`/`COMMIT`, or `ROLLBACK` on a throw.
  - `writes only changed rows`: after a reserve, a `beginAttempt` writes 1 attempt row plus at most the meta row, and no reservation rows.
  - `a call's rows are saved together or not at all`: make the second statement inside the transaction throw. The tables are unchanged, and `reservationStatus` of the new id is `"none"` (in-memory state was dropped).
  - `ledger-store: migrates the M4 single row, then drops it`:
    - seed a `ledger_state` row from a `LocalLedger` with reservations, attempts and tombstones;
    - a new store's `snapshot()` equals the old state;
    - the `ledger_state` table no longer exists;
    - a second store on the same database gives the same snapshot.
  - Keep the existing eviction, summary, read-only and write-failure tests, adapted to the new constructor.
- [ ] **Step 6:** `pnpm exec vitest run test/adapters/ledger-store.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 7: Implement row persistence.**
  - The store keeps `saved: LedgerState`, the last state written.
  - After each changing call it writes `diffLedger(saved, now)` inside `transactionSync`, then sets `saved = now`.
  - On any throw it sets `inner` and `saved` to undefined.
  - Load builds the state from the four tables. If `ledger_state` exists, load migrates it inside one `transactionSync` and drops the table.
  - Update `LedgerDO` in `src/worker.ts` to pass `{ sql: ctx.storage.sql, transactionSync: (f) => ctx.storage.transactionSync(f) }`.
- [ ] **Step 8:** `pnpm typecheck && pnpm test`. Expected: all pass.
- [ ] **Step 9: Commit:** `feat(ledger): row-per-record Durable Object storage via a pure ledger diff (M5)`.

### Task 2: Concurrency driver and the local run

**Files:**
- Create:
  - `test/concurrency/driver.ts` (the driver and its checks; no Cloudflare types);
  - `test/concurrency/driver.test.ts`;
  - `test/concurrency/worker.ts` (test Worker: exposes one `LedgerDO` over HTTP);
  - `wrangler.concurrency.jsonc` (local Durable Object only, no remote bindings);
  - `test/concurrency/local.it.test.ts`;
  - `scripts/ledger-bench.ts`.
- Modify: `package.json` (scripts `test:concurrency`, `bench:ledger`), `vitest` config (exclude `*.it.test.ts` from `pnpm test`, as now).

**Interfaces:**
- Consumes: the `Ledger` port; `LedgerSummary`; `DEFAULT_LEDGER_CONFIG`; the Task 1 `LedgerStore`.
- Produces:
  ```ts
  export interface DriverOptions { seed: number; jobs: number; keys: number; inFlight: number; phase: "overrun" | "within-margin" }
  export interface DriverReport { requests: number; refusals: Record<string, number>; violations: string[]; committedMn: number; driverCommittedMn: number }
  export async function runDriver(ledger: Ledger, opts: DriverOptions): Promise<DriverReport>;
  ```
  The test Worker route `POST /ledger/:name/:method` with a JSON body calls `LedgerDO` method `:method` on `idFromName(name)`. `POST /ledger/:name/_reset` calls `ctx.storage.deleteAll()`.

- [ ] **Step 1: Write the failing driver tests** in `test/concurrency/driver.test.ts`, run against an in-process `LocalLedger`:
  - `a correct ledger shows no violations in either phase`:
    - seed 1;
    - 200 jobs, 4 keys, 32 in flight;
    - total demand ≥ 2× the ingest pool;
    - `violations` is `[]`;
    - `committedMn === driverCommittedMn`.
  - `the driver catches a ledger that skips the pool check`: wrap `reserve`/`reserveMany` to always accept. `violations` is non-empty and names `admission`.
  - `the driver catches a lost commit`: wrap `commitAttempt` to drop one in 50 silently. `violations` names `total`.
  - `within-margin keeps total overrun under 300 N and checks the cap`: the report shows overrun ≤ 300,000 mN, and no `cap` violation.
- [ ] **Step 2:** `pnpm exec vitest run test/concurrency/driver.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `runDriver`.**
  - A seeded mulberry32 schedules `inFlight` async workers.
  - Each job, in order:
    - reserves;
    - for 1–5 attempts: begins, then commits an actual of 0.5–1.5× the estimate (in `within-margin`, overrun is drawn so the running total stays ≤ 300 N);
    - one attempt in 20 is left open, and one call in 10 is replayed with identical arguments;
    - releases.
  - **Checks after every response,** using one `snapshot()` taken by the same worker right after (the ledger serialises calls, so the snapshot follows the response):
    - an accepted reserve or extend fitted: `amount ≤ available + amount` for both the pool and the key at that snapshot;
    - committed + open holds ≤ pool + `overrunMn`;
    - each key's used amount ≤ quota + that key's overrun;
    - no refused id appears in `reservations`;
    - in `within-margin`, committed ≤ the daily cap.
  - **At the end:** `committedMn === driverCommittedMn`.
  - Each violation string starts with its check name: `admission`, `accounting`, `key`, `refused-hold`, `cap` or `total`.
- [ ] **Step 4:** Run step 2's command again. Expected: PASS.
- [ ] **Step 5: Write `local.it.test.ts`.**
  - It starts `wrangler dev -c wrangler.concurrency.jsonc --local` on a free port (reuse the port-polling helper from `test/integration/setup.ts`).
  - It runs `runDriver` over an HTTP `Ledger` client against `/ledger/test-<runId>/…`.
  - Both phases.
  - It then asserts `violations` is `[]`, and that the state rebuilt from storage equals `snapshot()`. The test Worker route `GET /ledger/:name/_stored` builds a fresh `LedgerStore` over the same storage and returns its snapshot.
  - It ends with `_reset`.
- [ ] **Step 6:** `pnpm test:concurrency`. Expected: PASS, 0 violations. Record `requests` and wall time in the test output.
- [ ] **Step 7: Write `scripts/ledger-bench.ts`.**
  - It builds `LedgerStore` states with 100, 1,000 and 5,000 open records (half reservations, half attempts).
  - For each, it times 200 `beginAttempt` calls with `performance.now()`.
  - It prints the median ms per call and the size of the saved state.
  - Run with `pnpm bench:ledger`. The numbers go into `docs/m5-measurements.md` in Task 7.
- [ ] **Step 8: Commit:** `test(ledger): concurrency driver, local Durable Object run, copy-cost benchmark (M5)`.

### Task 3: Per-key namespaces

**Files:**
- Create: `migrations/0002_jobs_per_key.sql`
- Modify:
  - core: `src/core/ids.ts`, `src/core/ports.ts`, `src/core/admission.ts`, `src/core/ingest.ts` (vector ids, `apiKey` in metadata);
  - adapters and Worker: `src/adapters/d1-job-store.ts`, `src/adapters/http-api.ts`, `src/worker.ts` (key-name check);
  - simulator: `sim/memory.ts`, `sim/run.ts`;
  - tests: `test/core/ids.test.ts`, `test/core/job-store-contract.ts`, `test/core/ingest.test.ts`, `test/adapters/http-api.test.ts`;
  - integration: `test/integration/worker.ts`, `test/integration/client.ts`.

**Interfaces:**
- Produces:
  ```ts
  export const KEY_NAME = /^[a-z0-9_-]{1,32}$/;
  export function jobIdFor(apiKey: string, contentHash: string): string;      // "j_" + sha256Hex(`${apiKey}|${contentHash}`).slice(0, 32)
  export function vectorIdFor(jobId: string, chunkerVersion: string, chunkIndex: number): string; // sha256Hex(`${jobId}|${v}|${i}`).slice(0, 32)
  export function audioKeyFor(apiKey: string, contentHash: string, index: number): string;  // `audio/${apiKey}/${contentHash}/${index}`
  JobStore.byContentHash(apiKey: string, hash: string): Promise<Job | null>;
  VectorRecord.metadata gains apiKey: string;
  export function parseApiKeys(raw: string): { keys: Record<string, string>; rejected: string[] } // in http-api.ts
  ```
- `0002_jobs_per_key.sql` rebuilds `jobs` without `UNIQUE(content_hash)` and with `UNIQUE(api_key, content_hash)`, copying the rows. It also adds the `chunk_audio TEXT` column used by Task 5 (nullable, JSON).

- [ ] **Step 1: Write the failing tests.**
  - ids:
    - the new `jobIdFor` values;
    - `jobIdFor("a", H) !== jobIdFor("b", H)`;
    - `vectorIdFor` differs by job;
    - `audioKeyFor` shape;
    - `KEY_NAME` rejects `"Owner"`, `""` and a 33-character name.
  - Job-store contract: `byContentHash("k1", H)` and `byContentHash("k2", H)` return each key's own job, and insert of both succeeds.
  - `admission: two keys, same hash, two independent jobs`:
    - two `onIngestRequest`s for the same manifest under `k1` and `k2` give two job ids;
    - two passes reserve two reservations;
    - the jobs' vector ids don't overlap.
  - http-api:
    - a PUT stores at `audio/alice/<H>/0`;
    - a mallory PUT for alice's hash writes `audio/mallory/<H>/0` and never alice's key;
    - `parseApiKeys('{"owner":"t","Bad":"u"}')` gives `keys {owner}` and `rejected ["Bad"]`.
  - ingest: stored vector metadata includes `apiKey`.
- [ ] **Step 2:** `pnpm exec vitest run test/core test/adapters`. Expected: the new tests FAIL; some existing tests no longer compile, and their compile errors are the list of call sites to update.
- [ ] **Step 3: Implement.**
  - Thread `apiKey` through every caller found in step 2: admission, ingest, the HTTP API, the sim, and the integration worker.
  - The transcribe step's `audioKey` becomes `audioKeyFor(job.apiKey, job.contentHash, chunk.index)`.
  - `src/worker.ts` uses `parseApiKeys` and logs each rejected name once per request at most, with `console.warn`.
- [ ] **Step 4:** Check the migration locally: `pnpm exec wrangler d1 migrations apply whisper-rag-it --local` with an empty local database. Expected: 0001 and 0002 apply.
- [ ] **Step 5:** `pnpm typecheck && pnpm test && pnpm -s sim:fuzz --seeds 25`. Expected: all pass, no violations.
- [ ] **Step 6: Commit:** `feat(tenancy): per-key job ids, audio keys and vector ids (M5)`.

### Task 4: MP3 duration measurement (pure)

**Files:**
- Create: `src/core/mp3.ts`, `test/core/mp3.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type Mp3Result = { ok: true; seconds: number; frames: number; sampleRate: number } | { ok: false; error: string };
  export function measureMp3(bytes: Uint8Array): Mp3Result;
  ```
  - Supported: MPEG-1, MPEG-2 and MPEG-2.5 Layer III.
  - Skipped: an ID3v2 tag (its size field, plus a footer if flagged), and a Xing/Info/VBRI first frame (not counted).
  - Stops at the first byte that is not a frame sync once at least one frame was read, so a trailing ID3v1 or APE tag is ignored.
  - Refused:
    - free-format (bitrate index 0) and reserved values;
    - no frames;
    - fewer than 3 consecutive valid frames at the start;
    - a sample rate that changes between frames.
  - `seconds = frames × samplesPerFrame / sampleRate`, rounded to 0.001. samplesPerFrame is 1152 for MPEG-1 and 576 for MPEG-2 and 2.5.

- [ ] **Step 1: Write the failing tests** with a small in-test frame builder `frame(version, bitrateKbps, sampleRate, padding)` that writes a valid header plus zero payload:
  - `measures CBR MPEG-2 16 kHz 32 kbps`: 100 frames → 3.6 s.
  - `MPEG-1 44.1 kHz`: 38 frames → 0.993 s.
  - `skips a Xing frame`.
  - `mp3: skips a 300 KB ID3v2 tag and trailing APE tag`.
  - `mp3: MPEG-2.5 at 8 kHz measures; free-format bitrate is refused`.
  - `refuses random bytes, an empty buffer, and a WAV header`.
  - `ignores a truncated last frame`: the frame is not counted.
  - `a real clip matches ffprobe within 0.1 s`:
    - skipped unless `spike/audio/it-0.mp3` exists and `ffprobe` is on PATH;
    - re-encode a 120 s chunk exactly as the CLI does into `.superpowers/`, then compare.
- [ ] **Step 2:** `pnpm exec vitest run test/core/mp3.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `measureMp3`.** Use the standard Layer III bitrate and sample-rate tables. Frame length = `floor(coef × bitrate / sampleRate) + padding`, with coef 144 for MPEG-1 and 72 for MPEG-2 and 2.5.
- [ ] **Step 4:** Run step 2's command again, then `test/core/purity.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(core): MP3 frame-walk duration measurement (M5)`.

### Task 5: Measured durations, pinned audio, and the CLI

**Files:**
- Modify:
  - core: `src/core/job-state.ts` (Job gains `chunkAudio`), `src/core/admission.ts` (ingest request carries measured chunks), `src/core/ingest.ts` (costs from `measuredSec`), `src/core/ports.ts` (`ModelClient.transcribe` gains `audioSha256`);
  - adapters: `src/adapters/http-api.ts`, `src/adapters/workers-ai.ts`, `src/adapters/d1-job-store.ts`, `src/adapters/bindings.ts` (R2 list `include`, `customMetadata`, `checksums`);
  - CLI: `cli/whisper.ts`;
  - simulator: `sim/provider.ts`, `sim/run.ts` (planted bug `audio-swapped`);
  - tests: `test/sim/run.test.ts`, `test/adapters/http-api.test.ts`, `test/core/ingest.test.ts`, `test/cli/cli.test.ts`, `test/adapters/fakes.ts`.

**Interfaces:**
- Consumes: `measureMp3` (Task 4); `audioKeyFor` and `jobIdFor` (Task 3).
- Produces:
  ```ts
  export interface ChunkAudio { sha256: string; measuredSec: number }
  Job.chunkAudio: ChunkAudio[]                        // index-aligned with manifest.chunks
  onIngestRequest(req: { apiKey: string; manifest: ChunkManifest; chunkAudio: ChunkAudio[] }, deps)
  export const DURATION_TOLERANCE_SEC = 0.25;          // in src/core/chunking.ts
  export function checkMeasured(manifest: ChunkManifest, audio: ChunkAudio[]): { ok: true } | { ok: false; error: string; measured: number[] };
  ModelClient.transcribe(req: { jobId: string; audioKey: string; audioSha256: string; chunk: AudioChunk; measuredSec: number })
  ```
  - The job estimate (`estimateJobMn`) and each transcribe attempt estimate use `measuredSec`.
  - The adapter's no-usage fallback cost uses `measuredSec`.
  - `assembleWords` keeps using the manifest's declared values.

- [ ] **Step 1: Write the failing tests.**
  - core:
    - `checkMeasured` refuses a chunk 0.3 s off, and accepts 0.2 s;
    - `onIngestRequest` estimate equals the cost of the measured seconds, not the declared ones (declared 120, measured 119.8);
    - transcribe attempt estimate uses `measuredSec`.
  - http-api:
    - a PUT of a non-MP3 body → 400 `not an MP3 …`;
    - a PUT of a valid synthetic MP3 stores `customMetadata.durationSec`;
    - a PUT for a key and hash with an existing job in any state, including `failed` → 409;
    - ingest where a declared duration is 0.3 s off the stored metadata → 400 with `measured`.
  - workers-ai adapter: the stored object's `checksums.sha256` differs from `audioSha256` → throws `FatalError` and makes no AI call. The fake R2 records the sha256 given at put and returns it in `checksums`.
  - sim: in `test/sim/run.test.ts`, planted bug `audio-swapped` is caught by invariant `transcribe-within-measured`. With the bug, the mock provider bills 3× the measured seconds for one chunk per job, because its audio is swapped after admission and the pinned check is bypassed.
  - cli: each PUT's declared `durationSec` in the manifest equals ffprobe of the uploaded chunk within 0.01 s.
- [ ] **Step 2:** `pnpm exec vitest run test/core test/adapters test/sim test/cli`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - **PUT:**
    - reads `arrayBuffer()` (refuse if longer than the content length or `MAX_CHUNK_BYTES`);
    - runs `measureMp3`;
    - puts with `{ sha256, customMetadata: { durationSec: String(seconds) } }`.
  - **Ingest:**
    - lists with `include: ["customMetadata"]` to build `chunkAudio`; the sha256 comes from the object's checksum, falling back to a `head` per chunk if `list` doesn't return checksums (no more than 40 heads);
    - runs `checkMeasured`;
    - calls `onIngestRequest`.
  - **D1:** stores `chunk_audio` as JSON.
  - **Simulator:**
    - the workload gives every chunk `measuredSec = durationSec`;
    - the mock provider bills by `measuredSec` unless the planted bug is active;
    - the new invariant: each transcribe bill ≤ that attempt's estimate × 1.05.
  - **CLI:** ffprobes each encoded chunk and declares that duration. It also declares `startSec` as the sum of previous measured durations minus the overlaps, so `validateManifest`'s geometry still holds. If that is impossible, it keeps the planned `startSec` and only changes `durationSec` and `totalSec`. Note which one it did in the commit message.
- [ ] **Step 4:** `pnpm typecheck && pnpm test && pnpm -s sim:fuzz --seeds 25`. Expected: all pass, no violations, and the planted bug is caught at seed 1.
- [ ] **Step 5: Commit:** `feat(ingest): server-measured durations and audio pinned to its job (M5)`.

### Task 6: Workflows the platform ended

**Files:**
- Modify: `src/core/admission.ts`, `src/worker.ts`, `sim/workflows.ts` (fault), `sim/faults.ts`, `sim/run.ts` (invariant), `test/core/recovery.test.ts`, `test/core/admission-calls.test.ts`, `test/core/world.ts`, `test/sim/run.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type InstanceStatus = "queued" | "running" | "paused" | "errored" | "terminated" | "complete" | "waiting" | "waitingForPause" | "unknown";
  AdmissionDeps.instanceStatus(instanceIds: string[]): Promise<InstanceStatus[]>; // index-aligned
  onSweep(...) returns { restarted: string[]; released: string[]; ended: string[] }
  ```
  - Faults: `instanceKilled: number` (probability per step that the emulator ends the instance as `errored` without a checkpoint and never restarts it).
  - Invariant: `no-stranded-running`. No job is `running` more than `SWEEP_PERIOD_MS × pages + 1 h` after its instance ended.

- [ ] **Step 1: Write the failing tests.**
  - recovery:
    - a running job whose instance reports `errored` becomes `failed` with `{ step: "workflow", error: "instance errored" }` after one sweep;
    - the next sweep releases its hold;
    - `onRetry` then starts run 2.
    - The same for `terminated`, and for `complete` (error `instance complete without finalising`).
    - `unknown` re-issues the start.
    - `running`, `waiting` and `queued` change nothing.
  - admission-calls: `sweep: 20 ended instances in one page stay under the call budget`.
  - sim: with `instanceKilled: 0.01` the fuzz seeds pass `no-stranded-running`. With planted bug `sweep-ignores-status`, the sweep skips the status check, and the invariant fires.
- [ ] **Step 2:** `pnpm exec vitest run test/core/recovery.test.ts test/core/admission-calls.test.ts test/sim`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - The sweep makes one `instanceStatus` call for the running page, then one `putIfMany` that fails the ended jobs.
  - It calls `startWorkflows` only for `unknown`.
  - Worker adapter: for each id, `INGEST.get(id).status()`, mapping a thrown "not found" to `unknown`.
- [ ] **Step 4:** `pnpm typecheck && pnpm test && pnpm -s sim:fuzz --seeds 25`. Expected: PASS.
- [ ] **Step 5: Commit:** `feat(admission): fail jobs whose Workflow instance the platform ended (M5)`.

### Task 7: Vectorize reads that go backwards

**Files:**
- Modify:
  - `src/core/ports.ts` (`VectorStore`), `src/core/ingest.ts` (upsert keeps `mutationId`; verify rule);
  - `src/adapters/vectorize-store.ts`;
  - simulator: `sim/memory.ts`, `sim/faults.ts` (`readRegress`);
  - tests: `test/core/ingest.test.ts`, `test/integration/adapters.it.test.ts` (a 0-Neuron measurement);
  - `config/limits.ts`.

**Interfaces:**
- Produces:
  ```ts
  VectorStore.upsert(vectors: VectorRecord[]): Promise<{ mutationId: string | null }>;
  VectorStore.processedUpTo(): Promise<string | null>;   // describe().processedUpToMutation
  ```
  - The upsert step's checkpointed result is `{ mutationId }`.
  - The verify step passes only when `getByIds` returns every vector *and* `mutationReached(mine, seen)` is true.
  - `mutationReached` is decided by step 1's measurement:
    - **if mutation ids are ordered:** a comparison;
    - **if not:** true once `processedUpTo` has equalled `mine`, or has equalled any id first seen after `mine` was returned. The "seen" set is kept in the verify step's own retries as a checkpointed `wait:` step result.

- [ ] **Step 1: Measure (0 Neurons).**
  - In `adapters.it.test.ts`, add `vectorize mutation ids: ordered?`.
  - Upsert 5 single random vectors (768 values, no embedding call) one after another into `whisper-rag-it`, recording each `mutationId`.
  - Poll `describe()` until `processedUpToMutation` equals the last one.
  - Assert nothing, and print the ids and the sequence of `processedUpToMutation` values seen.
  - Delete the vectors.
  - Run `pnpm test:integration -t "mutation ids"`, then record the ids, whether they sort in write order, and the source in `config/limits.ts` as `vectorize.mutationIdOrdered`, dated.
- [ ] **Step 2: Write the failing tests.**
  - ingest: verify stays unsatisfied while `processedUpTo` has not reached the batch's mutation, even if `getByIds` returns everything.
  - sim: fault `readRegress: 0.05`. A vector read once reads as missing again for up to 10 minutes. Fuzz seeds still hold `ready-implies-readable` and `exactly-once-vectors`.
- [ ] **Step 3:** `pnpm exec vitest run test/core/ingest.test.ts test/sim`. Expected: FAIL.
- [ ] **Step 4: Implement.** The port, the step changes, `mutationReached` per step 1's finding, and the memory store's mutation counter and `readRegress` fault.
- [ ] **Step 5:** `pnpm typecheck && pnpm test && pnpm -s sim:fuzz --seeds 25`. Expected: PASS.
- [ ] **Step 6: Commit:** `feat(ingest): verify against Vectorize's processed mutation; read-regress fault (M5)`.

### Task 8: Deploy, deployed concurrency run, measurements

**Files:**
- Create: `docs/m5-measurements.md`, `scripts/concurrency-deployed.ts`
- Modify: `wrangler.jsonc` (var `CONCURRENCY_TEST`), `src/worker.ts` (route `/v1/debug/ledger/:method`, gated by the var and authenticated with `sameSecret`, always on object `test-<runId>`), `config/limits.ts`, `package.json` (`concurrency:deployed`).

- [ ] **Step 1: Before touching production, ask the owner to confirm deleting the M4 test job:** its D1 row, `audio/e8e31ae2…/0..2` in R2, and its vectors (ids from `vectorIdFor` with the old scheme, listed in the ask). Delete only on their yes.
- [ ] **Step 2: Create the `apiKey` metadata indexes.** Run `wrangler vectorize create-metadata-index whisper-rag --property-name=apiKey --type=string`, and the same for `whisper-rag-it`. Then `wrangler d1 migrations apply whisper-rag --remote`, and the same for `whisper-rag-it`. Expected: success; 0002 applied.
- [ ] **Step 3:** Set `CONCURRENCY_TEST` to `"1"`, then `wrangler deploy`. Start `wrangler tail whisper-rag --format json > .superpowers/m5/tail.json` in the background.
- [ ] **Step 4: Run `pnpm concurrency:deployed`.**
  - It runs `runDriver` over the debug route, seed 1, 300 jobs, 4 keys, 32 in flight, then the `within-margin` phase.
  - It calls `_reset` at the end.
  - Expected: 0 violations. Record the request count, refusals, and wall time.
- [ ] **Step 5: Measure from the tail:**
  - Durable Object CPU per call (max and median) against the state size at the time.
  - The upload CPU of one 120 s chunk PUT, with its MP3 walk. Use `pnpm cli ingest` only if the owner said yes to the optional re-ingest; otherwise a PUT to a hash with no job (0 N) is enough, followed by deleting that object.
- [ ] **Step 6:** Set `CONCURRENCY_TEST` to `"0"`, redeploy, and check that the debug route returns 404.
- [ ] **Step 7: Write `docs/m5-measurements.md`** with the deployed run, DO CPU, the benchmark from Task 2, the upload CPU, and the mutation-id finding. Add dated entries to `config/limits.ts`. Claim only what was measured.
- [ ] **Step 8: Commit:** `feat(deploy): M5 deployed, concurrency run and measurements, debug route disabled (M5)`.

### Task 9: Review and summary

- [ ] **Step 1: Whole-branch review.** Dispatch a fresh reviewer subagent on the strongest available model (Opus if Fable is out of credits), with the same no-network rules as the M4 review. Point it at the spec, this plan, and `git diff main...HEAD`.
- [ ] **Step 2:** Check each finding against the code, fix the confirmed ones test-first, and record the rest under "Known gaps" in `docs/m5-measurements.md`.
- [ ] **Step 3:** `pnpm typecheck && pnpm test && pnpm -s sim:fuzz --seeds 25 && pnpm test:concurrency`. Expected: all pass.
- [ ] **Step 4:** Commit the fixes, summarise M5 to the owner, and merge to main only on their approval.
