# M2 design: deterministic fault-injecting simulator

Date: 2026-11-15. Status: awaiting owner approval.

## Intent

The project's first claim is that ingestion is effectively-once at the write layer
(no duplicate or missing vectors) under redelivery, replay and crashes, while Neuron
spend is honestly not idempotent. M1 proved the budget arithmetic in isolation. M2
proves the claim for the whole ingestion path, before any real model call, by
running the real `src/core/` logic thousands of times under seeded faults and
checking end-state invariants. Any failure reproduces exactly from its seed.

## Goals

- The ingest pipeline's step logic lives in `src/core/` as functions over small
  ports, so the M4 Workflow and the simulator run the same code.
- New pure core modules: `prng.ts` (mulberry32), `ids.ts` (deterministic IDs),
  `job-state.ts` (state machine), `chunking.ts` (chunk manifest, seam dedup,
  retrieval chunker), `ports.ts` (`ModelClient`, `VectorStore`, `ObjectStore`,
  `JobStore`, `Ledger`, `Clock`), `ingest.ts` (the steps).
- `sim/`: in-memory implementations of every port, a queue emulator, a Workflow
  emulator with checkpointed steps, a fault injector, a seeded workload, invariant
  checks and metrics.
- `pnpm sim --seed N` runs one seed and prints metrics and any violation with a
  trace; `pnpm sim:fuzz --seeds N` runs many and prints the first failing seed. CI
  runs the fuzzer on every push.
- A comparison of three schedulers over the same workloads: SJF-aging and FIFO (both
  with admission control), and a naive baseline with no admission control.

## Non-goals

- No Cloudflare code, no `wrangler dev`, no real model call (M3-M4).
- No query path (M6). No retrieval-quality metrics (M7).
- Not a performance model of Cloudflare: latencies are coarse and seeded.

## Anti-goals

- A simulator that tests its own copy of the logic. The steps, ledger and scheduler
  it drives must be the ones in `src/core/`.
- Nondeterminism: any use of wall-clock time, `Math.random`, `Map` iteration order
  that depends on insertion timing, or unseeded async interleaving.
- Invariants checked against the system's own bookkeeping only. Spend is checked
  against an independent "provider" counter, vectors against the final store.

## Constraints

- `src/core/` purity rules from M1 still hold (enforced by the purity test).
- Decisions already made: clients pre-split audio (default 120 s chunks, 2 s
  overlap) and upload a manifest; turbo is the default transcriber; per-key quota
  50 %; ledger tombstones 3 days; no replay may be older than that.
- One new dev dependency: `tsx`, to run the simulator CLI. Nothing else.

## Approaches

1. **Steps in core over ports, plus an emulated Workflow engine (picked).** Each
   step is an async function `(ctx, ports) -> result`. The simulator's engine
   emulates Workflows semantics: a step's result is checkpointed once it returns;
   a crash before the checkpoint re-runs the step; a crash after it does not. The
   M4 Workflow wraps the same functions in `step.do`. This is the only option where
   the simulator exercises the code that will run in production.
2. **Simulate only the ledger and scheduler with abstract jobs.** Rejected: it cannot
   check vectors at all, which is the main thing M2 must prove.
3. **Run the real Workflow under Miniflare with injected faults.** Rejected: not
   deterministic, slow, and it cannot run thousands of seeds in CI.

## Decisions in this design (mine, for the owner to correct)

**Determinism.** One `mulberry32` PRNG per run, seeded from `--seed`. The simulator
is a discrete-event loop over a priority queue ordered by `(time, sequence number)`.
Async code is awaited one event at a time, so there is no real concurrency. Seeds are
32-bit integers; the fuzzer runs seeds 1..N.

**Ingest steps** (one Workflow instance per job, as in the project spec):
`plan` (validate the manifest, estimate cost, reserve), `transcribe:<n>` per chunk,
`assemble` (stitch with seam dedup), `clean` (Llama, strict JSON, defensive parse),
`chunk`, `embed` (batched), `upsert` (then verify by ID lookup), `finalize` (mark
ready, release the remainder). Every model call is one ledger attempt with a
deterministic attempt id `jobId:step:attemptNo`, so a replayed step reuses its id
and the ledger recognises it.

**Deterministic IDs.** `contentHash` is the SHA-256 of the original file, computed
client-side by the CLI and checked by the adapter in M3 (the simulator takes it as
given). `jobId = "j_" + first 32 hex of contentHash`. Vector id = first 32 hex of
`sha256(contentHash | chunkerVersion | chunkIndex)`, inside Vectorize's 64-byte
limit. SHA-256 is implemented in pure TypeScript in `ids.ts`, because the purity
guard bans `crypto.` in core.

**Faults injected, each with a seeded probability per opportunity:**
- Queue: duplicate delivery, reordering, delay, and redelivery after a consumer
  crash.
- Workflow: crash before a step's checkpoint (the step re-runs); crash after it
  (the next step starts from the checkpoint); crash between `upsert` and
  `finalize`; whole-instance restart from the last checkpoint.
- Model: call fails before billing; call succeeds and bills but the response is lost
  (the attempt is presumed spent after the timeout, and the retry bills again);
  actual cost drawn around the estimate, sometimes above it.
- Vector store: eventual visibility, where an upserted vector becomes readable only
  after a seeded delay, so "verify by ID lookup" has to wait and re-check rather
  than assume read-your-writes.

**Workload.** Seeded mix over 3 to 10 simulated days: file lengths from 1 to 56
minutes (long-tailed), arrival bursts, three API keys of unequal volume, and some
duplicate uploads of the same content (which must dedup to one job).

**Truth for spend.** The mock model client has a provider-side meter per UTC day
that counts what was actually billed, including lost responses. It refuses calls
once the day's real 10,000 Neurons are used, as Workers AI would. The invariant is
checked against this meter, not against the ledger.

**Invariants, checked at the end of every run and some after every event:**
1. Every job reported `ready` has exactly its expected set of vector ids in the
   store, and each vector's metadata matches its chunk.
2. The store holds no vector that does not belong to some job's expected set (no
   duplicates under other ids, no orphans).
3. Jobs not `ready` are `queued`, `deferred`, `running` or `failed`; none is lost.
4. Provider-metered spend never exceeds 10,000 Neurons in any UTC day.
5. No job's first model call happens unless the ledger admitted its full estimate.
6. The ledger's recorded spend is never below the provider meter (spend is never
   under-counted); the gap is reported as estimate drift.
7. Queue operations per day stay under the Free-plan 10,000, counted as the
   project spec describes (deferral must not retry-loop through the queue).

**Baselines.** "Naive FIFO" starts every job on arrival with no reservation; when
the provider refuses a call, the job fails at that step and is retried at the next
reset from its last checkpoint. Metrics per policy: jobs ready per day, mean and max
time from upload to ready, Neurons wasted on jobs that failed part-way, and queue
operations used.

## Left to the builder

- The exact chunk-boundary dedup rule beyond "2 s overlap, drop later-chunk words
  whose midpoint is before the seam midpoint" (the M0 proposal).
- Retrieval chunk size within 200-400 tokens; one chunker in M2, the ablation
  variants in M7.
- Fault probabilities, as long as each fault fires in a meaningful fraction of runs
  (a coverage check, as in M1, fails the fuzz run if any fault never fired).
