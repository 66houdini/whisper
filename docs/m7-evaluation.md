# M7 evaluation

What this pipeline does on 30 minutes of public-domain speech: transcription accuracy, retrieval quality, three ways of chunking, whether answers are supported by what they cite, and what it all cost. The measurements were taken on 2026-12-15 and 2026-12-16 (UTC) against the deployed M6 version (a6f545bd) and the test environment. They describe this corpus and this setup, and are not a claim about any other.

Every M7 measurement below comes from a file in `eval/results/` or `eval/data/`. The scripts that produced them are in `eval/`, and `pnpm eval <command>` runs them. Figures from earlier milestones cite their own documents, and the dashboard figures come from the owner's screenshot.

## 1. Corpus

| Id | Recording | Reader | Accent | Length | Text |
|---|---|---|---|---|---|
| leopard | *The Leopard Man's Story*, Jack London | Sandra in Wales, United Kingdom | British (Welsh), as stated in the reader's LibriVox name | 541 s | Gutenberg #1089 |
| warprayer | *The War Prayer*, Mark Twain | Scott Henkel | not confirmed | 557 s | Gutenberg #68604 |
| packletide | *Mrs. Packletide's Tiger*, Saki | rhodian | not confirmed | 600 s | Gutenberg #3688 |
| aow | *The Art of War*, ch. I, seconds 30–150, Sun Tzu (tr. Giles) | Moira Fogarty | not confirmed | 120 s | Gutenberg #132 |

- In total 1,818 s (30.3 minutes) of LibriVox recordings, with all recordings and texts in the public domain.
- The first three were ingested through production for M7. The fourth is the 2-minute clip M6 had already ingested.
- Recording quality was not assessed, and only one reader's accent is known. The spec asked for varied accents and recording quality; this corpus does not show that it has them.
- **Frozen before scoring:** the WER segments and the 60 questions were committed at `d03b862`. The owner reviewed the segments and a 15-question sample and made no changes. No scoring script ran before that commit.

## 2. Method

- **Reference text.** Each recording's book text (`eval/texts/`) is aligned word by word to production's stored transcript, by a longest common subsequence over normalised words (`eval/lib/align.ts`).
  - Normalisation: diacritics dropped, lower case, punctuation removed except apostrophes inside words, dashes split words, and numbers 0–9999 and ordinals 1st–99th written as words.
  - A run of at least 5 matched words counts as reliable. Scoring covers the stretch from the first reliable run to the last, which leaves out the LibriVox preamble and closing.
  - For *The Art of War*, Giles's bracketed commentary and paragraph numbers are dropped from the book text, because the reader skips them.
