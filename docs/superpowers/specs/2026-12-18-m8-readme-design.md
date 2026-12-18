# M8 design: README and architecture page

Date: 2026-12-18. Status: draft for the owner's approval.

## Intent

The project is a portfolio piece for senior backend roles. M8 writes its front page. An engineer opening the repository should be able to understand the work in about five minutes:
- the problem: audio question-answering on Cloudflare's Free plan, where every model call spends from a fixed daily Neuron allowance;
- the decisions that make it work;
- what was measured;
- where it falls short.

Deploying it themselves is not the goal (owner's choice: "Understand the work").

## Goals

- A root `README.md` that reads as a short case study: problem, design in brief, system overview diagram, measured results, limits, and a short "run it" section at the end.
- A `docs/architecture.md` with four more diagrams, each with a few lines of explanation:
  - ingest, step by step;
  - answering a question;
  - the budget's life cycle;
  - the code layout.
- All five diagrams are in Mermaid, which GitHub renders (owner's request).

## Non-goals

- A full deployment guide for a reader's own Cloudflare account.
- Changes to code, tests of behaviour, or new measurements. M8 spends no Neurons.

## Anti-goals

- **Any production-readiness claim, stated or implied.** This includes words like "robust", "scalable" or "production-grade" used about the project itself.
- **A diagram that shows something the code does not do,** or leaves out a step that matters to the budget.
- **A number without a source.** Each figure links to the measurement document it comes from.
- **The live API URL, a token, account ids or the owner's email** anywhere in the README or docs.

## Constraints

- Mermaid that GitHub renders: `flowchart`, `sequenceDiagram` and `stateDiagram-v2` only, with no theme directives or click handlers.
- Each diagram is checked against the code it depicts. The bindings come from `wrangler.jsonc`, the steps from `src/core/ingest.ts` and `src/core/ask.ts`, the ledger states from `src/core/ledger.ts`, and the layout from `src/`, `cli/`, `sim/`, `eval/` and `scripts/`.
- No new dependencies.

## Approaches

- **A. Everything in the README.** All five diagrams inline. One page holds everything, but it runs to several screens before the results.
- **B. A short README plus an architecture page.** The README keeps the overview diagram, the results and the limits; the other four diagrams go one click away. **Picked by the owner**, so the front page stays a five-minute read.

## Design

**`README.md`**, in this order:
1. **Title and a two-line summary.** What it is and the Free-plan constraint.
2. **The problem.** Why a Neuron budget makes this harder than a usual RAG pipeline: a hard daily cap, a 10 ms CPU limit per request, no ffmpeg in Workers.
3. **Design in brief.** Five or six bullets, each a decision with its reason. Examples: estimate-then-settle reservations in a single ledger Durable Object; ingest as a Workflow with idempotent steps; MP3 chunking by frame walking instead of decoding; a pure core with Cloudflare adapters; a simulator with planted bugs.
4. **System overview.** The flowchart, with a link to `docs/architecture.md`.
5. **Measured results.** A short table from M7, linking to `docs/m7-evaluation.md`:
   - WER 2.80%, and whisper vs turbo;
   - Recall@1 and MRR with and without the reranker, against chance;
   - faithfulness 12/1/1/1;
   - about 50 N per audio-minute and 8.5 N per answer;
   - dashboard drift −0.5%.

   It also links the earlier measurement documents (spike, simulator, M4–M6).
6. **Limits.** Taken from the M7 limitations and earlier milestones' findings:
   - a small, read-speech corpus;
   - thresholds fitted on the evaluation set;
   - the reranker cutoff off in production;
   - an answer's cost grows with corpus size;
   - ledger call time past 10 ms at 20,000 records (a local estimate);
   - a single tenant pool design.
7. **Run it.** The commands that need only Node (`pnpm install`, `pnpm test`, `pnpm sim`, `pnpm bench:ledger`), then one paragraph on what a deployment needs: the bindings and secrets, with a pointer to `wrangler.jsonc`.
8. **Repository map.** A few lines pointing to `src/core`, `src/adapters`, `cli`, `sim`, `eval`, `docs`, and the milestone design documents.

**`docs/architecture.md`:** one section per diagram.
1. **Ingest:** a sequence diagram covering:
   - CLI upload of chunks to R2;
   - job row in D1;
   - queue;
   - Workflow steps (transcribe, chunk, embed, index), each reserving with the ledger before the model call and settling after;
   - ready.
2. **Answering a question:** a sequence diagram covering:
   - hold;
   - embedding, with the cache;
   - Vectorize top-K;
   - rerank of the top 20;
   - relevance gate;
   - LLM answer with citations;
   - settle the hold, or "not found".
3. **The budget's life cycle:** a state diagram of a reservation and its attempts: reserved, attempted, committed, released or expired, with the crons that expire and reset.
4. **Code layout:** a flowchart of `src/core` (pure, property-tested) behind ports, `src/adapters` implementing them for Cloudflare, `src/worker.ts` wiring them, and `cli`, `sim`, `eval` and `scripts` around them.

**Checks** (a test, `test/docs.test.ts`):
- every relative link in the README and `docs/architecture.md` resolves to a file in the repository;
- neither file contains a `workers.dev` URL or a bearer token;
- both files contain the expected number of Mermaid blocks: one in the README, four in the architecture page.

## Left to the builder

- Exact wording, and how much detail each diagram shows. The rule: enough to follow the budget, no more.
- Which secondary figures go in the results table beyond those listed.

## Commit

One commit: `docs: M8 README and architecture diagrams`, on a branch `m8-readme`, merged to main only on the owner's yes.
