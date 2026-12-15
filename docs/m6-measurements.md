# M6 measurements: questions with citations

Measured 2026-12-15. These are measurements of one deployment on the Free plan, not claims about production readiness.

## What was spent

| Where | What | Reported N |
|---|---|---|
| `whisper-rag-it` | ingest of a 122 s clip (2 chunks) | 103.81 |
| `whisper-rag-it` | five questions (answer, repeat, retrieve with and without rerank, off-topic) | 10.22 |
| `whisper-rag-it` | one rerank to check the corrected adapter | 0.01 |
| production | ingest of a 120 s cut of the same recording (job `j_5297e78c…`, kept for M7) | 102.77 |
| production | one question and its repeat | 8.43 |
| **total** | | **225.24** (approved: 320) |

Audio: LibriVox, *The Art of War*, chapter 1 (public domain), seconds 30–152 for the test clip and 30–150 for production.

## Cost of a question against its hold

Test environment, from the ledger's attempts (N):

| Question | Embed | Rerank | Answer | Held |
|---|---|---|---|---|
| content question, answered | 0.05 | 0.47 * | 2.89 of 22.36 | 23.02 |
| same question again (cache hit) | none | 0.47 * | 3.04 of 22.36 | 23.02 |
| retrieve, with rerank | none (cached) | 0.47 * | none | 0.66 |
| retrieve, without rerank | none (cached) | none | none | 0.19 |
| "What is the boiling point of mercury?" | 0.06 | 0.48 * | 2.28 of 22.39 | 23.11 |

\* Charged at the byte bound. The reranker reports its own tokens, which the adapter now reads (about 0.01 N per call); see below.

Production, through `pnpm cli ask`: 3.85 N for the first question, and 4.58 N for the repeat. The repeat skipped the embedding (`cached.embedding` true). It cost more only because the model wrote a longer answer.

- Every question released its hold. No attempt charged more than its estimate. The most Cloudflare calls in one question was 7, against the limit of 50.
- **Holds are about 7× the spend for an answer:** 22.4 N held against 2.3–3.0 N spent. The hold covers 400 output tokens and a byte bound on the excerpts. The query pool of 2,000 N therefore admits about 85 questions in flight at once, though it would pay for about 500.

## The reranker differs from its docs

The docs describe raw scores to be mapped to [0, 1] by sigmoid, and a response with no usage. Measured:

```
{ "meta": { "cost_metric_name_1": "input_tokens", "cost_metric_value_1": 34, "neurons": 0.00960938 },
  "response": [{ "id": 0, "score": 0.0000882 }, { "id": 1, "score": 0.0000373 }] }
```

- **Scores are already in [0, 1].** The owner's ruling: the adapter uses them as given, and refuses any score outside [0, 1].
- For "Who wrote The Art of War?", the relevant text scored 0.734 and an unrelated one 0.00004. A vaguer question ("Who wrote it?") gave 0.00009 for the same relevant text.
- **The cost is reported in `meta`** (input tokens). The adapter charges from it, and falls back to the byte bound when it is absent.

## Not found

The off-topic question reached the model, which replied that the answer is not in the audio ("not found", by the model). The relevance gate did not catch it first. In these runs:
- the gate after a rerank was off, as ruled;
- without a rerank, vector scores were 0.53–0.54 even for the best match.

## Still unmeasured, for M7

- **The rerank gate.** It is 0 (off). M7 measures a threshold over its 30–50 questions.
- **The vector-score gate (0.5).** It is a placeholder. On this clip, the best matches scored 0.53–0.54, so it barely separates anything.
- **Retrieval quality** (recall@k, MRR) and answer faithfulness.

## Known gaps

- **Held vs spent:** answer holds are about 7× actual spend, which limits how many questions can be in flight against the query pool (see above). A smaller output bound, or holding by the excerpts actually sent, would narrow it. That is for M7 to decide with data.
- **Repeats do not get a cheaper answer.** The embedding cache saves only the embedding (about 0.05 N). The answer is paid for every time.
- **CPU per invocation was not measured.** `wrangler tail` was not run for the question path. The ledger operations it uses were measured in M5, at 0.8–1.7 ms per call with 1,000 records.
- **Ledger records grow with questions.** Each question adds a reservation and up to three attempts, which the ledger keeps for three days. Ledger operations take time in proportion to the records held: each write copies the record maps. M5 measured 0.8–1.7 ms per ledger call at 1,000 records. Question volume can push that to tens of thousands of records, and the cost of a ledger call there has **not been measured**. The simulator already runs about 5× slower with question traffic, for this reason. For M7: measure a ledger call at 20,000 records, or keep question records for a shorter time.
- **The embedding cache** stores each distinct question at about 4 KB in the D1 database it shares with the jobs. The sweep deletes rows older than two days, up to 500 per sweep (48,000 a day).
