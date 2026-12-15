# M5 measurements

Dates: 2026-12-11 to 2026-12-15. Worker `whisper-rag` on workers.dev, deployed from branch
`m5-ledger-tenancy`. Each figure comes from one run unless stated. This is not a performance study:
it records the facts M5 needed and how they were obtained. Every measurement here spent 0 Neurons.

## Parallel jobs against the deployed ledger

`pnpm concurrency:deployed` runs the concurrency driver (`test/concurrency/driver.ts`) against the
deployed Durable Object. It goes through `/v1/debug/ledger`, which:

- exists only while the `CONCURRENCY_TEST` var is `"1"`;
- needs an API key;
- always addresses a `test-<runId>` object, never the production `global` ledger;
- has debug methods that also refuse any name that is not `test-…`, or is not the object's own.

Run settings: seed 1, 300 jobs, 4 keys, 32 in flight.

| Phase | Requests | Refusals (pool / hold) | Committed | Overrun beyond holds | Wall time | Violations | Storage alone rebuilds the state |
|---|---|---|---|---|---|---|---|
| overrun | 1,035 | 260 / 17 | 7,291.5 N | 233.0 N | 12.3 s | 0 | yes |
| within-margin | 972 | 264 / 2 | 7,261.1 N | 206.6 N | 9.6 s | 0 | yes |

- **What the checks cover.** After every settled call, the driver checks four things:
  - the pool is accounted for: committed plus held is at most the pool plus the recorded overrun;
  - no key uses more than its quota plus its own recorded overrun;
  - every refused hold had a reason;
  - the ledger's total equals the driver's own record of what it committed.
- **Overrun.** The overrun beyond holds stays recorded, not prevented: actual spend is 0.5 to 1.5
  times the estimate, by design of the driver. In the within-margin phase it stayed under the 300 N
  safety margin.
- **Cleanup.** Both test objects were reset at the end, and the route was then switched off.
- **Local run.** The same driver also runs against a local Durable Object under
  `pnpm test:concurrency` (200 jobs, both phases, 0 violations).

## Durable Object CPU

- **The tail does not answer this.** `wrangler tail` sampled the run: 318 of about 2,000 requests,
  only 22 of them Durable Object calls. It reported `cpuTime: 0` for all 22. Treat that as "not
  reported", not as a measurement.
- **The only CPU figures are local.** They come from `pnpm bench:ledger` (Node on the development
  laptop). Each figure is milliseconds per ledger call, including finding the changed records and
  writing them to SQLite. "Open records" is the starting count; the benchmark adds a few hundred more
  as it runs. These are single runs on a laptop, not Durable Object measurements.

- **First version.** The M5 store cloned the whole state on every changing call and serialised
  every record twice to find what had changed. The M5 review flagged this. Results on 2026-12-12:

| Open records | Median | p95 | Ledger state size |
|---|---|---|---|
| 100 | 1.63 ms | 2.70 ms | 50 KB |
| 1,000 | 7.93 ms | 15.85 ms | 204 KB |
| 5,000 | 42.88 ms | 64.26 ms | 899 KB |

  That covers `beginAttempt` only. Re-run on 2026-12-15 with every kind of call, under heavier load
  on the laptop, the median at 1,000 records was 12–21 ms for the changing calls.

- **After the change (2026-12-15).** Changed records are now found by reference. Ledger operations
  replace a record instead of changing it in place, so a record whose object is unchanged is
  unchanged. A call now serialises only the records it touched. One commit at 1,000 records went
  from 2,004 `JSON.stringify` calls to at most 4.

| Open records | beginAttempt | commitAttempt | reserve | release | expireAttempts | admissionView (read) |
|---|---|---|---|---|---|---|
| 100 | 0.23 / 0.88 | 0.38 / 0.80 | 0.20 / 0.40 | 0.21 / 0.40 | 0.13 / 0.21 | 0.04 / 0.17 |
| 1,000 | 0.80 / 1.45 | 1.73 / 3.05 | 0.86 / 2.10 | 1.09 / 2.41 | 0.27 / 0.41 | 0.06 / 0.13 |
| 5,000 | 4.69 / 8.96 | 6.35 / 14.69 | 5.32 / 8.35 | 4.37 / 6.17 | 0.80 / 1.54 | 3.52 / 5.98 |

  Each cell is median / p95 in ms. The same runs, before the change, at 1,000 records:
  `beginAttempt` 20.59 / 86.19, `commitAttempt` 15.20 / 22.68, `reserve` 11.89 / 42.15,
  `release` 17.68 / 57.07, `expireAttempts` 12.98 / 17.86.

