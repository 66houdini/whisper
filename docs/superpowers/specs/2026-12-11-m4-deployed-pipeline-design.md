# M4 design: the deployed pipeline, upload CLI and first real measurements

Date: 2026-12-11. Status: approved by the owner in conversation ("GO ON" to the proposal below).

## Intent

After M3 every piece exists and is tested, but nobody can use it. M4 makes it usable end to end on
the owner's Cloudflare account: upload an audio file with a CLI, watch the job, and get its chunks
into the vector index. It also takes the measurements only a deployed Free-plan build can give.

## Goals

1. **Upload CLI** (`pnpm cli ingest <file>`):
   - Hashes the original file and splits it with ffmpeg into 120 s chunks with a 2 s overlap
     (mono, 16 kHz, 32 kbps MP3).
   - Uploads the chunks, then starts the job.
   - `status`, `retry` and `budget` commands.
2. **HTTP API** on a deployed Worker, authenticated by bearer API keys:
   - `PUT /v1/audio/:contentHash/:index`: a chunk, integrity-checked by R2 against the
     `x-chunk-sha256` header.
   - `POST /v1/ingest`: takes the manifest, after checking every chunk is present.
   - `GET /v1/jobs/:id`, `POST /v1/jobs/:id/retry`, `GET /v1/budget`.
3. **The real pipeline:**
   - A queue consumer runs the scheduling pass (`onQueueMessage`).
   - A Workflow class runs `runIngest` through a StepRunner adapter that meets the contract in
     `ports.ts`.
   - Crons: `0 0 * * *` runs `onReset`; `*/15 * * * *` expires attempts and runs `onSweep`.
4. **A basic ledger Durable Object** (owner-approved, moved forward from M5):
   - The M1 ledger state in one SQLite row, so each call is atomic.
   - Exposed through a `DurableLedger` adapter.
   - M5 still adds per-row storage and the concurrency tests.
5. **Measurements on the deployed build:**
   - Whether the call limit applies per Workflow step or per instance, by a zero-Neuron probe.
   - CPU per step for a real ingest, from `wrangler tail`.
   - R2's behaviour on a SHA-256 mismatch.
   - The results go to `docs/m4-measurements.md` and `config/limits.ts`.

## Non-goals

- `/v1/ask` and the query pool (M6). The evaluation corpus (M7).
- Ledger concurrency testing and per-row ledger storage (M5).
- A web UI.

## Anti-goals

- Spending the owner's Neurons without being asked. The deployed smoke tests are explicit,
  opt-in commands with stated costs.
- Secrets in git. The API key lives in a Wrangler secret and in a git-ignored local file.
- Any production-readiness claim.

## Constraints and facts checked 2026-12-11

**Workflows:**
- `createBatch` takes up to 100 instances and reports an existing id as error 10405 instead of
  throwing.
- Instance ids may be up to 100 characters and must match `^[a-zA-Z0-9_][a-zA-Z0-9-_]*$`.
- `step.do` retries are counted as retries; the default is 5 from 10 s, exponential.
- `step.sleepUntil` takes a Date or a number, and throws if the time has already passed.
- Step names may be up to 256 characters.

**R2:**
- `put` needs a body of known length, so the request must carry `Content-Length`.
- `put` accepts a `sha256` option. What it does on a mismatch is undocumented, so M4 measures it.
- `list` returns up to 1,000 keys per call, each with its size.

**Queues:**
- A thrown handler redelivers the whole batch.
- Defaults are a batch of 10 and 3 retries. A dead-letter queue is auto-created.

**Durable Objects (SQLite, available on Free):**
- Rows up to 8 MB; SQL statements up to 100 KB.
- Whether an RPC call to a Durable Object counts as a subrequest is undocumented. The simulator
  counts it as one, which is conservative.

**Workers Free:**
- 50 subrequests per invocation for external fetches, and 1,000 for Cloudflare's own services.
- D1 allows 50 queries per invocation.
- The simulator's 50-call budget therefore stays as a conservative bound.

## Approach

There is one sensible way:
- The core is already tested against every port.
- M4 adds thin adapters, a Worker entry and a CLI, then deploys.

Alternatives considered:
- Keeping the ledger in memory on a deployed Worker is unsound, because each request may run in a
  different isolate.
- Uploading through presigned R2 URLs would need S3 credentials on the client. Uploading through
  the Worker is simpler and stays inside the 100 MB request limit.

## Design decisions (mine)

**Ledger Durable Object:**
- One global instance, `LEDGER.idFromName("global")`.
- `LocalLedger` gains an initial-state constructor argument and `exportState()`.
- The DO keeps one `LocalLedger` in memory, loads it from SQLite on first use, and writes the whole
  state back after every mutating call.
- A Durable Object handles one call at a time, so every operation is atomic.

**StepRunner adapter (the contract in `ports.ts`):**
- Every step uses `retries: { limit: 10, delay: "5 minutes", backoff: "constant" }` and
  `timeout: "10 minutes"`. That covers the 15-minute attempt timeout and the 69-240 s Vectorize
  visibility measured in M3.
- `FatalError` becomes `NonRetryableError`, and a step that finally fails becomes `StepFailedError`.
- `sleepUntil` is skipped when its time has already passed.

**Instance id:**
- `${jobId}-run${runNo}`, with params `{ jobId, runNo }`.

**Queue:**
- `max_batch_size: 1`, so one delivery is one pass and stays within the call budget.
- 3 retries, then the `whisper-rag-dlq` dead-letter queue. A dead-lettered job is still queued in
  D1, so the next reset pass picks it up.

**API keys:**
- The secret `API_KEYS` is JSON `{ "<name>": "<token>" }`. The name becomes the job's `apiKey` for
  quotas.
- Tokens are compared in constant time.

**Chunk planning:**
- `planChunks(totalSec)` moves into `src/core/chunking.ts`, so the CLI and the simulator share it.

**Production resources (owner-approved):**
- D1 `whisper-rag`, Vectorize `whisper-rag` (768 dimensions, cosine) and R2 `whisper-rag`.
- Queue `whisper-rag-ingest`, with dead-letter queue `whisper-rag-dlq`.
- Workflow `whisper-rag-ingest` and the Worker `whisper-rag` on workers.dev.

**Deployed checks (opt-in):**
- `pnpm probe:deployed` (0 N): a probe Workflow, enabled by the `PROBES` variable, makes 45 R2 reads
  in each of three steps.
- `pnpm smoke:deployed` (about 100 N): ingests a 2-minute clip through the CLI and asserts the job
  ends ready with its vectors readable.
- One measured ingest of a 4-minute clip (about 230 N), with `wrangler tail` capturing CPU per
  invocation.

## Left to the builder

- Router structure, error-body shape and HTTP status codes, within the routes above.
- The CLI's output format and `status --watch` interval.
- How the probe result is reported.
