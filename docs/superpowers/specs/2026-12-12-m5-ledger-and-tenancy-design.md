# M5 design: a ledger that scales, a concurrency proof, and tenants that can't reach each other

Date: 2026-12-12. Status: draft for the owner's review.

## Intent

The original spec's M5 is: "Ledger Durable Object with atomic reserve/commit/release, UTC-day
reset, per-key quotas, and a concurrency test (parallel jobs cannot jointly overspend)."

M4 already delivered part of that early:
- a basic Durable Object holding the M1 ledger in one SQLite row, so each call is atomic;
- the UTC-day rollover and per-key quotas, both already part of the M1 ledger logic.

What M5 adds:

1. **Proof that parallel jobs cannot jointly overspend**, run against a real Durable Object.
2. **Storage that does not grow into a wall.** The single row holds about 2 KB per job, kept for
   3–4 days, against an 8 MB row limit. Every call also rewrites the whole state.
3. **The three gaps the M4 review left open.** The owner chose to close both trust gaps properly,
   because the per-key quotas only mean something if a key cannot get around them.
   - The server trusts the durations the client declares.
   - The first key to start a file owns it, for every key.
   - A Workflow ended by the platform leaves its job `running` and its budget held.
4. **The M3 review's open Vectorize item:** reads may go backwards.

## Goals

### 1. Row-per-record ledger storage (owner's pick, option 1)

The M1 ledger logic and its property tests stay unchanged. Only persistence changes.

**Tables** in the Durable Object's SQLite:
- `meta`: one row with `day`, the committed totals per pool, and `overrunMn`;
- `key_committed`: `(api_key, mn)`;
- `reservations`: `(id, json)`;
- `attempts`: `(id, json)`.

**After each changing call**, the object writes only what changed:
- A new pure function in core, `diffLedger(before, after)`, returns the meta change and the
  upserts and deletes per table.
- A property test checks that applying the diff to `before` gives `after`, for any pair of states
  from the existing ledger generators.
- The writes for one call go in one `ctx.storage.transactionSync`, so a call's change is saved
  whole or not at all.

- `before` is the last *saved* state, not the in-memory one, because a read-only call can roll
  the day over in memory without writing. (My call.)

**On wake**, the object loads every row into the in-memory `LocalLedger`, as it does today.

**Kept from M4:**
- Read-only calls write nothing.
- A failed write drops the in-memory state.
- The M4 single-row table is migrated once: read, split into rows, then dropped.

**Known limit, stated not fixed:** each call still copies the in-memory state, so CPU grows with
the number of open reservations and attempts. M5 measures this (goal 5) and records where it would
pass the Free plan's CPU limit.

### 2. A concurrency test that parallel jobs cannot jointly overspend

**Driver:** the same randomised driver is used in both runs. It simulates N jobs from several keys
whose total demand is about 3× the ingest pool. Each job, interleaved with the others:
- reserves;
- begins and commits 1–5 attempts, with actual spend between 0.5× and 1.5× each estimate;
- sometimes leaves an attempt open (lost response) or replays a call;
- releases.

Requests run concurrently: many in flight at once, from many async tasks.

**What the test proves.** It proves the guarantee M1 defined, no more. Over-spend that no hold
covers is recorded, not prevented: it lands in `overrunMn` and eats the safety margin. So the
checks are (my call):

- **Admission:** every reserve or extend the ledger accepted fitted both the pool and the key's
  quota at the moment it was accepted. The driver checks this from the ledger's response and a
  snapshot read in the same serialised order.
- **Accounting, after every response:**
  - committed + open holds ≤ the pool + `overrunMn`;
  - each key's used amount ≤ its quota + that key's own overrun;
  - no refused reservation holds budget.
- **The cap, in a second phase:** the driver keeps its total overrun inside the 300 N safety
  margin and checks that committed spend never passes the daily cap.
- **At the end:**
  - the ledger's total equals the sum of the driver's own record of accepted commits;
  - a reload from storage equals the in-memory state.

**Runs:**
- **Local (the test):** under `wrangler dev`, with a local Durable Object. It costs no Neurons and
  uses no remote resources. Command: `pnpm test:concurrency`.
- **Deployed (one run, owner-approved):**
  - A debug route, gated by a `CONCURRENCY_TEST` var like the M4 probe, serves a ledger object
    named `test-<runId>`. The production ledger (`global`) is never touched.
  - The driver runs from the laptop, a few hundred requests, at 0 Neurons.
  - Afterwards the test object deletes its storage, and the route is switched off and redeployed.
  - Results go to `docs/m5-measurements.md`.

### 3. Each key gets its own namespace

**Ids:**
- `jobIdFor(apiKey, contentHash)` = `j_` + the first 32 hex characters of
  sha256(`apiKey|contentHash`).
