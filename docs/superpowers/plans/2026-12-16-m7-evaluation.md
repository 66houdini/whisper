# M7 Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Measure transcription accuracy, retrieval quality, chunking alternatives, answer faithfulness and real cost on 30 minutes of public-domain speech, and report them in `docs/m7-evaluation.md`.

**Architecture:**
- Evaluation code lives in `eval/`, as tested pure functions plus scripts. Production code does not change.
- Stored transcripts are read from production R2 with Wrangler.
- Offline scoring uses the test environment's Worker for embeddings, reranking and the whisper comparison.
- One real-path check and the faithfulness answers go through production `/v1/ask`.

**Tech Stack:** TypeScript (strict), tsx, vitest, fast-check, wrangler, ffmpeg. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-16-m7-evaluation-design.md` (approved 2026-12-16)

## Global Constraints

- **No new dependencies.** Production code (`src/`) does not change. Evaluation code is in `eval/`.
- **Tests first** for every pure function in `eval/lib`; tests live in `test/eval/`.
- **Spend cap: 2,200 N in total, at most 1,600 N in production and 600 N in the test environment** (approved 2026-12-16).
  - Log every run in `docs/integration-spend.md` (test environment) or `eval/results/spend.json` (production).
  - Stop before any step that would pass the cap.
- **Never read or print `.whisper.json`.** Scripts load it at runtime, as `cli/whisper.ts` does.
- **Fix before scoring.** The corpus, the WER segments and the questions are committed before any scoring script runs. The report cites that commit.
- **Audio is not committed** (`spike/audio/` is git-ignored). Book texts, aligned references, questions and results are committed as JSON or text.
- **Make no production-readiness claims.**
- **Commits** each name M7 and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Branch:** `m7-eval`, cut from `main`. Ask the owner before merging to `main`.
- **Owner stops:** Tasks 1, 5, 6 and 9 each end with a review only the owner can do. Wait for it.

## Review Focus

1. **The reader departs from the book** (a skipped line, a repeated phrase, a footnote read aloud). The aligner must leave those words unmatched, not drag timestamps across them. Test: `alignWords: a skipped sentence and an inserted phrase stay unmatched and timestamps stay monotonic` (Task 2).
2. **Numbers and punctuation** ("1st", "Chapter IV", "don't", em dashes). Both sides normalise the same way, so they don't count as errors. Test: `normaliseWords: digits, ordinals, apostrophes and dashes` (Task 2).
3. **An answer span whose midpoint falls in a gap between two chunks**, such as a time window boundary. The relevant chunk is still exactly one: the nearest by start time. Test: `relevantChunk: a midpoint on a boundary or in a gap picks exactly one chunk` (Task 2).
4. **A question whose answer the alignment could not place reliably.** It must be refused at validation, not silently scored. Test: `questions validator: a span outside reliable alignment is rejected` (Task 6).
5. **Production holds audio other than the corpus when the real-path check runs.** The check refuses to run. Test: `real-path check refuses when production jobs differ from the corpus` (Task 9).

---

### Task 1: Corpus selection (owner stop)

**Files:**
- Create: `eval/corpus.json`, `eval/fetch.ts`, `test/eval/corpus.test.ts`
- Modify: `tsconfig.node.json` (add `"eval"` to `include`), `package.json` (add a script: `"eval": "tsx eval/cli.ts"`)

**Interfaces:**
- Produces: `eval/corpus.json`, an array of
  `CorpusItem { id: string; title: string; reader: string; accent: string; quality: string; audioUrl: string; audioSha256: string; seconds: number; textUrl: string; textStart: string; textEnd: string; licence: string; jobId: string | null }`.
  - The fourth item is the existing *Art of War* clip: id `aow`, jobId `j_5297e78c770771e9f6281e2d19270df6`, audio cut from seconds 30–150.
- Produces: `pnpm eval fetch`, which downloads each item's audio to `spike/audio/eval/<id>.mp3`. It checks the SHA-256, and writes the book section between `textStart` and `textEnd` to `eval/texts/<id>.txt`.

- [ ] **Step 1: Write the failing test** `corpus.json: three new recordings plus aow, distinct readers, 8–11 minutes each, 30 minutes or more in all, valid hashes and public-domain licences`.
- [ ] **Step 2: Run.** `pnpm exec vitest run test/eval/corpus.test.ts`. Expected: FAIL (no file).
- [ ] **Step 3: Find candidates and fill `corpus.json`.**
  - Use the archive.org advanced search and metadata API for LibriVox items.
  - Each pick is one section of 8–11 minutes, of a book on Project Gutenberg, by a different reader. The aim: one American English, one British English, and one non-native or noticeably poorer recording.
  - Note each reader's accent and the recording quality as stated on the LibriVox page or heard. Never guess.
  - Leave `audioSha256` empty until the owner approves the downloads.
- [ ] **Step 4: Owner stop.** Show the three picks: title, reader, accent, length, source pages, and each file's name and size. Ask for approval of the picks **and** of the downloads. Wait.
- [ ] **Step 5: Implement `eval/fetch.ts`.** Run `pnpm eval fetch`, record the SHA-256s, and run the test. Expected: PASS.
- [ ] **Step 6: Commit** `feat(eval): M7 corpus of three LibriVox recordings plus the Art of War clip`.

### Task 2: Evaluation functions

**Files:**
- Create: `eval/lib/normalise.ts`, `eval/lib/wer.ts`, `eval/lib/align.ts`, `eval/lib/chunkers.ts`, `eval/lib/metrics.ts`
- Test: `test/eval/lib.test.ts`

**Interfaces:**
- Produces:
  - `normaliseWords(text: string): string[]`
    - lowercase;
    - strips punctuation, keeping apostrophes inside words ("don't");
    - splits on dashes;
    - writes integers 0–9999 as words; ordinals "1st"–"99th" become words.
  - `wer(ref: string[], hyp: string[]): { wer: number; substitutions: number; deletions: number; insertions: number; refWords: number }`. This is Levenshtein over words; `wer = (S + D + I) / refWords`.
  - `alignWords(book: string[], spoken: Word[]): AlignedWord[]`, where `AlignedWord { word: string; start: number | null; end: number | null; matched: boolean }`.
    - It aligns normalised book words against normalised spoken words (edit-distance alignment with traceback).
    - Each book word takes its matched spoken word's times.
  - `reliableSpans(aligned: AlignedWord[], minRun = 5): { from: number; to: number; startSec: number; endSec: number }[]`: runs of at least `minRun` consecutive matched words, as book-word indices and seconds.
  - `chunkFixedTokens(words: Word[], maxTokens = 300, tokensPerWord = 1.4): RetrievalChunk[]`
  - `chunkTimeWindows(words: Word[], windowSec = 60): RetrievalChunk[]`
  - The production variant is `chunkTranscript` from `src/core/chunking.ts`, unchanged.
  - `relevantChunk(chunks: RetrievalChunk[], spanStartSec: number, spanEndSec: number): number`: the index of the chunk containing the span's midpoint, else the nearest chunk by start time.
  - `rankOf(rankedIds: number[], relevant: number): number | null` (1-based)
  - `recallAt(ranks: (number | null)[], k: number): number`
  - `mrr(ranks: (number | null)[]): number`
  - `chanceRecallAt(n: number, k: number): number` (`min(k, n) / n`)
  - `chanceMrr(n: number): number` (`H_n / n`)

- [ ] **Step 1: Write the failing tests:**
  - `normaliseWords: digits, ordinals, apostrophes and dashes`: `"Chapter 4 — the 1st of 20 men; don't"` gives `["chapter","four","the","first","of","twenty","men","don't"]`.
  - `wer: identical is 0; one substitution in 4 is 0.25; empty hypothesis is 1`.
  - `alignWords: identical text matches every word with its time`.
  - `alignWords: a skipped sentence and an inserted phrase stay unmatched and timestamps stay monotonic` (property: for random book text with random deletions and insertions on the spoken side, matched start times never decrease).
  - `reliableSpans: runs shorter than minRun are dropped`.
  - `chunkers: every word lands in exactly one chunk, in order; no fixed-token chunk exceeds 300 tokens; no time window spans more than 60 s` (property, over random word streams).
  - `relevantChunk: a midpoint on a boundary or in a gap picks exactly one chunk`.
  - `metrics: recallAt and mrr on hand-computed ranks; chanceRecallAt(20, 3) = 0.15; chanceMrr(1) = 1`.
- [ ] **Step 2: Run.** `pnpm exec vitest run test/eval/lib.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the five files. Number words up to 9999 and ordinals up to 99th are enough; anything else stays as digits, and both sides are treated alike.
- [ ] **Step 4: Run.** `pnpm typecheck && pnpm exec vitest run test/eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(eval): WER, word alignment, chunking variants and retrieval metrics, tested (M7)`.

