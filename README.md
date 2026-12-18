# whisper-rag

Ask questions of recorded speech and get answers that cite the second they came from. Transcription, search and answers run on Cloudflare's Free plan, where every model call is paid for from a fixed daily allowance of 10,000 Neurons. This project is about keeping to that allowance exactly, under retries and concurrency, and about measuring honestly what the result is worth.

It is a portfolio project, built in milestones (M0–M8) with a design document and measurements for each. It is not production software, and nothing here should be read as a claim that it is ready for real users.

## The problem

A retrieval pipeline over audio is ordinary. Three things about the Free plan make this one less so:

- **The money is a hard daily cap.** Workers AI bills in Neurons, and a day's 10,000 N is all there is. One hour of audio costs about 3,000 N to ingest, so a single large upload can use up the day. Retries, timeouts and two requests at once must never spend the same Neurons twice, or more than the day holds.
- **A request gets 10 ms of CPU.** Audio cannot be decoded or re-encoded in a Worker, and a Worker has no ffmpeg.
- **Model calls fail and get retried,** and a call that times out may still have run and been billed.

## Design in brief

- **Reserve before spending, settle after.** A job reserves its whole estimated cost before any transcription starts; a question holds just enough for its next call and grows the hold before spending more. Each model call is an attempt recorded against a hold: begun at its estimate, committed at what Workers AI reports. A call that never reports back is charged at its estimate, never at zero.
- **One ledger, in one Durable Object.** Every reservation goes through a single Durable Object, so there is no race to over-spend. Every operation carries an id and is safe to repeat. Ingest and questions draw from separate pools, and each API key has its own quota.
- **Cut audio on the client.** The CLI cuts audio into chunks with ffmpeg. The Worker only walks each chunk's MP3 frames to measure it and checks its SHA-256, which keeps each upload within the CPU limit.
- **Ingest as a Workflow with idempotent steps.** Each step stores its output in R2 under a deterministic key, and vectors have deterministic ids. A retried step reuses what an earlier try paid for, and a job is marked ready only once its vectors can be read back.
- **A pure core, with Cloudflare at the edges.** Ledger arithmetic, scheduling, chunking, pricing and the question path are plain TypeScript behind interfaces. Property tests and a deterministic simulator run them without Cloudflare.
- **Check the simulator by breaking the code on purpose.** It runs a week of uploads from three tenants with injected faults. Planted bugs (unstable vector ids, reused attempt ids, a bypassed ledger) must each be caught within 50 seeds.

## System overview

```mermaid
flowchart LR
    cli["CLI: cut with ffmpeg, upload, ask"] -->|HTTPS| api
    subgraph cf["Cloudflare Worker whisper-rag"]
        api["HTTP API"]
        queue["Queue and scheduling pass"]
        wf["Ingest Workflow"]
        ledger["Ledger Durable Object"]
        cron["Crons: midnight reset, 15-minute sweep"]
    end
    api --> r2[("R2: audio, words, chunks, vectors")]
    api --> d1[("D1: jobs, embedding cache")]
    api --> queue --> wf
    api -->|questions| ledger
    queue -->|reserve the job| ledger
    wf -->|attempts| ledger
    wf --> r2
    wf --> ai["Workers AI: whisper-large-v3-turbo, bge-base, bge-reranker, llama-3.1-8b"]
    api --> ai
    wf --> vec[("Vectorize")]
    api --> vec
    cron --> ledger
    cron --> queue
```

How a job is ingested, how a question is answered, how a hold moves through the ledger, and how the code is laid out: [docs/architecture.md](docs/architecture.md).

## What was measured

On 30 minutes of public-domain LibriVox recordings, against the deployed build ([docs/m7-evaluation.md](docs/m7-evaluation.md)):

