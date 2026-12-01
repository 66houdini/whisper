# M3 design: real adapters and integration tests

Date: 2026-12-01. Status: awaiting owner approval.

## Intent

M1 and M2 proved the budget logic and the ingestion semantics against in-memory stand-ins. M3 puts
the real Cloudflare services behind the same ports and checks, against the real services, that each
adapter honours the contract the core relies on. The integration tests spend real Neurons, within a
budget, and every run's spend is recorded.

Recon for M3 found a Free-plan limit the current core would break: a Worker invocation may make at
most 50 D1 queries (and 50 subrequests). M3 therefore also makes every handler's call count bounded
and has the simulator enforce it.

## Goals

1. **Adapters** in `src/adapters/`, the only place Cloudflare types appear outside `spike/`:
   - `WorkersAiModelClient` (`ModelClient`): turbo transcription from audio stored in R2, Llama
     completion, bge-base embeddings, provider errors mapped to `ModelError`.
   - `R2ObjectStore` (`ObjectStore`): text outputs, plus read access to uploaded audio chunks.
   - `VectorizeStore` (`VectorStore`): upsert and read-by-id within the binding's batch limits.
   - `D1JobStore` (`JobStore`): jobs and attempt counters in D1, with compare-and-set updates.
2. **Bounded calls per invocation:**
   - Each queue delivery, cron run and Workflow step stays within the 50-call limit, whatever the
     size of the backlog.
   - Batch operations are added to the ports where a handler would otherwise call once per job.
   - The simulator counts calls per invocation, and a new invariant fails any run that exceeds 50.
3. **Integration tests** (`pnpm test:integration`):
   - A test-only Worker runs under `wrangler dev`, with remote bindings to real AI, Vectorize, R2
     and D1.
   - Vitest drives it over HTTP.
   - There is one end-to-end ingest of a short public-domain clip through the real adapters.
   - Spend is capped at 300 Neurons per run, and every run's Neurons are logged.

## Non-goals

- The real Workflow, queue consumer, cron handlers and HTTP API (M4).
- The ledger Durable Object (M5). The integration run uses the in-memory `LocalLedger` inside the
  test Worker.
- The query path (M6) and retrieval evaluation (M7).
- Deploying anything. Everything runs under `wrangler dev`.
- The upload CLI. The test uploads its clip directly.

## Anti-goals

- Integration tests that run in CI or without an explicit command, since they spend real Neurons.
- Logic in adapters that belongs in core. Adapters translate shapes and errors and nothing else.
- Cloudflare types or bindings imported by `src/core/` (the purity test still guards this).
- Guessing an undocumented behaviour silently. Each one is either measured by an integration test
  or written down as unverified.

## Constraints

**Free plan (checked 2026-12-01; values added to `config/limits.ts` with sources):**
- D1: 5M rows read and 100k rows written per day, 500 MB per database, 10 databases, **50 queries
  per Worker invocation** (a `batch()` counts as one), 100 bound parameters per query, 100 KB per
  statement.
