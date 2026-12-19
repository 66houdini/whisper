/**
 * Cloudflare Free-plan limits, Neuron rates and model facts this project relies on.
 *
 * Every entry records where it was read and when. Nothing here is guessed:
 * a value that could not be confirmed is marked "unverified" with a note,
 * and a value that disagrees with the project spec is marked "conflict".
 * Re-check against the source URL before relying on an old entry.
 */

export type FactStatus = "verified" | "unverified" | "conflict";

export interface Fact<T extends number | string | boolean> {
  value: T;
  unit: string;
  sourceUrl: string;
  checkedOn: string;
  status: FactStatus;
  note?: string;
}

const CHECKED = "2026-11-13";
const DOCS = "https://developers.cloudflare.com";

const SRC = {
  workers: `${DOCS}/workers/platform/limits/`,
  aiPricing: `${DOCS}/workers-ai/platform/pricing/`,
  aiLimits: `${DOCS}/workers-ai/platform/limits/`,
  jsonMode: `${DOCS}/workers-ai/features/json-mode/`,
  workflows: `${DOCS}/workflows/reference/limits/`,
  queuesPricing: `${DOCS}/queues/platform/pricing/`,
  queuesLimits: `${DOCS}/queues/platform/limits/`,
  vectorizePricing: `${DOCS}/vectorize/platform/pricing/`,
  vectorizeLimits: `${DOCS}/vectorize/platform/limits/`,
  vectorizeInsert: `${DOCS}/vectorize/best-practices/insert-vectors/`,
  doPricing: `${DOCS}/durable-objects/platform/pricing/`,
  doLimits: `${DOCS}/durable-objects/platform/limits/`,
  r2Pricing: `${DOCS}/r2/pricing/`,
  r2Start: `${DOCS}/r2/get-started/`,
  whisper: `${DOCS}/workers-ai/models/whisper/`,
  whisperTurbo: `${DOCS}/workers-ai/models/whisper-large-v3-turbo/`,
  bgeBase: `${DOCS}/workers-ai/models/bge-base-en-v1.5/`,
  reranker: `${DOCS}/workers-ai/models/bge-reranker-base/`,
  vectorizeClient: `${DOCS}/vectorize/reference/client-api/`,
  vectorizeFilter: `${DOCS}/vectorize/reference/metadata-filtering/`,
  webCrypto: `${DOCS}/workers/runtime-apis/web-crypto/`,
  d1Limits: `${DOCS}/d1/platform/limits/`,
  d1Pricing: `${DOCS}/d1/platform/pricing/`,
  workflowsApi: `${DOCS}/workflows/build/workers-api/`,
  workflowsRetry: `${DOCS}/workflows/build/sleeping-and-retrying/`,
} as const;

/** Facts checked for M3 carry their own date. */
function okOn<T extends number | string | boolean>(checkedOn: string, value: T, unit: string, sourceUrl: string, note?: string): Fact<T> {
  return note === undefined ? { value, unit, sourceUrl, checkedOn, status: "verified" } : { value, unit, sourceUrl, checkedOn, status: "verified", note };
}
const M3 = "2026-12-01";

function ok<T extends number | string | boolean>(value: T, unit: string, sourceUrl: string, note?: string): Fact<T> {
  return note === undefined
    ? { value, unit, sourceUrl, checkedOn: CHECKED, status: "verified" }
    : { value, unit, sourceUrl, checkedOn: CHECKED, status: "verified", note };
}

function flagged<T extends number | string | boolean>(
  status: "unverified" | "conflict",
  value: T,
  unit: string,
  sourceUrl: string,
  note: string,
): Fact<T> {
  return { value, unit, sourceUrl, checkedOn: CHECKED, status, note };
}

export const MODELS = {
  whisper: "@cf/openai/whisper",
  whisperTurbo: "@cf/openai/whisper-large-v3-turbo",
  llm: "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
  embed: "@cf/baai/bge-base-en-v1.5",
  rerank: "@cf/baai/bge-reranker-base",
} as const;