| What | Result |
|---|---|
| Transcription, whole corpus | 2.80% WER with whisper-large-v3-turbo |
| Transcription, 6 minutes of segments | turbo 3.48% WER, whisper 8.76%, for 13% more Neurons |
| Finding the right passage, 50 questions | Recall@1 0.54 by vector search, 0.62 with the reranker; MRR 0.700 and 0.735 (random ranking: 0.04 and 0.15) |
| Three ways of chunking | none clearly better; sentence chunks best by Recall@5 (0.94) |
| Do answers match what they cite? | of 15 answers checked: 12 supported, 1 partly, 1 not, 1 wrongly "not found" |
| Ingest cost | 50.36 N per audio-minute; the server's estimate runs about 35% high |
| Cost of an answer | 8.49 N on average, over four recordings |
| Ledger vs the Workers AI dashboard | the dashboard is 0.5% below the ledger's records |

Earlier milestones measured the parts:
- [the feasibility spike](docs/spike.md): Whisper from a Workflow step, its CPU, its response shapes;
- [the simulator](docs/sim-results.md): 150 seeds with faults and no invariant violations;
- [the first deployed ingest](docs/m4-measurements.md);
- [about 2,000 requests from 300 parallel jobs against the deployed ledger](docs/m5-measurements.md), with no violations;
- [questions with citations](docs/m6-measurements.md).

Every Cloudflare limit, rate and response shape the code relies on is recorded with its source and the date it was checked, in [config/limits.ts](config/limits.ts).

## Limits

- **A small corpus of read speech.** It is 30 minutes from four readers, in English, read from prepared text; only one reader's accent is known. Spontaneous speech, crosstalk and noisy recordings are untested.
- **The relevance cutoffs are not tuned.** The cutoffs the evaluation suggests were fitted on the same 60 questions they were scored on. Production's reranker cutoff is still off, so in the default mode no off-topic question is stopped before its answer is paid for.
- **Answers get dearer as the corpus grows.** Every question reranks 20 chunks.
- **The ledger slows as it fills.** In a local benchmark, calls that change it take 20–37 ms at 20,000 open records, past the 10 ms CPU limit. The deployed Durable Object does not report its CPU time, so the deployed figure is unknown ([eval/results/ledger-20k.json](eval/results/ledger-20k.json)).
- **One Durable Object holds the whole budget.** That keeps it exact, and also makes it the one place every request must pass through.
- **Estimates are conservative by design.** A hold is larger than the spend, about 7 times for an answer in M6, so fewer jobs and questions are admitted than the day could pay for.

## Run it

Most of the project runs with Node 22 and pnpm alone, without a Cloudflare account and without spending Neurons:

```sh
pnpm install
pnpm typecheck
pnpm test             # unit, property and simulator tests
pnpm sim              # one simulated week; see sim/cli.ts for options
pnpm bench:ledger     # ledger call time by number of open records
```

Deploying needs a Cloudflare account with Workers AI, R2, D1, Vectorize, Queues, Workflows and a Durable Object. The bindings are in [wrangler.jsonc](wrangler.jsonc), and the D1 schema in [migrations/](migrations/). API keys are a Wrangler secret, `API_KEYS`. `pnpm test:integration` runs against a separate test Worker and spends real Neurons.

## Repository map

| Path | What it holds |
|---|---|
| [src/core/](src/core/) | Pure logic: ledger, admission, ingest, question path, pricing, chunking, MP3 frames |
| [src/adapters/](src/adapters/) | The same interfaces on D1, R2, Vectorize, Workers AI, Workflows and the Durable Object |
| [src/worker.ts](src/worker.ts) | The deployed Worker: HTTP API, queue consumer, crons, Workflow, ledger |
| [cli/](cli/) | Cut, upload and ingest audio; ask questions |
| [sim/](sim/) | The deterministic simulator and fuzzer |
| [eval/](eval/) | The M7 evaluation: corpus, alignment, questions, scoring |
| [test/](test/) | Unit, property, simulator, integration and concurrency tests |
| [docs/](docs/) | Measurements for each milestone, and [the design and plan for each](docs/superpowers/) |