- **What still grows with stored records.** The pure M1 ledger operations in
  `src/core/ledger-math.ts` still work over the whole record maps:
  - they copy a record map to replace one record;
  - they scan every reservation for a pool's or key's holds;
  - they scan every attempt for a reservation's open attempts;
  - `expireAttempts` sorts every attempt id.

  At 1,000 records this costs about 1–3 ms per call. At 5,000, `commitAttempt`'s p95 of 14.7 ms
  is over 10 ms. Making these proportional to the touched records means changing the M1 ledger's
  data structures (indexes per reservation and key, in-place updates). That is a change to the core
  design and has not been done.
- **Not measured: where real use settles.** The review estimated about 1,000 records with 3-day
  tombstones. The driver's runs kept at most a few dozen records open at once.

## Upload CPU

- **Setup.** One 120 s chunk (480,694 bytes, cut from the public-domain LibriVox `clip300.mp3`) was
  PUT to a content hash with no job, so 0 Neurons. The server hashed it, walked its MP3 frames
  (measured 120.096 s) and stored it in R2. The object was then deleted.
- **Result:** 6 ms CPU, 212 ms wall time, from `wrangler tail`.
- **Local check.** The frame walk agrees with ffprobe within 0.1 s on a real 120 s clip
  (`test/core/mp3.test.ts`). The CLI declares each chunk's ffprobe length, and the server allows
  0.25 s.

## Vectorize mutations

These come from two integration runs on `whisper-rag-it`
(`pnpm test:integration adapters -t "mutation ids"`, 0 Neurons).

- **Mutation ids are random UUIDs.** Five upserts in a row returned 73ed5515, 29ad90e3, 766a79cb,
  b3f7c390 and 31d94a7d, so the ids cannot be compared for order.
- **`describe().processedUpToMutation` goes backwards.** It alternated between an earlier mutation
  and a later one, both before and after it reached the last write.
- **Writes are processed in batches.** Four of the five writes were never named; it went from the
  first write straight to the last.
- **`processedUpToDatetime` is an ISO processing time.** For the last write it was 165 ms after the
  Worker saw the upsert return.
- **What verify does now.** A batch counts as processed when Vectorize names its own mutation id.
  A processed time later than the upsert's return is not proof on its own: it can belong to another
  job's earlier write, processed while this batch is still queued. That case was found in the M5
  review.
- **The fallback.** Batches are processed together and not every id gets named. So after 15 minutes
  of waiting, verify also accepts a processed time at or after the upsert returned.
  - The fallback can pass before the batch is processed.
  - Every vector must still read back by id.
  - A backward read only shows an older time, so it never satisfies the fallback.

## Workflow status calls

The sweep now reads each running job's instance status, so it can fail jobs whose instance the
platform ended. That costs two Workflows binding calls per instance (`get`, then `status`): 40 for a
sweep page of 20.

They count against the documented 1,000 calls to Cloudflare services per invocation. This was not
measured on the deployed Worker, because no sweep ran with 20 running jobs.

## Production changes made for M5

- **Metadata index.** An `apiKey` index was created on `whisper-rag` and `whisper-rag-it`. Only
  vectors written after it exist are filterable; production held no vectors at the time.
- **Migration.** `0002_jobs_per_key.sql` was applied to both D1 databases: jobs are now unique per
  key and content hash, and each records its pinned chunk audio.
- **The M4 test job was deleted, on the owner's approval:**
  - D1: the job row and its 5 attempt counters;
  - R2: 10 objects (audio, segments, words, metadata, chunks, embeddings);
  - Vectorize: its 4 vectors.

  It could not run again under M5: its audio was never pinned to a checksum.