### Task 3: Test-environment routes for embeddings, reranking and either Whisper model

**Files:**
- Modify: `test/integration/worker.ts`, `test/integration/adapters.it.test.ts`
- Create: `eval/it-session.ts`

**Interfaces:**
- Produces routes in the integration Worker, all through the run's spend guard:
  - `POST /model/embed-vectors {texts}` returns `{ vectors: number[][]; inputTokens: number }`.
  - `POST /model/rerank` already exists.
  - `POST /model/transcribe-as {audioKey, model, durationSec}`, where `model` is `@cf/openai/whisper` or `@cf/openai/whisper-large-v3-turbo`. It returns `{ words: Word[]; neurons: number }`. The model is chosen per request.
- Produces `eval/it-session.ts`:
  - `startItSession(realCapN: number): Promise<{ call: <T>(path: string, body?: unknown) => Promise<T>; putAudio(key: string, bytes: Uint8Array): Promise<void>; spend(): Promise<{ estimatedN: number; reportedN: number }>; stop(): Promise<void> }>`.
  - It starts `wrangler dev -c wrangler.integration.jsonc` as `test/integration/setup.ts` does, and opens a run with the cap.

- [ ] **Step 1: Write the failing integration tests** (about 0.2 N):
  - `embed-vectors returns 768-dimension vectors for two texts`;
  - `transcribe-as runs the named model on a stored 10 s cut and refuses any other model id`.
