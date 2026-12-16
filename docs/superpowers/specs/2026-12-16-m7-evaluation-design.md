# M7 design: evaluation

Status: approved by the owner on 2026-12-16, with a spend cap of 2,200 N (at most 1,600 N in production and 600 N in the test environment). It builds on M6 as merged to `main` (`5b7ef1f`).

## Intent

M7 measures how well the pipeline works on real speech, and what it really costs, so that M8's README can report honest, reproducible numbers. It is not a tuning exercise. Where a number is weak, the report says so.

The project spec asks for:
- 3–5 public-domain recordings with varied accents and recording quality, 30–60 minutes in total;
- WER on hand-corrected transcript segments, comparing whisper with whisper-large-v3-turbo if the budget allows;
- recall@k and MRR on 30–50 hand-written questions with known source timestamps;
- a chunking ablation: fixed token windows vs time windows vs sentence-boundary chunks;
- a faithfulness spot-check: do the cited chunks support the answer?;
- real Neurons per audio-minute, per file and per question, and how far the estimates drift from the dashboard.

## Decisions taken with the owner

- **Ground truth is drafted from the published book text, not written by hand from scratch** (2026-12-16). The recordings are LibriVox readings, and the books are on Project Gutenberg. I align that text to the audio, and draft the reference segments and questions from it. The owner reviews and corrects a sample. The ground truth never comes from the pipeline's own transcript.
- **30 minutes of audio** (2026-12-16): three LibriVox recordings, about 9–10 minutes each, plus the 2-minute *Art of War* clip already in production.
- **Approach 3** (2026-12-16): the chunking comparison runs offline, scoring all variants the same way. The production chunking is also scored through the deployed `/v1/ask` on the same questions, as a check that offline and deployed numbers agree. Production code does not change for the evaluation.

## Approaches considered

1. **Everything through the deployed API.** Eval-only server code would re-chunk into hidden keys, and the scoring would go through `/v1/ask`.
   - Real path for every number.
   - But it means production code that exists only for the evaluation, hidden keys to clean up, and Vectorize lag for every variant. Not chosen.
2. **All offline.** No production changes, and a fair comparison. But nothing would show that the offline numbers match what a user gets. Not chosen.
3. **Offline comparison plus a real-path check (chosen).** It keeps approach 2's fairness and adds evidence that the offline scoring reflects the deployed search. It costs about 30 N more than approach 2.

## Goals

1. **Corpus.**
   - Three LibriVox recordings, each by a different reader. The aim is one American English, one British English, and one either non-native or noticeably poorer recording quality.
   - Each is about 9–10 minutes and is one section of a public-domain book whose text is on Project Gutenberg.
   - The *Art of War* clip (job `j_5297e78c…`, seconds 30–150 of LibriVox's chapter 1) is the fourth item.
   - The three are ingested into production through `pnpm cli ingest` under the owner's key, **one at a time**. Each file's real Neurons are the change in `/v1/budget`'s committed figure across its ingest (my call: no production code exposes a job's own spend).
   - **Stored words are read with `wrangler r2 object get --remote`** from `words/_cf_openai_whisper-large-v3-turbo/<jobId>` (my call). This is read-only and uses the Wrangler login this project already deploys with. No production route is added.
2. **Alignment.**
   - A local, tested word aligner maps the book text onto the stored turbo transcript words. It uses edit-distance alignment over normalised words, which gives each book word a timestamp.
   - Spoken material not in the book is marked and excluded: LibriVox's spoken preamble and closing, and section titles read aloud.
3. **WER.**
   - Turbo WER is measured over the whole corpus, from what production stored at ingest, against the aligned book text. This is what a user actually gets, and it costs nothing extra.
   - Whisper vs turbo is compared on the same cut segments: 2 minutes from each of the three recordings, 6 minutes in all. Both models run on those cuts in the test environment.
   - "Hand-corrected": the owner reviews the aligned reference text of the 6 minutes of segments against the audio, and fixes where the reader departed from the book.
   - Normalisation, applied to both sides before scoring: lowercase, punctuation removed, digits written as words. It is recorded in the report.