- Audio lives at `audio/<apiKey>/<contentHash>/<index>`.
- Vector ids derive from the job id instead of the content hash, so the same file under two keys
  gives two sets of vectors.
- Vector metadata gains `apiKey`, ready for M6 to filter queries per key.
- **The metadata index is created in M5.** Vectorize filters only on vectors written after an
  index exists, so the `apiKey` metadata index is created on `whisper-rag` and on
  `whisper-rag-it` before M5's first write. (My call.)
- The same file uploaded by two keys is two jobs, each paid from its own quota. Within one key,
  deduplication works as before.

**Job store:** the D1 `jobs` table drops its `UNIQUE(content_hash)` constraint; uniqueness is
`(api_key, content_hash)`. A new migration rebuilds the table, and `byContentHash` takes the key
as well.

**Key names:** restricted to `^[a-z0-9_-]{1,32}# M5 design: a ledger that scales, a concurrency proof, and tenants that can't reach each other

Date: 2026-12-12. Status: draft for the owner's review.

## Intent

The original spec's M5 is: "Ledger Durable Object with atomic reserve/commit/release, UTC-day
reset, per-key quotas, and a concurrency test (parallel jobs cannot jointly overspend)."

M4 already delivered part of that early:
- a basic Durable Object holding the M1 ledger in one SQLite row, so each call is atomic;
- the UTC-day rollover and per-key quotas, both already part of the M1 ledger logic.

What M5 adds:

1. **Proof that parallel jobs cannot jointly overspend**, run against a real Durable Object.
2. **Storage that does not grow into a wall.** The single row holds about 2 KB per job, kept for
   3–4 days, against an 8 MB row limit. Every call also rewrites the whole state.
3. **The three gaps the M4 review left open.** The owner chose to close both trust gaps properly,
   because the per-key quotas only mean something if a key cannot get around them.
   - The server trusts the durations the client declares.
   - The first key to start a file owns it, for every key.
   - A Workflow ended by the platform leaves its job `running` and its budget held.
4. **The M3 review's open Vectorize item:** reads may go backwards.

## Goals

### 1. Row-per-record ledger storage (owner's pick, option 1)

The M1 ledger logic and its property tests stay unchanged. Only persistence changes.

**Tables** in the Durable Object's SQLite:
- `meta`: one row with `day`, the committed totals per pool, and `overrunMn`;
- `key_committed`: `(api_key, mn)`;
- `reservations`: `(id, json)`;
- `attempts`: `(id, json)`.

**After each changing call**, the object writes only what changed:
- A new pure function in core, `diffLedger(before, after)`, returns the meta change and the
  upserts and deletes per table.
- A property test checks that applying the diff to `before` gives `after`, for any pair of states
  from the existing ledger generators.
- The writes for one call go in one `ctx.storage.transactionSync`, so a call's change is saved
  whole or not at all.

- `before` is the last *saved* state, not the in-memory one, because a read-only call can roll
  the day over in memory without writing. (My call.)

**On wake**, the object loads every row into the in-memory `LocalLedger`, as it does today.

**Kept from M4:**
- Read-only calls write nothing.
- A failed write drops the in-memory state.
- The M4 single-row table is migrated once: read, split into rows, then dropped.

**Known limit, stated not fixed:** each call still copies the in-memory state, so CPU grows with
the number of open reservations and attempts. M5 measures this (goal 5) and records where it would
pass the Free plan's CPU limit.

### 2. A concurrency test that parallel jobs cannot jointly overspend

**Driver:** the same randomised driver is used in both runs. It simulates N jobs from several keys
whose total demand is about 3× the ingest pool. Each job, interleaved with the others:
- reserves;
- begins and commits 1–5 attempts, with actual spend between 0.5× and 1.5× each estimate;
- sometimes leaves an attempt open (lost response) or replays a call;
- releases.

Requests run concurrently: many in flight at once, from many async tasks.

**What the test proves.** It proves the guarantee M1 defined, no more. Over-spend that no hold
covers is recorded, not prevented: it lands in `overrunMn` and eats the safety margin. So the
checks are (my call):

- **Admission:** every reserve or extend the ledger accepted fitted both the pool and the key's
  quota at the moment it was accepted. The driver checks this from the ledger's response and a
  snapshot read in the same serialised order.
- **Accounting, after every response:**
  - committed + open holds ≤ the pool + `overrunMn`;
  - each key's used amount ≤ its quota + that key's own overrun;
  - no refused reservation holds budget.
- **The cap, in a second phase:** the driver keeps its total overrun inside the 300 N safety
  margin and checks that committed spend never passes the daily cap.
- **At the end:**
  - the ledger's total equals the sum of the driver's own record of accepted commits;
  - a reload from storage equals the in-memory state.

**Runs:**
- **Local (the test):** under `wrangler dev`, with a local Durable Object. It costs no Neurons and
  uses no remote resources. Command: `pnpm test:concurrency`.
- **Deployed (one run, owner-approved):**
  - A debug route, gated by a `CONCURRENCY_TEST` var like the M4 probe, serves a ledger object
    named `test-<runId>`. The production ledger (`global`) is never touched.
  - The driver runs from the laptop, a few hundred requests, at 0 Neurons.
  - Afterwards the test object deletes its storage, and the route is switched off and redeployed.
  - Results go to `docs/m5-measurements.md`.

### 3. Each key gets its own namespace

**Ids:**
- `jobIdFor(apiKey, contentHash)` = `j_` + the first 32 hex characters of
  sha256(`apiKey|contentHash`).
- Audio lives at `audio/<apiKey>/<contentHash>/<index>`.
- Vector ids derive from the job id instead of the content hash, so the same file under two keys
  gives two sets of vectors.
- Vector metadata gains `apiKey`, ready for M6 to filter queries per key.
- The same file uploaded by two keys is two jobs, each paid from its own quota. Within one key,
  deduplication works as before.

. The deployed secret's only key is named
`owner`, which fits. They are checked when `API_KEYS` is loaded; a
bad name disables that key and is logged.

**Data already deployed:** the one M4 test job (its D1 row, 3 R2 chunks and its vectors) uses the
old ids. It is deleted when M5 deploys, and that deletion is confirmed with the owner at the time.

### 4. The server measures each chunk's duration

**Measuring at upload:**
- `PUT /v1/audio/...` reads the chunk (at most 1.9 MB) into memory.
- A new pure core module, `src/core/mp3.ts`, walks the MPEG audio frame headers:
  - it skips an ID3v2 tag;
  - it skips the Xing/Info frame;
  - it adds up samples per frame ÷ sample rate.
- The chunk is stored with its measured duration in R2 custom metadata, still checked by R2
  against `x-chunk-sha256`.

**What is refused at upload:** anything that is not MPEG-1/2 Layer III, or that has no valid frames
or inconsistent frame lengths. Only MP3 is accepted; the CLI already produces MP3.

**At `POST /v1/ingest`:**
- One R2 list with `include: ["customMetadata"]` returns each chunk's measured duration.
- A chunk whose declared `durationSec` differs from the measured one by more than 0.25 s is
  refused (400), with the measured value. (0.25 s is my call: MP3 frames are 26–72 ms, and encoder
  priming adds about 70 ms.)
- **The CLI changes to match:** it ffprobes each chunk it encodes and declares that duration,
  rather than the planned one. (My call.)

**Which durations the job keeps (my call): cost from measured, timing from declared.**
- The manifest stays as the client sent it, so `validateManifest`'s geometry checks are
  unchanged.
- The job gains `chunkAudio: { sha256, measuredSec }[]`, one entry per chunk.
- Everything that costs Neurons uses `measuredSec`:
  - the job's estimate and reservation;
  - each transcribe attempt's estimate;
  - the fallback cost when Whisper reports no usage.
- Word timestamps and the seam midpoints in `assembleWords` use the declared `startSec` and
  `durationSec`.

**The audio is pinned to the job (my call; this is what closing the gap properly needs):**
- Once a job exists for a key and hash, PUT to that audio is refused (409) whatever the job's
  state. A failed job is retried on the same audio. Different audio is a different file with a
  different hash.
- The transcribe step reads the chunk's stored SHA-256 (R2 returns the checksum it verified on
  put). If that does not match `chunkAudio[i].sha256`, the step throws `FatalError`, and the job
  fails without calling Whisper. This also covers a PUT racing between ingest's list and the job
  insert.
- A retry reuses the pinned values, so it cannot be re-estimated on swapped audio.
- The simulator's job model gains `chunkAudio`. A new planted bug, "audio swapped after
  admission", must be caught by an invariant: no transcribe call bills more than its attempt's
  measured estimate × the pricing tolerance.

**Tests:**
- Unit tests on synthetic frames: CBR, VBR with a Xing header, MPEG-2 at 16 kHz, garbage, and a
  truncated last frame.
- One test on a real clip from `spike/audio/`, compared with ffprobe and skipped if the file is
  missing.

### 5. Stuck Workflows are detected

**A new admission port:** `instanceStatus(instanceIds) → status[]`. The adapter calls
`INGEST.get(id).status()`; an id that does not exist returns `unknown`.

**In the sweep:**
- For each `running` job in the page, the sweep checks its current run's instance.
- **`errored` or `terminated`:** the job becomes `failed`, with failure
  `{ step: "workflow", error: "instance <status>" }`. The existing sweep path then releases its
  hold, and the owner can retry it.
- **`complete` while the job is still `running`:** also marked failed, as `instance complete
  without finalising`. This should never happen.
- **`unknown`:** the start is re-issued, as now.

The sweep's page stays at 20 jobs, so at most 20 status calls per page.

**In the simulator:** a fault where the platform ends an instance (not a step failure), and an
invariant that no job stays `running` past one full sweep rotation after its instance ended.

### 6. Vectorize reads that go backwards

**Verify:**
- `upsert` returns a `mutationId`. The upsert step keeps it in its checkpointed result.
- Verify passes only when `describe().processedUpToMutation` has reached that mutation, *and*
  `getByIds` returns every vector.

**Simulator:** a new fault, "read regress", in which a vector that was read once reads as missing
again for a while. The existing invariants (ready-implies-readable, exactly-once-vectors) must
still hold.

**Open question for the builder:** whether `processedUpToMutation` can be compared by order or only
by equality. See "Left to the builder".

### 7. Measurements (`docs/m5-measurements.md` and `config/limits.ts`)

- The deployed concurrency run: request count, refusals, and the final check results.
- Durable Object CPU per call, from `wrangler tail`, at the state sizes the run reaches.
- A local benchmark of the copy cost at 100, 1,000 and 5,000 open records. It estimates where a
  call would pass 10 ms; this is an estimate, not a deployed measurement.
- CPU of the MP3 duration walk for a 120 s chunk on the deployed upload path.

## Non-goals

- `/v1/ask`, the query pool's use, and per-key query filtering (M6). M5 only stores `apiKey` in
  vector metadata.
- Proving that a client's whole-file `contentHash` matches its audio. With per-key namespaces, a
  wrong hash only hurts the key that sent it.
- Formats other than MP3.
- Sharding the ledger across several Durable Objects.

## Anti-goals

- Changing the M1 ledger math to make storage easier. The deployed ledger must stay the code the
  property tests check.
- Touching the production ledger object in any test.
- Spending Neurons in M5's tests. Every M5 test and measurement costs 0 Neurons. The only real
  ingest is an optional re-run of the M4 4-minute clip (about 200 N) after deploy, to show the
  new upload path end to end; it runs only if the owner says yes at the time.
- Any production-readiness claim.

## Constraints (checked 2026-12-11/12)

- **Durable Objects (SQLite):**
  - 8 MB per string, BLOB or row; 100 KB per SQL statement; 100 bound parameters per query.
  - Writes within one `transactionSync` are atomic.
  - Free plan: 100,000 rows written a day.
  - Under row-per-record storage, a call writes about 2–6 rows, so about 20,000–50,000 calls a
    day fit.
- **Worker CPU:** 10 ms per invocation on Free. The M4 upload used at most 5 ms without parsing.
- **R2:**
  - `list` returns custom metadata when asked to (`include`); a list returns up to 1,000 keys.
  - An object put with a `sha256` option carries that checksum, which `get` and `head` return.
    This has not been measured on the deployed build yet; M5 confirms it.
- **Vectorize:** metadata filtering applies only to vectors written after the metadata index is
  created.
- **Workflows:**
  - `get(id)` throws for an unknown id.
  - Statuses are `queued`, `running`, `paused`, `errored`, `terminated`, `complete`, `waiting`,
    `waitingForPause` and `unknown`.

## Approaches considered

1. **Row-per-record storage under the unchanged ledger logic.** Chosen by the owner. It keeps the
   tested logic, removes the row limit and the full rewrite, and leaves a per-call copy cost that
   M5 measures.
2. **Rewriting the ledger as SQL queries.** It scales best, but the deployed ledger would no longer
   be what the property tests check.
3. **Keeping one row with a size cap.** It is the smallest change, but it only moves the failure.

**Duration trust:**
- **Chosen:** measure at upload, because it is cheap and stops overspend before it happens.
- **Rejected:** checking Whisper's reported duration after the call, because the spend has
  already happened.
- **Rejected:** accepting WAV only, because a 120 s chunk would be 3.8 MB, over the transcriber's
  input size.

## Left to the builder

- Table and column names, and the shape of the diff, within goal 1.
- Whether `processedUpToMutation` can be compared by order. If it is not documented, measure it in
  the integration run; if equality is all that is safe, wait until `describe()` reports the
  mutation or anything later seen after it.
- The driver's exact N, key count and concurrency, as long as total demand is at least 2× the pool
  and at least 32 requests are in flight at once.
- How the sweep spreads status calls if a page's 20 calls plus its existing calls would pass the
  per-invocation budget. Keep it under 50.