- [ ] **Step 2: Run.** `pnpm test:integration test/integration/adapters.it.test.ts -t "embed-vectors|transcribe-as"`. Expected: FAIL.
- [ ] **Step 3: Implement** the routes and `eval/it-session.ts`. For `transcribe-as`, build a `WorkersAiModelClient` with that model as `transcribe`; the guard prices it with `costMn` for that model.
- [ ] **Step 4: Run** the same command. Expected: PASS. Log the spend in `docs/integration-spend.md`.
- [ ] **Step 5: Commit** `test(eval): integration routes for embeddings and either Whisper model (M7)`.

### Task 4: Ingest the corpus in production and pull the transcripts (up to ~1,500 N)

**Files:**
- Create: `eval/ingest.ts`, `eval/pull-words.ts`, `eval/data/ingest.json`, `eval/data/words/<id>.json`
- Modify: `eval/corpus.json` (fill `jobId`), `eval/cli.ts`

**Interfaces:**
- Produces:
  - `pnpm eval ingest <id>`:
    - reads `/v1/budget`;
    - runs `ingestFile` from `cli/whisper.ts`;
    - polls `GET /v1/jobs/:id` every 15 s until ready, failed or rejected;
    - reads `/v1/budget` again.

    It appends `{ id, jobId, seconds, estimateN, committedBeforeN, committedAfterN, spentN, readyAfterSec, day }` to `eval/data/ingest.json`. It refuses to start if another reservation is open, or if the day's committed spend plus this file's estimate would pass the production cap.
  - `pnpm eval pull-words` runs `wrangler r2 object get whisper-rag/words/_cf_openai_whisper-large-v3-turbo/<jobId> --remote --file eval/data/words/<id>.json` for each item, `aow` included, and validates each file as `Word[]`.

