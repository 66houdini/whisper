# M6: questions over your own audio, with citations

Date: 2026-12-15. Builds on M5 (merged to `main` at `182e5ef`, deployed).

## Intent

A caller asks a question in plain text and gets back:
- an answer written from their own ingested audio;
- citations that point at the exact stretch of audio supporting it: `{jobId, startSec, endSec, text}`.

The spec's guarantees apply to questions the same way they apply to ingest:
- Neurons are held before they are spent;
- a call's actual cost is recorded;
- the daily budget is never assumed to be infinite.

M7 then measures how good retrieval is. So M6 also gives M7 a cheap way to search without writing an answer.

## Goals

- `POST /v1/ask` searches only the calling key's audio and returns:
  - the answer;
  - the citations the answer actually uses;
  - what the question cost.
- A search-only mode on the same endpoint returns the ranked chunks with no written answer. It runs the same search code, so M7 measures what `/ask` really does.
- Question spend comes from the query pool (2,000 N a day) and counts against the key's daily quota, like ingest.
- When the pool or the key's quota cannot cover a question, the response is a clear "budget exhausted, resets at <time>" with `Retry-After`. It is never a raw error.
- The embedding of a repeated question is reused, not paid for again.
- A question with nothing relevant in the caller's audio gets "not found in your audio", without paying for an answer.

## Non-goals

- Conversations or follow-up questions. Each question stands alone.
- Streaming answers.
- Caching answers. Only question embeddings are cached, as the spec asks.
- Picking which of a key's jobs to search. The search covers all of the key's ready audio.
- Setting the relevance threshold and the default chunk count by measurement. M7 does that; M6 ships defaults and makes them settable per request.

## Anti-goals: failures even if it "works"

- An answer from another key's audio, a citation of it, or a cache hit on another key's question.
- A citation the server cannot trace to a chunk it actually retrieved for this question.
- Parallel questions jointly spending past the query pool or a key's quota.
- A budget refusal that looks like a server error, or has no reset time.

## Constraints

From the spec and earlier milestones:
- Free plan:
  - 10 ms CPU per invocation;
  - 50 D1 queries per invocation;
  - 1,000 calls to Cloudflare services per invocation.
- `src/core` stays pure: no Cloudflare types, no `Date.now`, no `Math.random`.
- Tests come first for core logic.
- No new dependencies and no new databases. D1, R2, Vectorize, Workers AI and the ledger Durable Object are already there.
- Every platform fact used is verified against the docs, with source and date, in `config/limits.ts`. If a fact conflicts with the spec, stop and flag it.
- Spending real Neurons needs the owner's yes for the amount. M6 has a yes for up to 320 N; see Tests and measurements.
- Make no production-readiness claims.

## Facts this design rests on

| Fact | Where from | Status |
|---|---|---|
| Each vector carries `jobId`, `apiKey`, `chunkIndex`, `startSec`, `endSec`, `text` | `src/core/ingest.ts` | in code |
| `apiKey` metadata index exists on both indexes | M5 | done 2026-12-12 |
| Up to 50 results per search when metadata is returned | `vectorize.topKWithMetadata` | in limits.ts |
| Chunks are 200–400 tokens | `DEFAULT_CHUNKER` | in code |
| Prices, in Neurons per million tokens: Llama 3.1 8B fp8-fast 4,119 in and 34,868 out; bge-base 6,058; reranker 283 | `src/core/pricing.ts` | in limits.ts |
| Reranker request `{ query, contexts: [{ text }], top_k? }` | `rerank.inputFormat` | in limits.ts |
| **Vectorize `query(vector, { topK, filter, returnMetadata })` shape, and whether `filter` on `apiKey` works as documented** | docs | **to verify, first task** |
| **Reranker response shape (scores, order) and whether it reports token usage** | docs, then one measured call | **to verify, first task** |
| Workers Cache API on a `workers.dev` address | cache docs, read 2026-12-15 | not stated, so not used |

If the Vectorize search shape or the reranker response differs from what is described here, the first task stops and flags it.

## Approaches considered

