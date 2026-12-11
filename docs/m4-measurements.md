# M4 measurements on the deployed Free-plan build

Date: 2026-12-11. Worker `whisper-rag` on workers.dev, deployed from branch `m4-deployed`. Each figure
is from one run unless stated. Not a performance study: these are the facts M3 could not establish
under `wrangler dev`.

## Does the per-invocation call limit apply per Workflow step?

A probe Workflow (no Neurons) made 45 D1 queries in each of three steps, then 120 R2 reads in a
fourth step.

| Step | Result |
|---|---|
| `d1-1`: 45 D1 queries | ok |
| `d1-2`: 45 D1 queries | ok |
| `d1-3`: 45 D1 queries | ok |
| `r2-120`: 120 R2 reads | ok |

- **D1's 50-queries-per-invocation limit does not span a whole instance.** 135 queries ran in one
  instance, 45 per step.
- **What this does not show:** no step went over 50, so this does not tell "the limit applies per
  step" apart from "the limit is not enforced inside Workflows". The design keeps every step under 50
  either way.
- **120 R2 reads succeeded in one step.** That is consistent with the documented 1,000 calls per
  invocation to Cloudflare's own services.
- The simulator's 50-calls-per-step budget therefore stays the bound the design keeps to.

## A real ingest through the CLI

- **Input:** 4 minutes of the LibriVox *Art of War* recording (public domain), pre-split by
  `pnpm cli ingest` into 3 chunks (120 s, 120 s and 4 s, with 2 s overlaps).
- **Path:** upload, queue, scheduling pass, Workflow, then `ready` about 3 minutes after the upload.
- **Ledger:** 202.19 N committed against a 273.5 N estimate. The reservation was released, and no
  holds were left open.

CPU per invocation, from `wrangler tail`:

| Invocation | Count | CPU, worst | CPU, median |
|---|---|---|---|
| API requests (including chunk uploads) | 45 | 5 ms | 1 ms |
| Queue delivery (one scheduling pass) | 1 | 9 ms | 9 ms |
| Cron (`*/15`, the sweep) | 1 | 6 ms | 6 ms |
| Ledger Durable Object calls | 17 | 1 ms | 0 ms |
| Ingest Workflow, whole `run` invocation | 1 | 97 ms | n/a |

- **Every invocation except the Workflow run stayed within the 10 ms Free-plan limit.** The chunk
  upload, which streams to R2 with no hashing in the Worker, used at most 5 ms.
- **The Workflow run is reported as one invocation covering all its steps** (about 14, so about
  7 ms per step on average). The logs do not report CPU per step, so whether any single step passed
  10 ms is not established. The run completed. As in the M0 spike, the logs report the Workflow
  invocation as `canceled` while the instance completes normally.

## R2 integrity check on upload

- A chunk uploaded with a wrong `x-chunk-sha256` was rejected by R2. The error was 10037, "The
  SHA-256 checksum you specified did not match what we received", and the API returned 400.
- The same bytes with the correct hash were stored (201).
- So R2 checks each chunk against the hash the client sends with it, at no CPU cost to the Worker.
  Nothing checks the chunks against the manifest's `contentHash`, or checks that each chunk's real
  length matches its declared `durationSec`. See "Known gaps" below.

## Spend

- About 202 N for the measured ingest. The probe and the integrity check cost nothing.
- The Workers AI dashboard figure for the day has not been read yet.

## Known gaps found in the M4 review (not fixed in M4)

- **The server trusts the client's description of its audio.**
  - `contentHash` is whatever the client says.
  - Each chunk's `durationSec` is not checked against the audio, so the budget estimate rests on
    what the client declares.
  - Whisper bills for the real audio and the ledger records what it reports, but a chunk longer
    than declared can push one attempt past its estimate.
  - With a single key holder (the owner) this is a known limit, not an exposure.
- **The first key to post a manifest owns that content hash.** Another key could claim a file's
  hash first.
- **A Workflow instance that the platform ends** (errored or terminated, not a step failure) leaves
  its job `running` and its budget hold open. The sweep does not yet check instance status.
- **The CLI's cut points are not measured.** Input seeking on MP3 and encoder priming may shift a
  chunk's audio by tens of milliseconds against its declared `startSec`.