- **WER segments.** Seconds 180–300 of the three stories, with the reference taken from the book. The owner listened and made no corrections.
- **Questions.** 50 answerable questions (14 per story and 8 for *The Art of War*), each with a quote from the book that places its answer in time. Also 5 off-topic and 5 near-miss questions (in the stories' world, but not answered by them).
  - The relevant chunk for a question is the one containing the midpoint of the answer's time span; failing that, the nearest by start time.
  - A quote is refused if it lies outside the scoring region, if under half its words aligned, if it occurs more than once in the book, or if its first or last aligned word is outside every run of 5+ matched words. One question fails only the last rule: packletide-14, whose answer "Les Fauves" was transcribed "le fauve". The owner kept it as an exemption (2026-12-18), since its relevant chunk is the same in every chunking either way.
  - Recall@k and MRR are over the 50 answerable questions, each shown beside what random ranking would score.
- **Offline vs production.** The chunking comparison ran in the test environment, through its Worker's own embedding and rerank calls. The production check sent the same 60 questions through production `/v1/ask`.

## 3. Transcription (WER)

**Whole corpus, production transcripts** (whisper-large-v3-turbo, `eval/results/wer-turbo.json`):

| Recording | Book words matched | WER |
|---|---|---|
| leopard | 97.5% | 2.87% |
| warprayer | 98.7% | 1.62% |
| packletide | 97.2% | 3.31% |
| aow | 94.4% | 5.60% |
| **Corpus** | | **2.80%** (126 errors in 4,498 words) |

Some of these "errors" are differences between the reader and the book, not mistakes by the model: a reader who changes a word is scored as a substitution.

**whisper vs turbo on the three 2-minute segments** (948 reference words, `eval/results/wer-compare.json`):

| Model and source | WER | leopard | warprayer | packletide | Cost |
|---|---|---|---|---|---|
| `@cf/openai/whisper`, the cut | 8.76% (83 errors) | 7.69% | 5.80% | 13.58% | 246.84 N |
| `whisper-large-v3-turbo`, the cut | 3.48% (33) | 4.87% | 1.71% | 3.40% | 279.78 N |
| turbo in production, whole file | 2.74% (26) | 4.62% | 0.68% | 2.26% | already paid |

- Turbo makes about 40% as many errors as whisper, for 13% more Neurons.
- The production row is not quite like for like. It keeps only words wholly inside seconds 180–300, while the cut transcripts are scored with every word, including half-words at the cut edges. Part of production's lower WER comes from that scoring choice. Whisper and turbo on the cuts are scored the same way.

## 4. Retrieval

**Offline, vector search only, three chunkings** (`eval/results/retrieval-offline.json`). Random-ranking scores are in brackets.

| Chunking | Chunks | Mean length | Recall@1 | Recall@3 | Recall@5 | MRR |
|---|---|---|---|---|---|---|
| sentence (production's) | 26 | 68 s | 0.56 (0.04) | 0.84 (0.12) | **0.94** (0.19) | 0.709 (0.148) |
| fixed 300 tokens | 24 | 75 s | 0.48 (0.04) | 0.80 (0.13) | 0.90 (0.21) | 0.665 (0.157) |
| 60 s time windows | 31 | 58 s | **0.60** (0.03) | 0.78 (0.10) | 0.82 (0.16) | **0.716** (0.130) |

- All three are far above random, and none clearly wins.
  - The time windows rank the right chunk first most often.
  - Production's sentence chunks are best by the top 3 and top 5.
  - Fixed token windows are slightly behind everywhere.
- With 50 questions, one question moves Recall@1 by 0.02, so differences of a few questions are within noise.
- **The reranker is measured only on production's chunking.** The spend measured offline was about twice the estimate, so the owner chose to compare chunkings by vector search alone. It is not known whether the reranker would change which chunking wins.

**Production, sentence chunking, top 10** (`eval/results/retrieval-deployed.json`):

| Mode | Recall@1 | Recall@3 | Recall@5 | MRR |
|---|---|---|---|---|
| vector only | 0.54 | 0.84 | 0.92 | 0.700 |
| with the reranker (top 20) | **0.62** | 0.84 | 0.90 | **0.735** |
| *offline, first run, with the reranker* | *0.62* | *0.84* | | *0.737* |

- Every chunk production returned matched an offline chunk by job and timestamps, so offline and production scored the same 26 chunks.
- The reranker lifts Recall@1 from 0.54 to 0.62 and leaves Recall@3 unchanged.
- Offline and production agree to within a question.
  - The vector-only Recall@1 was 0.54 in production and in the first offline run, and 0.56 in the second offline run, on the same chunks and questions. The embeddings appear to vary slightly between calls.
  - The first offline run's per-question results were lost to a save-at-the-end bug, so it survives only as the line in italics, kept as `sentence-first-run` in `retrieval-offline.json`.

## 5. Relevance thresholds

These cutoffs were **fitted on the same 60 questions they are reported on**: they say what would have separated these questions, not how a cutoff would do on new ones. The recommended cutoff is the one that catches the most off-topic and near-miss questions minus answerable ones lost, the lowest on ties (`eval/results/thresholds.json`).

| Score | Answerable (lowest / median) | Off-topic highest | Near-miss highest | Recommended | Caught at that cutoff, answerable lost |
|---|---|---|---|---|---|
| cosine, offline sentence | 0.585 / 0.719 | 0.542 | 0.759 | 0.585 | 5 of 5 off-topic, 0 near-miss; 0 lost |
| cosine, production | 0.599 / 0.719 | 0.539 | 0.759 | 0.599 | 5 of 5 off-topic, 0 near-miss; 0 lost |
| reranker, production | 0.0013 / 0.222 | 0.0045 | 0.054 | 0.0013 | 3 of 5 off-topic, 1 near-miss; 0 lost |

- Production's default mode gates on the reranker score, and that cutoff is off (0), so it caught none of the off-topic questions. In vector-only mode it gates on cosine at 0.5, which caught 1 of 5.
- A cosine cutoff near 0.6 would have caught all five off-topic questions here. No cutoff on either score separates the near-miss questions, which score as high as real ones.
- The reranker's scores are very small for most questions. Off-topic and answerable questions overlap at the bottom, so a reranker cutoff does less here than the cosine one.
- M7 changes no production setting. These are figures for a later decision, not a change.

## 6. Faithfulness

Fifteen answerable questions were asked in production for an answer: the first three of each recording by id, plus three more from the one with the most book words (`eval/results/faithfulness.json`). Each citation was labelled by reading the answer against the passage it cites, and the owner reviewed the labels without changes (`eval/review/faithfulness-labels.md`).

| Result | Count |
|---|---|
| Answered | 14 of 15, each citing one passage |
| The cited passage supports the answer | 12 |
| Partly supports it | 1: leopard-04 added "suddenly" from the next sentence; that stretch of transcript has no punctuation |
| Does not support it | 1: warprayer-02's answer is right, but comes from the chunk before the one it cites |
| Wrongly "not found" | 1: leopard-06; the answer (trapeze work) is in the recording |

Fifteen answers are a spot-check, not a rate.

## 7. Cost

**Ingest, production** (`eval/results/cost.json`):

| Recording | Length | Spent | Per audio-minute | Server's estimate | Estimate ÷ spend | Ready after |
|---|---|---|---|---|---|---|
| leopard | 541 s | 457.29 N | 50.72 N | 614.79 N | 1.34 | 697 s |
| warprayer | 557 s | 466.43 N | 50.24 N | 632.94 N | 1.36 | 769 s |
| packletide | 600 s | 501.36 N | 50.14 N | 682.96 N | 1.36 | 482 s |
| **Total** | 1,698 s | **1,425.08 N** | **50.36 N** | 1,930.69 N | 1.355 | |

The estimate ran about 35% high in all three ingests, which is on the safe side for a budget.

**Questions, production, over the 4-recording corpus:**

| Request | Mean | Range | Questions |
|---|---|---|---|
| Answer | 8.49 N | 6.97–10.40 N | 15 |
| Retrieve with the reranker | 2.50 N | up to 2.60 N | 60 |
| Retrieve, vector only, repeated question | 0.00 N | | 60 |

- An answer costs about twice what it did on M6's 2-chunk clip (3.85 N), because it reranks the top 20 chunks of the corpus and passes more excerpts to the model.
- The vector-only figures are repeats: each question's embedding was already cached by the rerank pass.
- **Holds vs spend for answers was not recorded in M7.** The client sees only what was spent. M6 measured holds of about 22.4 N against 2.3–3.0 N spent.

**Estimate vs dashboard.** The Workers AI dashboard (read 2026-12-18) showed the following Neurons per model:

| Model | Neurons |
|---|---|
| `@cf/openai/whisper` | 248.89 |
| `@cf/openai/whisper-large-v3-turbo` | 1.81k (shown rounded) |
| `@cf/baai/bge-base-en-v1.5` | 256.15 |
| `@cf/meta/llama-3.1-8b-instruct-fp8-fast` | 230.58 |
| `@cf/baai/bge-reranker-base` | 334.38 |

- That is about 2,880 N, ±5 N for the rounding.
- All of its bars fall between the evening of 15 December and early 16 December, which also covers M6's runs on 15 December.
- This project's records for that period total 2,894.97 N:

  | Period | Test environment | Production |
  |---|---|---|
  | M6 | 114.04 N | 111.20 N |
  | M7 | 858.46 N | 1,811.27 N |

- **The dashboard is 0.5% below the records.** Since the dashboard's time range was not in view, this assumes nothing else ran in it.
- `@cf/openai/whisper` reports no usage, so its cost here is the per-minute rate. The dashboard matches that to 0.01 N (246.84 + 2.06 = 248.90 N).
- The dashboard gave totals per model, not per day, so a per-day comparison is not given. All M7 spend falls on two UTC days: 461.75 N on 15 December and 2,207.98 N on 16 December.

**M7's own spend** was 2,669.73 N against an approved 2,700 N.

| Where | Spent | Cap |
|---|---|---|
| Production | 1,811.27 N | 1,830 N |
| Test environment | 858.46 N | 870 N |

- The caps were raised three times, each by the owner. The first plan was 2,200 N.
  - Reranking cost about twice its estimate.
  - Two runs that saved their results only at the end lost them when they stopped at their cap: 208.04 N in the test environment and 108.66 N in production. Both scripts now save after each result.

## 8. The ledger at question volume

How long one ledger call takes with 20,000 open records, measured in Node with an in-memory SQLite on the developer's machine (`pnpm bench:ledger --records 20000`, `eval/results/ledger-20k.json`):

| Call | Median | 95th percentile |
|---|---|---|
| beginAttempt | 35.5 ms | 74.3 ms |
| commitAttempt | 37.2 ms | 146.5 ms |
| reserve | 35.7 ms | 110.8 ms |
| release | 20.2 ms | 46.3 ms |
| admissionView | 15.8 ms | 28.3 ms |
| expireAttempts | 3.4 ms | 5.2 ms |

- The saved state is 3.5 MB.
- Every call that changes the ledger takes two to four times the Free plan's 10 ms CPU limit per request. At 5,000 records (M5) the slowest call's 95th percentile was 14.7 ms.
- This is an estimate from a local run. The deployed Durable Object reports no CPU time per call (M5), so the deployed figure is not known.

## 9. Limitations

- **Small corpus.** It is 30 minutes from four readers in one language, English, and only one reader's accent is known. Recording quality was not assessed. Recall@1 moves by 0.02 per question.
- **Read speech.** Readers read prepared literary text. Spontaneous speech, crosstalk and noisy recordings are not covered, and WER on them would very likely be higher.
- **Reference from the book.** WER counts a reader's departure from the text as an error.
- **Thresholds fitted on the evaluation set.** Section 5 is not an out-of-sample measure.
- **Reranker on one chunking only.** The chunking comparison is vector-only.
- **Faithfulness is a spot-check.** It covers 15 answers, labelled by Claude and reviewed by the owner.
- **Cost not covered.** Holds vs spend for M7's answers was not recorded, and the dashboard comparison is per model rather than per day.
- **Ledger time is local.** The 20,000-record figures are a Node benchmark, not a deployed measurement.
- **Gaps M6 left:**
  - the reranker cutoff is still off in production;
  - an answer's cost grows with corpus size because every question reranks 20 chunks;
  - the ledger's CPU time per call is not reported by the deployed Durable Object.