1. **Answer inside the request (chosen).** The Worker handles the question while the caller waits:
   - one ledger reservation per question;
   - one attempt per model call, committed when it returns;
   - the unspent hold released before responding.

   The model calls are network waits, so CPU per question stays small. A dead request's open attempt is charged by the ledger's existing timeout. A caller's retry is a new question with new spend, consistent with "Neuron spend is not idempotent".
2. **One Workflow per question.** Rejected. It gives durable retries, but adds seconds of start-up per question and makes the caller poll. The timeout in approach 1 already covers a lost call.
3. **Charge after the fact, no reservation.** Rejected. Parallel questions could jointly overspend the pool, and the spec asks for reserve and commit "the same way" as ingest.

The owner picked approach 1 and the search-only mode on 2026-12-15.

## The design

### The request

`POST /v1/ask`, authenticated like every other route.

```json
{ "question": "What does Sun Tzu say about spies?", "mode": "answer", "topK": 5, "rerank": true }
```

- `question`: required, 1–1,000 characters after trimming.
- `mode`: `"answer"` (default) or `"retrieve"` (search only).
- `topK`: chunks used, 1–10, default 5.
- `rerank`: default `true`.
- Search candidates: 20 when reranking, or `topK` when not, from Vectorize.

The candidate count and the defaults live in one config object in core, so M7 can change them without code changes.

### What happens, in order

1. **Validate** the body; a malformed body gets 400.
2. **Hold the embedding's cost.** Reserve the question's worst-case embedding cost from the `query` pool against the caller's key, with reservation id `q:<requestId>`.
   - The bound uses the question's UTF-8 bytes, the same rule ingest uses (`tokenBound`): bytes are never fewer than real tokens.
   - `requestId` comes from the platform's request id or a hash of the request. It is never `Math.random` in core.
   - On `insufficient_pool` or `key_quota`: respond 429 with `{ error: "budget exhausted", reason, resetsAt }` and `Retry-After` set to the seconds until the next 00:00 UTC. `nextResetMs` already exists in `src/core/clock.ts`.
4. **Embed the question.**
   - Look it up in the D1 cache first. The key is sha256 of `apiKey`, the embedding model id and the normalised question (trimmed, inner whitespace collapsed, lowercased).
   - On a miss, begin an attempt, embed, commit the actual cost, and store the vector.
   - A cache hit costs no Neurons.
5. **Search** Vectorize with the question vector, filtered to `apiKey` equal to the caller, returning metadata.
   - Only chunks of jobs that are `ready` count. Vectors of a job that is not ready are dropped. This uses one D1 read for all distinct job ids, so the 50-query limit is never close.
5a. **Grow the hold** with `extend`, before any further spend. The extension is the exact byte bound for:
   - reranking the candidates actually returned;
   - in answer mode, a prompt of the system text, the question and the `topK` longest candidates, plus `maxTokens` for the answer.

   On refusal, respond 429 as in step 2. By then only the embedding has been spent, and it is now cached, so a retry pays nothing for it.

   **This is a design call made after the builder check (2026-12-15).** A fixed "400 tokens per chunk" is only the chunker's word-count estimate, and chunk text can be up to 8,000 bytes (`MAX_METADATA_TEXT_BYTES`). Reserving a true worst case up front would hold over 300 N for a 10-chunk question. Byte bounds on retrieved text keep every hold a true upper bound.
6. **Rerank** (when on) the candidates against the question as one attempt, then keep the top `topK` by reranker score. Otherwise keep the top `topK` by vector score.
7. **Relevance gate.** If the best kept score is below the threshold for the score used, the result is "not found in your audio".
   - Defaults: a reranker threshold and a vector-score threshold, both placeholders that M7 measures. Each is overridable per request for M7.
   - No answer is written in this case.
8. **Retrieve mode stops here.** It returns the kept chunks, each with its score, `jobId`, `startSec`, `endSec`, `text` and `chunkIndex`.
9. **Answer.** Build the prompt with the kept chunks numbered `[1]` to `[topK]`.
   - The system text tells the model to answer only from those chunks, to cite with `[n]`, and to say it cannot find the answer if they do not contain it.
   - One attempt, with `maxTokens` as the answer limit; commit the actual cost.
10. **Citations.** Parse the `[n]` markers from the answer.
    - Keep only numbers that match a chunk sent in this prompt, in order of first use, without duplicates.
    - Return those chunks as `{jobId, startSec, endSec, text}`.
    - If the model cites nothing, or says it cannot find the answer, the response says so: `answered: false`, no citations.