- [ ] **Step 1: Write the failing test** `ingest.json entries are consistent: spentN = after − before, and the total stays under 1,600 N` (in `test/eval/data.test.ts`; skipped while the file is absent).
- [ ] **Step 2: Implement** `eval/ingest.ts` and `eval/pull-words.ts`.
- [ ] **Step 3: Ingest the three recordings one at a time.** Stop if any single file's spend exceeds 600 N.
- [ ] **Step 4: Pull the words.** Run `pnpm exec vitest run test/eval`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(eval): corpus ingested in production; transcripts pulled (M7)`.

### Task 5: Alignment, turbo WER, and the WER segments (owner stop)

**Files:**
- Create: `eval/align.ts`, `eval/data/aligned/<id>.json`, `eval/data/segments/<id>.ref.txt`, `eval/results/wer-turbo.json`

**Interfaces:**
- Produces:
  - `pnpm eval align` writes `aligned/<id>.json` (`AlignedWord[]` plus `reliableSpans`) for each item, and the share of book words matched.
  - Turbo WER over the whole corpus, file by file, computed only inside reliable spans, with the share of audio covered. Written to `wer-turbo.json`.
  - **WER segments, fixed by this plan:** seconds 180–300 of each of the three new recordings, 6 minutes in all. Each reference is the aligned book text for that time range, written to `segments/<id>.ref.txt` for the owner to correct.

- [ ] **Step 1: Run** `pnpm eval align`. Read the matched shares. If any file matches under 80%, stop and report it: the reader departed from the book too much to use it.
- [ ] **Step 2: Owner stop.** Ask the owner to listen to the three 2-minute segments and correct each `ref.txt` to what the reader actually said. Wait.
- [ ] **Step 3: Commit** `feat(eval): aligned references and owner-corrected WER segments (M7)`.

### Task 6: Questions, frozen before scoring (owner stop)

**Files:**
- Create: `eval/data/questions.json`, `eval/questions.ts` (validator), `test/eval/questions.test.ts`

**Interfaces:**
- Produces `questions.json`, an array of
  `Question { id: string; item: string | null; kind: "answerable" | "offtopic" | "nearmiss"; question: string; answer: string | null; quote: string | null; spanStartSec: number | null; spanEndSec: number | null }`.
  - For an answerable question, `quote` is a verbatim run of book text, and the span comes from its aligned words.

- [ ] **Step 1: Write the failing tests:**
  - `questions: 50 answerable (at least 8 per item, aow included), 5 offtopic, 5 nearmiss, ids unique`;
  - `questions validator: a span outside reliable alignment is rejected`;
  - `every answerable quote occurs in its item's book text and its span comes from the alignment`.
- [ ] **Step 2: Draft the 60 questions** from the book texts, following the design's rules. Near-miss questions are on the same book or subject, about facts these sections never state.
- [ ] **Step 3: Run** `pnpm exec vitest run test/eval/questions.test.ts`. Expected: PASS.
- [ ] **Step 4: Owner stop.** Ask the owner to review at least 15 questions (a mix of all kinds), and fix or drop any. Wait.
- [ ] **Step 5: Commit** `feat(eval): 60 questions frozen before scoring (M7)`. Record this commit's hash: the report cites it.

### Task 7: Whisper vs turbo on the WER segments (test env, up to ~550 N)

**Files:**
- Create: `eval/wer-compare.ts`, `eval/results/wer-compare.json`

**Interfaces:**
- Consumes: `startItSession`, `/audio/…`, `/model/transcribe-as` (Task 3); `wer` and `normaliseWords` (Task 2); `segments/<id>.ref.txt` (Task 5).
- Produces `wer-compare.json`:
  `{ item, model, wer, substitutions, deletions, insertions, refWords, neurons }[]`, plus per-model totals.

- [ ] **Step 1: Implement.**
  - Cut each segment with ffmpeg (`-ss 180 -t 120 -ac 1 -ar 16000 -b:a 32k`).
  - Upload it under `it/<runId>/eval/<id>.mp3`.
  - Transcribe it with both models in a session capped at 600 N, and score it against the corrected reference.
- [ ] **Step 2: Run** `pnpm eval wer-compare`. Expected: six results, reported spend ≤ 600 N, logged in `docs/integration-spend.md`.
- [ ] **Step 3: Commit** `feat(eval): whisper vs turbo WER on owner-corrected segments (M7)`.

### Task 8: Offline retrieval, the chunking comparison and thresholds (test env, a few N)

**Files:**
- Create: `eval/retrieval.ts`, `eval/results/retrieval-offline.json`, `eval/results/thresholds.json`

**Interfaces:**
- Consumes: the three chunkers and the metrics (Task 2); `/model/embed-vectors` and `/model/rerank` (Task 3); `questions.json`; `words/<id>.json`.
- Produces, for each variant (`sentence`, `tokens`, `time`) and each mode (`vector`, `rerank`):
  `{ chunks, meanChunkSec, recall1, recall3, recall5, mrr, chanceRecall1, chanceRecall3, chanceMrr }`.
  - Ranking is cosine over the whole corpus's chunks. `rerank` reranks the top 20.
  - The relevant chunk comes from `relevantChunk`.
- Produces `thresholds.json`, per variant and mode:
  - the best score of each question, by kind;
  - for every candidate threshold, the answerable questions lost and the off-topic and near-miss questions caught;
  - a recommended value, flagged as fitted on these questions.