export const LIMITS: Readonly<Record<string, Fact<number | string | boolean>>> = {
  // Workers (Free)
  "workers.cpuMsPerRequest": ok(
    10,
    "ms",
    SRC.workers,
    "Also 10 ms per Cron Trigger invocation. Not enforced per invocation in the M0 spike (22-413 ms completed); budget to 10 ms anyway.",
  ),
  "workers.subrequestsPerInvocation": ok(50, "subrequests", SRC.workers),
  "workers.requestsPerDay": ok(100_000, "requests/day", SRC.workers, "Resets at midnight UTC."),
  "workers.memoryMb": ok(128, "MB per isolate", SRC.workers),
  "workers.cronTriggersPerAccount": ok(5, "triggers", SRC.workers),
  "workers.requestBodyMaxMb": ok(100, "MB", SRC.workers, "Set by the zone's Cloudflare plan (Free), not the Workers plan."),

  // Workers AI
  "workersAi.neuronsPerDay": ok(10_000, "neurons/day", SRC.aiPricing, "Shared across all models."),
  "workersAi.resetUtc": ok("00:00", "UTC time of day", SRC.aiPricing),
  "workersAi.asrRequestsPerMinute": ok(720, "requests/min", SRC.aiLimits),
  "workersAi.embeddingRequestsPerMinute": ok(3000, "requests/min", SRC.aiLimits),
  "workersAi.textGenRequestsPerMinute": ok(300, "requests/min", SRC.aiLimits),

  // Neuron rates
  "neurons.whisperPerAudioMinute": ok(41.14, "neurons/audio-minute", SRC.aiPricing),
  "neurons.whisperTurboPerAudioMinute": ok(46.63, "neurons/audio-minute", SRC.aiPricing),
  "neurons.llmInputPerMTokens": ok(4119, "neurons/M input tokens", SRC.aiPricing),
  "neurons.llmOutputPerMTokens": ok(34_868, "neurons/M output tokens", SRC.aiPricing),
  "neurons.embedPerMTokens": ok(6058, "neurons/M input tokens", SRC.aiPricing),
  "neurons.rerankPerMTokens": ok(283, "neurons/M input tokens", SRC.aiPricing),

  // Models
  "whisper.inputFormat": ok(
    "{ audio: number[] }",
    "request shape",
    SRC.whisper,
    "Array of uint8 values. The docs also list a binary input, but the Workers binding rejected a Uint8Array with error 5006 in the M0 spike. Output: text, word_count, words[{word,start,end}], vtt.",
  ),
  "whisper.maxRequestBytes": flagged(
    "unverified",
    1_200_694,
    "bytes",
    SRC.whisper,
    "Not documented. Value is the largest audio accepted in the M0 spike (as a number array), not a known maximum.",
  ),
  "whisperTurbo.inputFormat": ok(
    "{ audio: base64 string | { body, contentType } }",
    "request shape",
    SRC.whisperTurbo,
    "Output: transcription_info{language,duration,...}, text, word_count, segments[{start,end,text,words[]}], vtt, and (undocumented, seen in the M0 spike) usage.neurons.",
  ),
  "whisperTurbo.maxRequestBytes": flagged(
    "unverified",
    2_560_208,
    "bytes",
    SRC.whisperTurbo,
    "Not documented. Value is the largest base64 request accepted in the M0 spike, not a known maximum.",
  ),
  "llm.modelIdExists": ok(
    true,
    "boolean",
    SRC.aiPricing,
    "No model page on the check date, but the ID ran on Free in the M0 spike (served as @cf/meta/llama-3.1-8b-fast-v2). See docs/spike.md.",
  ),
  "llm.jsonModeSupported": flagged(
    "unverified",
    false,
    "boolean",
    SRC.jsonMode,
    "The JSON Mode supported list names llama-3.1-8b-instruct but not the fp8-fast variant. In the M0 spike response_format json_object was accepted without error but its effect was not shown. Use defensive parsing.",
  ),
  "embed.dimensions": ok(768, "dimensions", SRC.bgeBase),
  "embed.maxInputTokens": ok(512, "tokens", SRC.bgeBase),
  "embed.inputFormat": ok("{ text: string | string[] }", "request shape", SRC.bgeBase, "Default pooling is mean; cls is not compatible with mean."),
  "rerank.inputFormat": ok("{ query, contexts: [{ text }], top_k? }", "request shape", SRC.reranker),
  "rerank.responseShape": okOn("2026-12-15", "{ response: [{ id, score }] }", "response shape", SRC.reranker, "id is the index into contexts. CONFLICT measured in whisper-rag-it 2026-12-15: the docs describe raw scores to map by sigmoid, but the service returned scores already in [0, 1] (0.000088 and 0.000037 for a relevant and an unrelated context). The adapter uses them as given and refuses any outside [0, 1]; the relevance gate for reranked results is off (0) until M7 measures one (owner's ruling)."),
  "rerank.reportsUsage": okOn("2026-12-15", "meta.cost_metric_value_1 (input_tokens) and meta.neurons", "usage field", SRC.reranker, "Not in schema-output.json, but measured in whisper-rag-it 2026-12-15: { meta: { cost_metric_name_1: 'input_tokens', cost_metric_value_1: 34, neurons: 0.00960938 } }, which is 34 tokens at 283 N per million. The adapter charges from those tokens, and from the byte bound when absent."),
  "ask.costPerQuestionProduction": okOn("2026-12-15", "3.85 N, then 4.58 N for the repeat (embedding cached)", "cost of one answered question", SRC.aiPricing, "Measured in production over a 120 s clip through pnpm cli ask; the ledger committed 8.43 N for both. See docs/m6-measurements.md."),
  "ask.costPerQuestionObserved": okOn("2026-12-15", "about 3.4 N answered, 0.2 N retrieved; held about 23 N", "cost of one question", SRC.aiPricing, "Measured in whisper-rag-it 2026-12-15 over a 122 s clip (2 chunks): embed 0.05 N, rerank 0.47 N at the byte bound (real about 0.01 N), answer 2.3-3.0 N against a 22.4 N estimate (400 output tokens held). A repeat skipped the embedding (cache hit)."),
  "ingest.costPerAudioMinuteProduction": okOn("2026-12-16", 50.36, "N per audio-minute for a whole ingest (turbo transcription, the title-and-summary call and embeddings)", SRC.aiPricing, "Measured in production by M7 over three LibriVox recordings, 1,698 s in all: 50.72, 50.24 and 50.14 N per minute (1,425.08 N). The server's estimates were 1.355 times the spend. See docs/m7-evaluation.md."),
  "ask.costPerQuestionProductionCorpus": okOn("2026-12-16", "8.49 N answered (6.97-10.40 N); 2.50 N retrieve with the reranker", "cost of one question over a 4-recording corpus", SRC.aiPricing, "Measured in production by M7: 15 answers and 60 retrieve questions over 26 chunks, reranking the top 20. About twice the M6 figure on a 2-chunk clip, because each question reranks 20 chunks and passes more excerpts to the model."),
  "workersAi.dashboardVsReported": okOn("2026-12-18", -0.0052, "fraction: dashboard Neurons against reported spend", SRC.aiPricing, "M7 and M6 runs of 2026-12-15/16: the Workers AI dashboard showed about 2,880 N (turbo shown rounded to 1.81k) against 2,894.97 N in this project's records. @cf/openai/whisper, which reports no usage, matched its per-minute estimate to 0.01 N."),
  "vectorize.queryShape": okOn("2026-12-15", "query(vector, { topK, returnValues, returnMetadata: 'none'|'indexed'|'all', filter }) -> { count, matches: [{ id, score, values?, metadata? }] }", "binding call", SRC.vectorizeClient, "topK default 5, max 100, max 50 with returnValues or returnMetadata 'all'. 'indexed' may truncate long text, so /ask uses 'all'. The response shape and best-first order are from the filtering page's examples; the cosine score's range is not stated."),
  "vectorize.filterEq": okOn("2026-12-15", "{ field: value } or { field: { $eq: value } }", "filter syntax", SRC.vectorizeFilter, "Needs a metadata index on the field; vectors upserted before the index exists are not in it. String indexes keep the first 64 bytes of each value. Up to 10 metadata indexes per index."),

  // Workflows (Free)
  "workflows.stepsPerInstance": ok(
    1024,
    "steps",
    SRC.workflows,
    "step.sleep does not count. No '3,000 steps/day' limit appears in the current docs.",
  ),
  "workflows.cpuMsPerStep": ok(
    10,
    "ms",
    SRC.workflows,
    "Workflow run invocations at 13-89 ms CPU completed in the M0 spike; budget to 10 ms anyway. See docs/spike.md.",
  ),
  "workflows.wallTimePerStep": ok("unlimited", "duration", SRC.workflows),
  "workflows.stepResultMaxBytes": ok(1_048_576, "bytes", SRC.workflows, "Non-stream step.do() results."),
  "workflows.eventPayloadMaxBytes": ok(1_048_576, "bytes", SRC.workflows),
  "workflows.stateMaxMbPerInstance": ok(100, "MB", SRC.workflows),
  "workflows.retentionDays": ok(3, "days", SRC.workflows, "Fixed on Free."),
  "workflows.concurrentInstances": ok(100, "instances per account", SRC.workflows),
  "workflows.executionsPerDay": ok(100_000, "executions/day", SRC.workflows, "Shared with the Workers daily request limit."),
  "workflows.subrequestsPerRequest": ok(50, "subrequests", SRC.workflows),

  // D1 (Free), checked for M3
  "d1.queriesPerInvocation": okOn(M3, 50, "queries per Worker invocation", SRC.d1Limits, "A batch() counts as one query."),
  "d1.rowsReadPerDay": okOn(M3, 5_000_000, "rows/day", SRC.d1Pricing, "Resets at 00:00 UTC; queries fail until reset once exceeded."),
  "d1.rowsWrittenPerDay": okOn(M3, 100_000, "rows/day", SRC.d1Pricing),
  "d1.maxDbMb": okOn(M3, 500, "MB per database", SRC.d1Limits),
  "d1.maxBoundParams": okOn(M3, 100, "bound parameters per query", SRC.d1Limits),
  "d1.maxStatementBytes": okOn(M3, 100_000, "bytes per SQL statement", SRC.d1Limits),
  "workflows.defaultStepRetries": okOn(M3, "5 retries from 10 s, exponential; timeout 10 minutes", "step.do default", SRC.workflowsRetry, "Too short for the 15-minute attempt timeout; every step must configure its own retries (StepRunner contract)."),
  "workflows.createDuplicate": okOn(M3, "throws instance.already_exists", "create({ id }) behaviour", SRC.workflowsApi, "createBatch reports duplicates per instance (code 10405) without throwing."),

  // Measured by the M3 integration runs on 2026-12-01 (docs/integration-spend.md has the runs)
  "vectorize.getByIdsMax": okOn(M3, 20, "ids per getByIds call", SRC.vectorizeLimits, "Undocumented; measured by M3 integration run: 50 and 100 fail with VECTOR_GET_ERROR code 40007 \"max id count is 20\"."),
  "vectorize.visibilitySecondsObserved": okOn(M3, "69 to 240", "seconds from upsert to readable by id", SRC.vectorizeInsert, "Measured by M3 integration runs (69, ~100, 107, 110, 207, 208 and 240 s). The docs say a few seconds. Once, vectors read back by verify were not readable by a later read; not reproduced."),
  "vectorize.mutationIdOrdered": okOn("2026-12-12", false, "mutation ids sort in write order", SRC.vectorizeInsert, "Measured by the M5 integration run (0 Neurons): five upserts in a row returned random UUIDs (73ed5515, 29ad90e3, 766a79cb, b3f7c390, 31d94a7d), so ids cannot be compared. processedUpToDatetime is an ISO time; for the last write it was 165 ms after the Worker saw the upsert return."),
  "vectorize.processedUpToGoesBackwards": okOn("2026-12-12", true, "describe() can report an older processed mutation after a newer one", SRC.vectorizeInsert, "Measured by two M5 integration runs: processedUpToMutation alternated between an earlier mutation and a later one, before and after reaching the last write. Four of five writes were never named (processed in one batch). Verify therefore reads it only as a lower bound: the write counts as processed when its id is named or the processed time is at or after the upsert returned."),
  "whisperTurbo.undecodableAudio": okOn(M3, "3030: Failed to decode audio file", "error for audio that is not audio", SRC.whisperTurbo, "Measured by M3 integration run. No usage is returned, so billing is unknown; mapped to invalid_input with billing unknown."),
  "whisperTurbo.reportedNeuronsPer62s": okOn(M3, 48.18, "neurons reported for a 62 s chunk", SRC.aiPricing, "Measured by M3 integration runs; matches 62 x 46.63 / 60 = 48.19."),
  "embed.reportsUsage": okOn(M3, true, "boolean", SRC.bgeBase, "Measured by M3 integration run: bge-base returned usage.prompt_tokens (30 for five short texts)."),

  // Measured on the deployed M4 build (docs/m4-measurements.md)
  "workflows.d1QueryLimitScope": okOn("2026-12-11", "not per instance", "scope of D1's 50 queries per invocation", SRC.workflows, "Measured by the M4 probe: three steps of 45 D1 queries each (135 total) completed in one instance. No step exceeded 50, so 'per step' and 'not enforced in Workflows' are not told apart; the design keeps each step under 50."),
  "workflows.r2ReadsInOneStepObserved": okOn("2026-12-11", 120, "R2 reads in one step", SRC.workers, "Measured by the M4 probe: 120 R2 reads in one step completed. Consistent with 1,000 calls to Cloudflare services per invocation."),
  "r2.sha256MismatchRejected": okOn("2026-12-11", true, "boolean", SRC.r2Start, "Measured on M4 deploy: put with a wrong sha256 fails with error 10037; the API returns 400. Checks a chunk against the hash the client sends, not against the manifest's contentHash."),
  "workflows.ingestRunCpuMsObserved": okOn("2026-12-11", 97, "ms CPU for one whole ingest run (about 14 steps)", SRC.workflows, "Measured on M4 deploy via wrangler tail; per-step CPU is not reported, so the 10 ms per-step limit is not shown to hold for every step."),
  "workers.uploadPutCpuMsObserved": okOn("2026-12-15", 6, "ms CPU for one 120 s chunk PUT (480,694 bytes: SHA-256, MP3 frame walk, R2 put)", SRC.workers, "Measured on the M5 deploy via wrangler tail, one request; 212 ms wall."),
  "durableObjects.ledgerCallCpuMsObserved": okOn("2026-12-15", "not reported", "ms CPU per ledger call on the deployed Durable Object", SRC.doLimits, "wrangler tail reported cpuTime 0 for all 22 sampled Durable Object calls of the M5 deployed concurrency run; read as not reported. Local benchmark (Node), after the reference diff: changing calls at 1,000 open records median 0.8-1.7 ms, p95 up to 3.1 ms; at 5,000, p95 up to 14.7 ms (commitAttempt). See docs/m5-measurements.md."),
  "ledger.deployedConcurrencyRun": okOn("2026-12-15", "0 violations", "parallel jobs against the deployed ledger (300 jobs, 4 keys, 32 in flight, two phases)", SRC.doLimits, "pnpm concurrency:deployed: 1,035 and 972 requests, overrun 233.0 N and 206.6 N, storage alone rebuilt the same state; see docs/m5-measurements.md."),

  // Queues (Free)
  "queues.opsPerDay": ok(10_000, "operations/day", SRC.queuesPricing),
  "queues.opChunkKb": ok(64, "KB per operation", SRC.queuesPricing, "One op per 64 KB written, read or deleted; each retry is another read."),
  "queues.retentionHours": ok(24, "hours", SRC.queuesPricing, "Not configurable on Free."),
  "queues.messageMaxKb": ok(128, "KB", SRC.queuesLimits),
  "queues.maxRetries": ok(100, "retries", SRC.queuesLimits),
  "queues.maxDelayHours": ok(24, "hours", SRC.queuesLimits),

  // Vectorize (Free)
  "vectorize.availableOnFree": ok(true, "boolean", SRC.vectorizePricing),
  "vectorize.storedDimensions": ok(5_000_000, "dimensions", SRC.vectorizePricing),
  "vectorize.queriedDimensionsPerMonth": ok(30_000_000, "dimensions/month", SRC.vectorizePricing),
  "vectorize.indexesPerAccount": ok(100, "indexes", SRC.vectorizeLimits),
  "vectorize.maxDimensions": ok(1536, "dimensions", SRC.vectorizeLimits),
  "vectorize.topKWithMetadata": ok(50, "results", SRC.vectorizeLimits),
  "vectorize.metadataMaxKib": ok(10, "KiB per vector", SRC.vectorizeLimits),
  "vectorize.idMaxBytes": ok(64, "bytes", SRC.vectorizeLimits),
  "vectorize.upsertBatchBinding": ok(1000, "vectors", SRC.vectorizeLimits),
  "vectorize.writesAreAsync": ok(true, "boolean", SRC.vectorizeInsert, "Insert keeps the first value for an id, upsert keeps the last."),

  // Durable Objects (Free)
  "durableObjects.availableOnFree": ok(true, "boolean", SRC.doPricing, "SQLite storage backend only."),
  "durableObjects.requestsPerDay": ok(100_000, "requests/day", SRC.doPricing),
  "durableObjects.rowsWrittenPerDay": ok(100_000, "rows/day", SRC.doPricing),
  "durableObjects.rowsReadPerDay": ok(5_000_000, "rows/day", SRC.doPricing),
  "durableObjects.storageGb": ok(5, "GB", SRC.doPricing),
  "durableObjects.maxRowBytes": okOn("2026-12-11", 8_000_000, "bytes per string, BLOB or row (SQLite backend)", SRC.doLimits, "The M4 ledger keeps its whole state in one row (about 2 KB per job with 5 attempts, kept for 3 days)."),
  "durableObjects.maxSqlStatementBytes": okOn("2026-12-11", 100_000, "bytes", SRC.doLimits),

  // R2
  "r2.freeStorageGb": ok(10, "GB-month/month", SRC.r2Pricing),
  "r2.freeClassAOpsPerMonth": ok(1_000_000, "requests/month", SRC.r2Pricing),
  "r2.freeClassBOpsPerMonth": ok(10_000_000, "requests/month", SRC.r2Pricing),
  "r2.requiresSubscriptionCheckout": flagged(
    "conflict",
    true,
    "boolean",
    SRC.r2Start,
    "Get-started says an R2 subscription via a checkout flow is required. Whether that needs a card on file is not stated; the owner must confirm in the dashboard.",
  ),

  // Runtime APIs
  "runtime.digestStream": ok(true, "boolean", SRC.webCrypto, "crypto.DigestStream is a non-standard extension; SHA-256 supported."),
};