11. **Release** the unspent hold, and respond.

### The response

Answer mode:

```json
{
  "answered": true,
  "answer": "Sun Tzu names five kinds of spies [1] ...",
  "citations": [{ "jobId": "…", "startSec": 412.3, "endSec": 498.0, "text": "…" }],
  "spentN": 21.7,
  "cached": { "embedding": true }
}
```

Retrieve mode:

```json
{ "chunks": [{ "jobId": "…", "chunkIndex": 7, "startSec": 412.3, "endSec": 498.0, "text": "…", "score": 0.91 }], "spentN": 2.4 }
```

Not found: `{ "answered": false, "reason": "not found in your audio", "citations": [], "spentN": 2.4 }`.

### Failures

- **A model call fails.**
  - The attempt is committed at its estimate, because a failed call may still have been billed.
  - The rest of the hold is released.
  - The response is 502 `{ error: "model call failed", step }`. It is never a stack trace.
- **The Worker dies mid-question.** The ledger's attempt timeout charges the open attempt at its estimate. Admission's existing sweep, or a small one for `q:` reservations, releases the hold. That choice is left to the builder, with a test either way.
- **Vectorize search fails:** 502 `{ error: "search failed" }`, with the hold released.
- **A reservation with no open attempts** after the response is a bug. A test checks that every path ends with the reservation released.

### Where the code goes

- `src/core/ask.ts`, pure:
  - `embedHoldMn` and `answerHoldMn` (byte bounds);
  - the steps above as `runAsk(req, deps)` over ports;
  - `parseCitations`;
  - the relevance gate;
  - prompt building.
- `src/core/ports.ts`:
  - `VectorStore.query`;
  - `ModelClient.rerank`;
  - an `EmbeddingCache` port.
- `src/adapters/`:
  - `vectorize-store.ts` gets `query`;
  - `workers-ai.ts` gets `rerank`;
  - a new `d1-embedding-cache.ts` with migration `0003_query_embeddings.sql`: `(cache_key TEXT PRIMARY KEY, vector TEXT, created_ms INTEGER)`;
  - `http-api.ts` gets the route.
- The simulator gets query traffic mixed with ingest. It checks the query pool is never overspent and every question's reservation ends released, so the M2 guarantees cover questions too.

### Tests and measurements

- **Core:**
  - every hold (the embedding hold, then the hold after `extend`) is an upper bound on what the question is then charged, as a property test, including when the model reports no usage and is billed by bytes;
  - a refusal at step 5a spends nothing beyond the embedding;
  - citations never point outside the prompt's chunks;
  - another key's chunks never reach a prompt;
  - the not-found gate spends nothing on the answer;
  - every path releases its reservation;
  - budget refusal gives 429 with `Retry-After` and `resetsAt`.
- **Concurrency:** parallel questions from several keys against the local ledger never overspend the query pool. This reuses the M5 driver.
- **Real Neurons: up to 320 N in total, approved by the owner on 2026-12-15.** Nothing ingested exists to ask questions over: the test environment wipes its jobs each run, and production has been empty since M4's test job was deleted.
  - **Test environment** (`whisper-rag-it`), up to 155 N:
    - ingest the 4-minute LibriVox *Art of War* clip (public domain), about 105 N;
    - ask a handful of questions in both modes, checking the response shapes and recording real cost per question against the holds, up to 50 N;
    - clean up afterwards, as the suite does now.
  - **Production**, up to 155 N:
    - ingest the same clip, about 105 N;
    - ask one question, then repeat it as a cache hit, up to 50 N;
    - record everything in `docs/m6-measurements.md`;
    - keep the clip as the first piece of M7's evaluation audio.
  - Each run's spend is logged in `docs/integration-spend.md`. Going past 320 N needs a new yes.

## Left to the builder

- Exact system-prompt wording, within the rules above.
- How the "cannot find it" answer is detected: a fixed phrase the prompt asks for is fine.
- Whether a lost question's hold is released by the admission sweep or a dedicated one.
- Placeholder threshold values, as long as they are named, overridable per request, and recorded as unmeasured.