- Workers: 50 subrequests per invocation.
- Vectorize: upsert 1,000 vectors per binding call; writes are asynchronous ("typically a few
  seconds" to become queryable); `upsert` returns `{ mutationId }`; `describe()` returns
  `vectorCount` and `processedUpToMutation`. The maximum ids per `getByIds` call is not documented.
- Workflows: `create({ id })` throws `instance.already_exists` for an id in use, while
  `createBatch` reports it per instance without throwing. Steps retry 5 times from 10 s with
  exponential backoff by default. `NonRetryableError` comes from `cloudflare:workflows`.
- Local development: Workers AI and Vectorize always run remotely (billed); D1 and R2 run remotely
  with `"remote": true`; Workflows and Durable Objects run only locally.

**Owner decisions:**
- Job store in D1.
- Integration runs may spend at most 300 Neurons each.
- The test Worker runs under `wrangler dev`.
- R2 is available on the account.

**Earlier decisions still in force:**
- Turbo transcription from client pre-split audio (120 s chunks with 2 s overlap in production).
- Ledger semantics from M1, ingest semantics from M2, and the StepRunner contract in `ports.ts`.

## Approaches (how the integration tests reach real services)

1. **Test Worker under `wrangler dev` (picked by the owner).** Adapters run in the real Workers
   runtime (workerd) against real services, so encoding and binding behaviour are tested where they
   will run. CPU time is not: `wrangler dev` does not enforce the Free plan's 10 ms limit, so whether
   base64-encoding a 120 s chunk or parsing a step's stored embeddings fits must be measured on a
   deployed build in M4. (Corrected after the M3 review.)
2. Bindings proxied into Node through Wrangler's platform proxy. Simpler, but the adapters would
   run in Node, which differs from the Workers runtime in exactly what M0 showed matters.
3. Cloudflare's Vitest pool for Workers. Heavier, and support for billed remote bindings was not
   confirmed.

## Design decisions (mine, for the owner to correct)

### Adapters

- **`WorkersAiModelClient(ai, audio: R2Bucket, models)`.**
  - `transcribe`:
    - Read the chunk object at `audioKey` from R2.
    - Base64-encode it and call `AI.run(turbo, { audio })`.
    - Map `segments[].words[]` to `Word[]`, relative to the chunk start, trimming the leading space
      seen in M0.
    - Use `usage.neurons` when present; otherwise price the chunk duration.
  - `complete`:
    - Send `messages` (system and user) with `max_tokens`.
    - Read text from `choices[0].message.content`, or from `response`, which M0 saw arrive as an
      already-parsed object (re-serialised to JSON).
    - Take tokens and Neurons from `usage`.
  - `embed`:
    - Call bge-base with `{ text: string[] }`.
    - Return `data` as the vectors.
    - Report input tokens from `usage` if present, otherwise the conservative byte bound core
      already uses.
- **Error mapping, conservative where unknown:**
  - Input validation errors (M0 saw `5006`) become `invalid_input`, not billed.
  - The daily-allocation error becomes `budget_exhausted`, not billed. Its code cannot be triggered
    for free, so it is matched by code if documented, else by message, and recorded as unverified.
  - Anything else becomes `transient`, billing unknown.
- **`R2ObjectStore`:** `put` and `get` of text by key, with `get` returning null when missing.
  Audio chunks live under `audio/<contentHash>/<index>`, the key core already uses.
- **`VectorizeStore`:**
  - `upsert` splits into calls of at most 1,000.
  - `getByIds` splits into calls of a size the integration test measures (a documented limit if
    found, else the largest size verified to work, defaulting to 20).
  - Metadata is `{ jobId, chunkIndex, startSec, endSec, text }`, with text capped so a vector's
    metadata stays under 10 KiB.
- **`D1JobStore`:**
  - Tables: `jobs` (scalar columns, plus `manifest` and `failure` as JSON) and `attempt_counters`
    (`job_id`, `step`, `n`).
  - `putIf` is `UPDATE … WHERE id = ? AND state = ? AND run_no = ?`, succeeding only when one row
    changed.
  - `insert` is `INSERT … ON CONFLICT DO NOTHING`.
  - `nextAttemptNo` is one atomic `INSERT … ON CONFLICT DO UPDATE SET n = n + 1 RETURNING n`.
  - `listByState` uses an index on `(state, enqueued_at_ms, id)`.
  - Migrations live in `migrations/`.

### Bounded calls per invocation (core and simulator)

- **The scheduling pass makes a constant number of calls,** independent of how many jobs wait:
  - One job list.
  - One ledger view: pool and key availability, plus which reservations are open.
  - One batched reserve.
  - One batched job write.
  - One batched Workflow start.
- **The sweep:**
  - Asks the ledger once for open reservations and releases only those whose job is finished,
    instead of reading every finished job.
  - Re-issues starts for running jobs in one batch.
- **New port methods:**
  - `Ledger.admissionView`, `Ledger.reserveMany`, `Ledger.openReservations`.
  - `JobStore.putIfMany`, which becomes one D1 `batch()`.
  - `startWorkflows` (plural) on admission's dependencies, which becomes `createBatch` and so
    reports existing instance ids without throwing.
- **Simulator accounting:**
  - Each queue delivery, cron run and step execution is an invocation.
  - The wrappers count calls to job store, object store, vector store, ledger, model and Workflow
    starts.
  - Invariant `calls-per-invocation`: no invocation makes more than 50.
  - A pass over more waiting jobs than fit in one invocation is split: the first page now, the rest
    in a follow-up message or the next cron. The page size is the builder's call, kept well under 50.

### Bounded calls inside one job (builder check; my calls)

- **Chunk cap:** `validateManifest` rejects manifests with more than 40 chunks. Under the owner's 50 % key quota a job is already capped at about 56 minutes (about 29 chunks), so this rejects nothing that could run, and it keeps `assemble` (one R2 read per chunk) well under 50 calls.
- **Verify fits in one step:** `upsertBatch` is set so a `verify` step's `getByIds` calls fit, at no more than 30 calls of the measured batch size.
- **The simulator counts real binding calls,** not port calls. A transcription counts 2 (an R2 read and an AI call); `upsert` and `getByIds` count one per underlying batch call; `putIfMany` counts 1.

### Integration tests

- **Files:** `test/integration/worker.ts` and `wrangler.integration.jsonc`. The bindings are AI,
  `VECTORS` (remote), `OBJECTS` (R2, remote) and `JOBS` (D1, remote), against resources named
  `whisper-rag-it`, which the run creates if missing.
- **Running:** `pnpm test:integration` starts `wrangler dev` with that config, waits for it, runs
  `test/integration/*.it.test.ts` under a separate Vitest config, then stops it. The test files are
  outside the default `pnpm test`.
- **Budget guard:**
  - The Worker tracks the estimated Neurons of every model call in the run.
  - It refuses a call that would take the run past 300 N.
  - The vitest setup resets the counter with a fresh run id.
- **Spend log:** each run appends one line to `docs/integration-spend.md`: date, tests run,
  Neurons estimated, and Neurons reported by `usage.neurons`. The owner later compares these with
  the dashboard (M7).
- **Tests and expected spend (roughly 150 N per run):**
  - `ObjectStore`: round trip, missing key returns null. (0 N)
  - `JobStore`:
    - insert-once;
    - `putIf` and `putIfMany` succeed or fail correctly;
    - `listByState` order;
    - 20 concurrent `nextAttemptNo` calls return 1..20 with no gaps or repeats. (0 N)
  - `VectorStore`:
    - upsert three vectors at deterministic ids;
    - poll until readable, recording the latency;
    - upsert the same ids again and check `vectorCount` does not grow;
    - find the largest working `getByIds` batch;
    - delete the test vectors. (0 N)
  - `ModelClient`:
    - transcribe one 60 s clip and check the words and timestamps (~47 N);
    - one short completion (~1 N);
    - embed five texts (negligible);
    - send invalid audio and expect `invalid_input` with nothing billed. (Whether Cloudflare bills
      a rejected call is checked against `usage`, and stays unverified if usage is absent.)
  - End-to-end:
    - Upload a 2-minute clip as two pre-split chunks with a 2 s overlap.
    - Run `runIngest` one step per HTTP request. The test Worker's step runner keeps checkpoints in R2 under `it/<runId>/` and ends each request after one step; the Vitest driver repeats until the run finishes. This checks the per-step call bound in the real runtime. The in-memory ledger lives in the Worker for the length of the `wrangler dev` session.
    - Expect a ready job, its vectors readable by id at deterministic ids, and ledger spend at or
      above reported spend (~100 N).
    - Each run salts the clip's content hash with a run id, so nothing from an earlier run can be reused and every run pays for what it does. Afterwards the run deletes its vectors, its D1 rows, and every R2 object under its job id and `it/<runId>/`.
- **Audio:** LibriVox, *The Art of War*, downloaded by `spike/scripts/make-clips.sh` if missing. The integration setup cuts its own two chunks from it with ffmpeg (0-62 s and 60-122 s, mono 16 kHz 32 kbps MP3), and leaves the M0 script unchanged.

## Follow-ups for M4/M5 (from the M3 review)

- **Vectorize reads may not be monotonic.** One integration run saw `verify` read every vector back
  and a later read return none; it did not recur. `getByIds` visibility also does not prove `query()`
  can see a vector. Keep the `mutationId` from `upsert` and verify against `describe()`'s
  processed-up-to marker, and add a fault to the simulator where reads go backwards.
- **Does the 50-subrequest limit reset per `step.do`?** The cost model assumes so. Measure it in M4.
- **CPU fit of step code** on the Free plan, measured with `wrangler tail` on a deployed build.

## Left to the builder

- Exact D1 column types and index names, within the scheme above.
- How the vitest setup waits for `wrangler dev` (port polling is fine).
- The pass page size, and how a split pass resumes.
- Whether `docs/integration-spend.md` is a table or a list.