- [ ] **Step 1: Write the failing test** `retrieval scoring: a fixture of 3 chunks and 2 questions gives the hand-computed ranks` (in `test/eval/retrieval.test.ts`, with the embeddings and reranker stubbed).
- [ ] **Step 2: Implement** `eval/retrieval.ts`, with the scoring separate from the session I/O so the test can stub it.
- [ ] **Step 3: Run** the test (PASS), then `pnpm eval retrieval`. Expected: both result files written, spend under 10 N, logged.
- [ ] **Step 4: Commit** `feat(eval): offline chunking comparison and threshold analysis (M7)`.

### Task 9: Real-path check and faithfulness in production (up to ~70 N; owner stop)

**Files:**
- Create: `eval/real-path.ts`, `eval/results/retrieval-deployed.json`, `eval/results/faithfulness.json`, `test/eval/real-path.test.ts`

**Interfaces:**
- Consumes: `askCommand`'s request shape (`cli/whisper.ts`); `relevantChunk` (production chunks are recomputed with `chunkTranscript` and matched to returned chunks by `startSec` and `endSec`).
- Produces:
  - `retrieval-deployed.json`: the same metrics as Task 8, for the `sentence` variant, from production `/v1/ask` with `mode: "retrieve"` and `topK: 10`, with and without the reranker.
  - `faithfulness.json`: for 15 answerable questions (the first three of each item by id, plus three more from the largest item), the answer and its citations. Each citation has a label (`supported` | `partial` | `unsupported`) and the supporting quote.

- [ ] **Step 1: Write the failing test** `real-path check refuses when production jobs differ from the corpus`. The job list is injected; the D1 read is behind a function.
- [ ] **Step 2: Implement.**
  - Before scoring, `wrangler d1 execute whisper-rag --remote --command "SELECT id, api_key, state FROM jobs"` must list exactly the four corpus jobs, all ready.
  - Then run the 60 retrieve questions twice, and the 15 answers.
- [ ] **Step 3: Run** `pnpm eval real-path`. Expected: production spend ≤ 80 N.
- [ ] **Step 4: Label faithfulness.** Read each answer against its cited chunk text; write the label and quote.
- [ ] **Step 5: Owner stop.** The owner reviews the labels. Wait.
- [ ] **Step 6: Commit** `feat(eval): deployed retrieval check and faithfulness labels (M7)`.

### Task 10: Cost, ledger at question volume, and the report

**Files:**
- Create: `docs/m7-evaluation.md`, `eval/results/cost.json`, `eval/results/ledger-20k.json`
- Modify: `scripts/ledger-bench.ts` (add a `--records` argument), `docs/integration-spend.md`, `config/limits.ts`

**Interfaces:**
- Consumes every result file.
- Produces the report. Its sections:
  1. corpus (sources, readers, licences, the frozen commit);
  2. method;
  3. WER (whole-corpus turbo; whisper vs turbo on segments);
  4. retrieval (the variants × modes table with chance baselines, chunk counts and lengths; offline vs deployed for `sentence`);
  5. thresholds (marked as fitted on the same questions);
  6. faithfulness;
  7. cost (N per audio-minute, per file and per question; estimate vs real; estimate vs dashboard per day; hold vs spend for answers);
  8. ledger call time at 20,000 records;
  9. limitations: corpus size, one language, readers reading prepared text rather than spontaneous speech, thresholds fitted on the evaluation set, the gaps M6 left.

- [ ] **Step 1: Run** `pnpm bench:ledger --records 20000`. Write `ledger-20k.json`.
- [ ] **Step 2: Owner stop for the dashboard.** Ask the owner for the Workers AI dashboard's Neurons for each day M7 spent. Wait. Then compute the drift.
- [ ] **Step 3: Write** `docs/m7-evaluation.md` and the dated `config/limits.ts` entries for the per-minute and per-question costs.
- [ ] **Step 4: Run** `pnpm typecheck && pnpm test`. Expected: all pass. Commit `docs: M7 evaluation report`.

### Task 11: Whole-branch review

- [ ] **Step 1:** Run `review-package` over `main..HEAD`. Dispatch a fresh reviewer on the most capable model, with no network, and with the Review Focus above. Ask it also to check that no number in the report lacks a result file behind it.
- [ ] **Step 2:** Fix Critical and Important findings test-first; ledger the Minor ones.
- [ ] **Step 3:** Run `pnpm typecheck && pnpm test`. Merge to `main` only on the owner's yes.
