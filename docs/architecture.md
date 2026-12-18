# Architecture

Four diagrams of how the pipeline works, for readers of the [README](../README.md) who want more than the overview. Each one is drawn from the code it names. Where a diagram and the code disagree, the code is right.

All amounts are Neurons (N), Workers AI's billing unit. The ledger keeps them in thousandths (mN) so that small calls do not round to zero.

## 1. Ingest

Audio arrives already cut into chunks. The CLI cuts it with ffmpeg on the user's machine ([`cli/whisper.ts`](../cli/whisper.ts)), because a Worker has no ffmpeg and 10 ms of CPU per request. The Worker only walks each chunk's MP3 frames to measure its length, and checks its SHA-256. Nothing is transcribed until the scheduler has reserved the job's whole estimated cost. Inside the Workflow, each paid model call is a ledger *attempt* against that reservation: begun with its estimate, committed with what Workers AI reported. Steps are named and idempotent, so a retried step reuses what an earlier try stored in R2 instead of paying again ([`src/core/ingest.ts`](../src/core/ingest.ts), [`src/core/admission.ts`](../src/core/admission.ts)).

```mermaid
sequenceDiagram
    autonumber
    participant CLI
    participant API as Worker API
    participant R2
    participant D1 as D1 jobs
    participant Q as Queue
    participant L as Ledger DO
    participant WF as Ingest Workflow
    participant AI as Workers AI
    participant V as Vectorize

    CLI->>API: PUT /v1/audio/{hash}/{index} per chunk, with its SHA-256
    API->>R2: store the chunk once the hash matches
    CLI->>API: POST /v1/ingest
    API->>D1: job row, state queued
    API->>Q: message with the job id
    Q->>API: queue consumer runs a scheduling pass
    API->>L: reserve the job's whole estimate (ingest pool, per-key quota)
    alt reservation refused
        API->>D1: state deferred, considered again at the next UTC reset
    else reserved
        API->>D1: state running
        API->>WF: start the instance
        WF->>L: plan: confirm the reservation (an idempotent replay)
        loop each audio chunk: transcribe:i
            WF->>L: begin attempt at the estimate
            WF->>AI: whisper-large-v3-turbo
            WF->>R2: store the words
            WF->>L: commit the reported Neurons
        end
        WF->>R2: assemble, then chunk at sentence boundaries
        loop each batch of 100 chunks: embed:b
            WF->>L: begin attempt
            WF->>AI: bge-base-en-v1.5 embeddings
            WF->>R2: store the vectors
            WF->>L: commit
        end
        loop each batch of 600 vectors: upsert:b, verify:b
            WF->>V: upsert with deterministic ids
            WF->>V: verify the batch is readable
        end
        WF->>D1: finalize, state ready
        WF->>L: release what the reservation did not spend
    end
```

If a step fails for good, the `fail` step marks the job failed and `release` still returns the unspent hold. The 15-minute sweep restarts running jobs whose Workflow has stopped.

## 2. Answering a question

A question holds only what its first call needs, the embedding, and grows the hold to a byte bound of the chunks it found before it spends anything more. The relevance gate comes before the answer, so a question with nothing relevant does not pay for the language model ([`src/core/ask.ts`](../src/core/ask.ts)).

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant API as Worker API
    participant L as Ledger DO
    participant D1 as D1 cache and jobs
    participant AI as Workers AI
    participant V as Vectorize

    C->>API: POST /v1/ask
    API->>L: reserve a hold for the embedding (query pool)
    API->>D1: cached embedding of this question?
    opt cache miss
        API->>L: begin attempt
        API->>AI: bge-base-en-v1.5
        API->>L: commit
        API->>D1: store the embedding
    end
    API->>V: query the key's vectors
    API->>D1: keep only chunks of the key's ready jobs
    API->>L: extend the hold to the found chunks' byte bound
    opt reranker on (the default)
        API->>L: begin attempt
        API->>AI: bge-reranker-base over the top 20
        API->>L: commit
    end
    alt top score under the gate
        API-->>C: not found, no answer paid for
    else retrieve mode
        API-->>C: the top chunks with scores
    else answer mode
        API->>L: begin attempt
        API->>AI: llama-3.1-8b-instruct with numbered excerpts
        API->>L: commit
        API-->>C: answer with citations (recording, start and end seconds)
    end
    API->>L: release the rest of the hold
```

The model can also say the answer is not in the excerpts. That answer is still paid for, and is returned as "not found".

## 3. The budget's life cycle

Everything that spends goes through one Durable Object, the ledger, so two requests can never both spend the same Neurons. A *reservation* holds Neurons for a job or a question. Each model call is an *attempt* that earmarks part of that hold. Every operation carries an id and can be repeated safely ([`src/core/ledger-math.ts`](../src/core/ledger-math.ts), [`src/core/ledger.ts`](../src/core/ledger.ts)).

```mermaid
stateDiagram-v2
    state "Reservation" as Res {
        [*] --> Open: reserve (refused if the pool or the key's quota cannot cover it)
        Open --> Open: extend, or begin an attempt within the hold
        Open --> Released: release, returning what was not spent
        Released --> [*]
    }
    state "Attempt" as Att {
        [*] --> AttemptOpen: begin attempt, at its estimate
        AttemptOpen --> Committed: commit the reported Neurons
        AttemptOpen --> Presumed: 15-minute sweep, no answer within the timeout
        Presumed --> Committed: a late commit adds only what exceeds the estimate
        Committed --> [*]
    }
```

- **Presumed spent.** An attempt that never reports back is charged at its estimate, never at zero, because the call may have run.
- **The day.** The ledger rolls to a new UTC day on its first operation after midnight, and today's allowance starts again. The midnight cron then runs a scheduling pass for deferred jobs.
- **Two pools.** Ingest and questions draw from separate pools, so a backlog of audio cannot stop questions being answered. Each API key also has its own quota.

## 4. Code layout

The rules live in `src/core` as plain TypeScript with no Cloudflare imports, behind interfaces in [`src/core/ports.ts`](../src/core/ports.ts). `src/adapters` implements those interfaces on Cloudflare's services, and [`src/worker.ts`](../src/worker.ts) wires them together. The simulator and most tests run the same core against in-memory fakes.

```mermaid
flowchart TB
    subgraph worker["src/worker.ts: HTTP, queue, crons, Workflow, ledger DO"]
        direction TB
        adapters["src/adapters: D1, R2, Vectorize, Workers AI, Workflows, ledger store"]
        core["src/core: ingest, ask, admission, ledger math, pricing, chunking, MP3 frames"]
        ports["src/core/ports.ts: interfaces"]
        adapters -->|implements| ports
        core -->|depends only on| ports
    end
    cli["cli/: split MP3, upload, ingest, ask"] -->|HTTPS| worker
    sim["sim/: deterministic simulator, planted bugs, fuzzer"] -->|in-memory fakes| core
    tests["test/: unit and property tests, integration tests"] --> core
    tests -->|integration Worker| adapters
    eval["eval/: M7 evaluation scripts"] -->|HTTPS| worker
    eval -->|test Worker| adapters
    scripts["scripts/: ledger benchmark, deployed concurrency run"] -->|ledger store| adapters
    scripts -->|HTTPS| worker
    config["config/limits.ts: dated Cloudflare facts"] --> core
```