4. **Questions.**
   - 50 answerable questions drafted from the book text, spread across the four recordings. Each has its answer span's time range from the alignment.
   - Plus 10 questions the corpus cannot answer, to measure the "not found" thresholds (my call): 5 off-topic (like M6's "boiling point of mercury"), and 5 on-topic but not answered by these sections (the same book or subject, a fact the recordings never state). Gate results are reported for each kind separately, because off-topic questions are far easier to catch.
   - The owner reviews at least 15 of the 60 and fixes or drops any that are ambiguous.
   - A chunk is relevant to a question if its time range overlaps the answer span.
5. **Retrieval metrics** (my call, after the builder check). The corpus makes only about 15–30 chunks per variant, so recall@10 would cover a third to a half of it and sit near the ceiling.
   - Headline numbers: recall@1, recall@3 and MRR. Recall@5 is reported too; @10 is dropped.
   - **One relevant chunk per question per variant:** the chunk that contains the midpoint of the answer span. The "overlaps the span" rule would give larger chunks more relevance credit and bias the comparison.
   - Each variant is reported with its chunk count, its mean chunk length in seconds, and a chance baseline: the score a random ranking of that many chunks would get.
   - The reranker scores every candidate up to 20, which on this corpus is nearly all of them; the report says so.
6. **Chunking comparison.** Three variants, each built from the same stored words:
   - **sentence:** the production chunker, closing at a sentence end once it has 200 tokens, never above 400;
   - **tokens:** fixed windows of 300 estimated tokens, ignoring sentences;
   - **time:** fixed 60-second windows.

   Each is embedded with bge-base and scored with cosine similarity, plus the bge reranker over the top 20.
7. **Real-path check.** Production holds one job today, the *Art of War* clip (checked 2026-12-16 with a read-only D1 query). The owner adds no other audio under the key during M7, and the check re-runs that query before scoring, so the deployed search sees exactly the corpus the offline scoring sees.
   The 60 questions go through production `/v1/ask` in search-only mode with top-k 10, with and without the reranker. The production variant's offline and deployed numbers are reported side by side.
8. **Faithfulness.**
   - 15 answerable questions are asked in answer mode in production.
   - I label each citation supported, partly supported or unsupported, quoting the chunk text against the answer. The owner reviews the labels.
9. **Thresholds.**
   - The relevance thresholds M6 left open are measured on the questions: the rerank gate (currently off) and the vector gate (0.5).
   - The report recommends values, says they were fitted on the same questions they are reported on, and gives the trade-off between answerable questions lost and unanswerable ones caught.
   - Changing production's defaults is the owner's call after the results, as a separate small change.
10. **Cost.**
    - Real Neurons per audio-minute, per file and per question, from the ledger and from `usage` where the models report it.
    - Estimate vs dashboard drift for each day of spend, from the Workers AI dashboard. The owner supplies the figures: the dashboard needs their sign-in.
    - Also reported: answer holds against spend (M6 measured about 7×). Changing them is out of scope.
11. **Ledger at question volume.** The existing benchmark (`scripts/ledger-bench.ts`) runs at 20,000 records, and the result goes in the report. This is the gap M6 left; it costs no Neurons.
12. **The report:** `docs/m7-evaluation.md`, with every table, the method, the corpus with sources and licences, and the limitations.

## Non-goals

- Changing production behaviour: no new chunker in production, no threshold change, no hold resizing. Each is a later change if the numbers support it.
- More than 30 minutes of audio, more languages, or a larger question set.
- A frontend or dashboard.

## Anti-goals (a failure even if it runs)

- Ground truth derived from the pipeline's own output.
- Picking recordings, segments or questions after seeing which ones score well. The corpus, segments and questions are fixed and committed before any scoring runs.
- Presenting thresholds fitted on the questions as if they were measured on separate data.
- Any production-readiness claim.

## Constraints

- **No new dependencies.** The aligner, WER, recall/MRR and the two new chunkers are small pure functions in this repository. Each gets unit or property tests before it is used: tests first.
- **The core stays pure.** Evaluation code lives in `eval/`. It may import from `src/core` but adds nothing to the deployed Worker.
- **The test environment's Worker** gets routes for embeddings, reranking and transcription of a stored cut. Its spend guard covers them.
- **Never read or print `.whisper.json`.** Scripts load it at runtime without printing it.
- **Audio is not committed.** It is git-ignored, as now. A script downloads each file from its archive.org URL and checks it against a committed SHA-256.
- **Committed:** the book texts (public domain) and the derived references and questions, as JSON.

## Spend (approved 2026-12-16)

| Item | Where | Estimate |
|---|---|---|
| Ingest about 28 minutes of new audio (about 52 N per minute, measured) | production | ~1,460 N |
| Whisper and turbo on 6 minutes of cut segments | test env | ~530 N |
| Embeddings for three chunkings, plus questions | test env | <1 N |
| Offline reranking: 60 questions × 3 variants × 20 candidates | test env | ~1 N |
| Real-path check: 60 questions × 2 modes | production | ~5 N |
| Faithfulness: 15 answered questions (about 4 N each) | production | ~60 N |
| **Total** | | **~2,060 N** |

Requested cap: **2,200 N in total, at most 1,600 N in production and 600 N in the test environment.**

**Raised 2026-12-16 by the owner:** the test environment cap is now 850 N (total 2,450 N). The table above priced reranking at about 1 N for all offline runs; measured, one 20-chunk rerank costs 1.3–1.6 N (283 N per million input tokens, about 5,000 tokens), so the offline comparison needs about 260 N.

**Changed 2026-12-16 by the owner, after the first offline run cost 208.04 N (about 3.5 N per question):** the chunking comparison is vector-only for all three variants; the reranker is measured in production on the production chunking. Caps: test environment 870 N, production 1,690 N (total 2,560 N).

**Raised 2026-12-16 by the owner:** production to 1,830 N (total 2,700 N), to redo the 15 faithfulness answers after the first run's answers (about 108 N) were lost to a save-at-the-end bug.
- Production and the test environment share one 10,000 N daily Workers AI allocation.
- Production's ingest fits the 3,850 N key quota in one day.
- Every run is logged in `docs/integration-spend.md` or the report. Going past the cap needs a new yes.

## Left to the builder

- The exact recordings, within the corpus rules above. The owner approves the three before anything is ingested.
- Which 2-minute segment of each recording is cut for the WER comparison, chosen before any scoring.
- The aligner's algorithm and costs, and how a span counts as reliably aligned.
- File layout under `eval/`, and the scripts' command names.
- Question wording, within the rules above.
