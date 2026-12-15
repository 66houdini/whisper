/**
 * The ingestion pipeline as checkpointed steps over ports. The M4 Workflow and the simulator both
 * run this function; neither has its own copy of the logic.
 *
 * Write-layer idempotency comes from three things: every step's output is stored under a
 * deterministic key and reused if present; vectors are written under deterministic ids; and every
 * model call is a ledger attempt with an id that is new per execution, so the budget records each
 * time a call may have been billed. Spend is not idempotent and the ledger never pretends it is.
 *
 * An instance belongs to one run of a job. The run number is a parameter of the instance, never
 * re-read from the job store, so a replayed old instance cannot act on a newer run's reservation.
 */
import { assembleWords, chunkTranscript, type RetrievalChunk, type Word } from "./chunking";
import { nextUtcResetMs, type Clock } from "./clock";
import { CHUNKER_VERSION, attemptIdFor, audioKeyFor, vectorIdFor } from "./ids";
import { transition, type Job } from "./job-state";
import { DEFAULT_PRICING, costMn, toMilliNeurons, type PricingTable } from "./pricing";
import {
  FatalError,
  ModelError,
  RetryableError,
  StepFailedError,
  type JobStore,
  type Ledger,
  type ModelClient,
  type ObjectStore,
  type StepRunner,
  type VectorRecord,
  type VectorStore,
  type ProcessedUpTo,
} from "./ports";

export interface IngestConfig {
  embedBatch: number;
  upsertBatch: number;
  cleanMaxTokens: number;
  cleanInputCharCap: number;
  /** How many resets a job may wait through for budget before it is failed. */
  maxBudgetWaits: number;
  pricing: PricingTable;
  models: { transcribe: string; llm: string; embed: string };
}

export const DEFAULT_INGEST_CONFIG: IngestConfig = {
  embedBatch: 100,
  // 600 ids verify in 30 getByIds calls of 20, inside the 50-call limit per step.
  upsertBatch: 600,
  cleanMaxTokens: 400,
  cleanInputCharCap: 60_000,
  maxBudgetWaits: 7,
  pricing: DEFAULT_PRICING,
  models: {
    transcribe: "@cf/openai/whisper-large-v3-turbo",
    llm: "@cf/meta/llama-3.1-8b-instruct-fp8-fast",
    embed: "@cf/baai/bge-base-en-v1.5",
  },
};

export interface IngestDeps {
  models: ModelClient;
  vectors: VectorStore;
  objects: ObjectStore;
  jobs: JobStore;
  ledger: Ledger;
  clock: Clock;
  config: IngestConfig;
}

export type IngestOutcome =
  | { kind: "ready"; vectorCount: number }
  | { kind: "failed"; step: string; error: string }
  | { kind: "skipped"; state: Job["state"] };

export function reservationIdFor(job: Pick<Job, "id" | "runNo">): string {
  return `${job.id}:run${job.runNo}`;
}

/**
 * Stored outputs, keyed by everything that determines them, so a change of model, chunker version or
 * batch size never reuses an output produced under the old settings.
 */
export function objectKeys(config: IngestConfig) {
  const m = (s: string) => s.replace(/[^A-Za-z0-9.-]+/g, "_");
  const t = m(config.models.transcribe);
  return {
    segment: (jobId: string, i: number) => `seg/${t}/${jobId}/${i}`,
    words: (jobId: string) => `words/${t}/${jobId}`,
    meta: (jobId: string) => `meta/${t}/${m(config.models.llm)}/${jobId}`,
    chunks: (jobId: string) => `chunks/${t}/${CHUNKER_VERSION}/${jobId}`,
    embeddings: (jobId: string, batch: number) => `emb/${t}/${CHUNKER_VERSION}/${m(config.models.embed)}/b${config.embedBatch}/${jobId}/${batch}`,
  };
}

const CLEAN_SYSTEM =
  'You summarise transcripts of spoken audio. Reply with one JSON object and nothing else: {"title": string, "summary": string}. The summary is at most 120 words.';

/** Defensive parse of the cleanup model's output. Anything unusable falls back to the transcript's opening. */
export function parseCleanOutput(text: string, fallbackText: string): { title: string | null; summary: string } {
  const fallback = { title: null, summary: fallbackText.slice(0, 300) };
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return fallback;
  let v: unknown;
  try {
    v = JSON.parse(text.slice(start, end + 1));
  } catch {
    return fallback;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return fallback;
  const o = v as Record<string, unknown>;
  const summary = typeof o["summary"] === "string" && o["summary"].trim() !== "" ? o["summary"] : null;
  if (summary === null) return fallback;
  return { title: typeof o["title"] === "string" && o["title"].trim() !== "" ? o["title"] : null, summary };
}

// ---------- stored outputs ----------

const isWords = (v: unknown): v is Word[] =>
  Array.isArray(v) && v.every((w) => w && typeof w.word === "string" && typeof w.start === "number" && typeof w.end === "number");
const isChunks = (v: unknown): v is RetrievalChunk[] =>
  Array.isArray(v) && v.every((c) => c && typeof c.text === "string" && typeof c.index === "number" && typeof c.startSec === "number" && typeof c.endSec === "number");
const isVectors = (v: unknown): v is number[][] => Array.isArray(v) && v.every((x) => Array.isArray(x) && x.every((n) => typeof n === "number"));
const isMeta = (v: unknown): v is { title: string | null; summary: string } => !!v && typeof (v as { summary?: unknown }).summary === "string";

/** A stored output, or null if it is missing or unreadable (then the step recomputes it). */
async function readJson<T>(objects: ObjectStore, key: string, valid: (v: unknown) => v is T): Promise<T | null> {
  const raw = await objects.get(key);
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return valid(v) ? v : null;
  } catch {
    return null;
  }
}

async function mustRead<T>(objects: ObjectStore, key: string, valid: (v: unknown) => v is T): Promise<T> {
  const v = await readJson(objects, key, valid);
  if (v === null) throw new FatalError(`missing or unreadable stored output ${key}`);
  return v;
}

// ---------- model calls under the ledger ----------

type StepResult<T> = { done: true; value: T } | { done: false; waitUntilMs: number };

/**
 * A model step that may have to wait for budget. Each round is its own checkpointed step, and a
 * wait between rounds is a Workflow sleep, so waiting costs no queue operations and no steps.
 */
async function modelStep<T>(step: StepRunner, name: string, cfg: IngestConfig, body: () => Promise<StepResult<T>>): Promise<T> {
  for (let round = 0; round <= cfg.maxBudgetWaits; round++) {
    const r = await step.do(round === 0 ? name : `${name}#${round}`, body);
    if (r.done) return r.value;
    await step.sleepUntil(`wait:${name}#${round}`, r.waitUntilMs);
  }
  throw new StepFailedError(name, `no budget after ${cfg.maxBudgetWaits} resets`);
}

/**
 * One billed model call: a new ledger attempt, extended if the reservation's hold cannot cover it,
 * committed with the reported cost. If the call may have been billed but gave no answer, the
 * attempt is left open; the ledger presumes it spent at its estimate after the timeout.
 */
async function charged<T>(
  deps: IngestDeps,
  job: Job,
  reservationId: string,
  stepName: string,
  model: string,
  estimateMn: number,
  call: () => Promise<{ value: T; actualMn: number }>,
): Promise<StepResult<T>> {
  const { ledger, jobs, clock } = deps;
  const attemptNo = await jobs.nextAttemptNo(job.id, stepName);
  const attemptId = attemptIdFor(job.id, stepName, attemptNo);
  const begin = { attemptId, reservationId, model, step: stepName, attemptNo, estimateMn };
  let b = await ledger.beginAttempt(begin);
  if (!b.ok && b.reason === "insufficient_hold") {
    const e = await ledger.extend({ id: reservationId, extensionId: attemptId, extraMn: estimateMn });
    if (!e.ok) return { done: false, waitUntilMs: nextUtcResetMs(clock.nowMs()) };
    b = await ledger.beginAttempt(begin);
  }
  if (!b.ok) throw new FatalError(`ledger refused attempt ${attemptId}: ${b.reason}`);
  try {
    const r = await call();
    await ledger.commitAttempt({ attemptId, actualMn: r.actualMn });
    return { done: true, value: r.value };
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    if (e.billed === "no") await ledger.commitAttempt({ attemptId, actualMn: 0 });
    if (e.kind === "budget_exhausted") return { done: false, waitUntilMs: nextUtcResetMs(clock.nowMs()) };
    if (e.kind === "invalid_input") throw new FatalError(`model rejected input: ${e.message}`);
    throw new RetryableError(`model call failed (${e.billed === "unknown" ? "may have been billed" : "not billed"}): ${e.message}`);
  }
}

const utf8 = new TextEncoder();
/**
 * Upper bound on tokens for a text: its UTF-8 length plus room for a chat template or [CLS]/[SEP].
 * Byte-level BPE (Llama 3) and WordPiece (BGE) never produce more tokens than bytes, so a
 * presumed-spent attempt never under-counts, for any language. Not tied to the mock's tokenizer.
 */
const tokenBound = (text: string, overhead: number) => utf8.encode(text).length + overhead;

// ---------- the pipeline ----------

/** The upsert step's checkpoint (M5). Before M5 it was the record count alone. */
export interface WrittenBatch {
  count: number;
  mutationId: string | null;
  writtenAtMs: number | null;
}
const LEGACY_BATCH = { mutationId: null, writtenAtMs: null };

/** How long verify waits for the index to name a batch's own mutation before accepting a later processed time. */
export const MUTATION_FALLBACK_MS = 15 * 60_000;

/**
 * Whether the index has processed a write. Mutation ids are random (measured M5), so they cannot be
 * compared, and only the batch's own id proves it processed: a processed time after this upsert
 * returned can belong to another job's earlier write, processed while this one is still queued.
 * Because batches are processed together and not every id is named, a processed time at or after the
 * upsert returned is accepted as a fallback once MUTATION_FALLBACK_MS has passed; that fallback can pass
 * early, and the caller still requires every vector to read back. describe() reads can go backwards.
 */
export function mutationReached(mine: { mutationId: string | null; writtenAtMs: number | null }, seen: ProcessedUpTo, nowMs: number): boolean {
  if (mine.mutationId === null && mine.writtenAtMs === null) return true;
  if (mine.mutationId !== null && seen.mutationId === mine.mutationId) return true;
  if (mine.writtenAtMs === null || nowMs - mine.writtenAtMs < MUTATION_FALLBACK_MS) return false;
  return seen.atMs !== null && seen.atMs >= mine.writtenAtMs;
}

export async function runIngest(jobId: string, runNo: number, step: StepRunner, deps: IngestDeps): Promise<IngestOutcome> {
  const { jobs, objects, vectors, ledger, models, clock, config } = deps;
  const keys = objectKeys(config);
  const reservationId = reservationIdFor({ id: jobId, runNo });
  const load = async (): Promise<Job> => {
    const j = await jobs.get(jobId);
    if (!j) throw new FatalError(`unknown job ${jobId}`);
    return j;
  };
  /** Moves the job only if it is still this run and still running: a stale instance changes nothing. */
  const settle = async (to: "ready" | "failed", failure?: { step: string; error: string }) => {
    const j = await load();
    if (j.runNo !== runNo || j.state !== "running") return;
    const t = transition(j, to, failure ? { nowMs: clock.nowMs(), failure } : { nowMs: clock.nowMs() });
    if (t.ok) await jobs.putIf(t.job, { state: "running", runNo });
  };

  const plan = await step.do("plan", async (): Promise<{ go: true } | { go: false; state: Job["state"] }> => {
    const job = await load();
    if (job.runNo !== runNo || job.state !== "running") return { go: false, state: job.state };
    // Admission reserved before starting this instance, so this is a replay. "released" means this
    // run already finished once: its outputs are all stored and no model call will be needed.
    const r = await ledger.reserve({ id: reservationId, pool: "ingest", apiKey: job.apiKey, amountMn: job.estimateMn });
    if (!r.ok && r.reason !== "released") throw new FatalError(`run ${runNo} was started without its reservation: ${r.reason}`);
    return { go: true };
  });
  if (!plan.go) return { kind: "skipped", state: plan.state };

  let chunkCount = 0;
  try {
    const job = await load();
    const { pricing } = config;

    for (const chunk of job.manifest.chunks) {
      const name = `transcribe:${chunk.index}`;
      await modelStep(step, name, config, async () => {
        const key = keys.segment(job.id, chunk.index);
        const stored = await readJson(objects, key, isWords);
        if (stored) return { done: true, value: stored.length };
        const audio = job.chunkAudio[chunk.index];
        if (!audio) throw new FatalError(`no pinned audio for chunk ${chunk.index}`);
        const estimate = costMn(pricing, config.models.transcribe, { kind: "audio", seconds: audio.measuredSec });
        return charged(deps, job, reservationId, name, config.models.transcribe, estimate, async () => {
          const r = await models.transcribe({ jobId: job.id, audioKey: audioKeyFor(job.apiKey, job.contentHash, chunk.index), audioSha256: audio.sha256, chunk, measuredSec: audio.measuredSec });
          const abs = r.words.map((w) => ({ word: w.word, start: w.start + chunk.startSec, end: w.end + chunk.startSec }));
          await objects.put(key, JSON.stringify(abs));
          return { value: abs.length, actualMn: toMilliNeurons(r.neurons) };
        });
      });
    }

    await step.do("assemble", async () => {
      const stored = await readJson(objects, keys.words(job.id), isWords);
      if (stored) return stored.length;
      const perChunk = [];
      for (const c of job.manifest.chunks) perChunk.push(await mustRead(objects, keys.segment(job.id, c.index), isWords));
      const words = assembleWords(job.manifest, perChunk);
      await objects.put(keys.words(job.id), JSON.stringify(words));
      return words.length;
    });

    await modelStep(step, "clean", config, async () => {
      if (await readJson(objects, keys.meta(job.id), isMeta)) return { done: true, value: null };
      const words = await mustRead(objects, keys.words(job.id), isWords);
      const text = words.map((w) => w.word).join(" ").slice(0, config.cleanInputCharCap);
      const estimate = costMn(pricing, config.models.llm, {
        kind: "tokens",
        inputTokens: tokenBound(CLEAN_SYSTEM + text, 64),
        outputTokens: config.cleanMaxTokens,
      });
      return charged(deps, job, reservationId, "clean", config.models.llm, estimate, async () => {
        const r = await models.complete({ jobId: job.id, system: CLEAN_SYSTEM, user: text, maxTokens: config.cleanMaxTokens });
        await objects.put(keys.meta(job.id), JSON.stringify(parseCleanOutput(r.text, text)));
        return { value: null, actualMn: toMilliNeurons(r.neurons) };
      });
    });

    chunkCount = await step.do("chunk", async () => {
      const stored = await readJson(objects, keys.chunks(job.id), isChunks);
      if (stored) return stored.length;
      const chunks = chunkTranscript(await mustRead(objects, keys.words(job.id), isWords));
      await objects.put(keys.chunks(job.id), JSON.stringify(chunks));
      return chunks.length;
    });

    const embedBatches = Math.ceil(chunkCount / config.embedBatch);
    for (let b = 0; b < embedBatches; b++) {
      const name = `embed:${b}`;
      await modelStep(step, name, config, async () => {
        const key = keys.embeddings(job.id, b);
        if (await readJson(objects, key, isVectors)) return { done: true, value: null };
        const chunks = await mustRead(objects, keys.chunks(job.id), isChunks);
        const texts = chunks.slice(b * config.embedBatch, (b + 1) * config.embedBatch).map((c) => c.text);
        const estimate = costMn(pricing, config.models.embed, { kind: "tokens", inputTokens: texts.reduce((n, t) => n + tokenBound(t, 2), 0), outputTokens: 0 });
        return charged(deps, job, reservationId, name, config.models.embed, estimate, async () => {
          const r = await models.embed({ jobId: job.id, texts });
          if (r.vectors.length !== texts.length) throw new ModelError("transient", "unknown", `expected ${texts.length} vectors, got ${r.vectors.length}`);
          await objects.put(key, JSON.stringify(r.vectors));
          return { value: null, actualMn: costMn(pricing, config.models.embed, { kind: "tokens", inputTokens: r.inputTokens, outputTokens: 0 }) };
        });
      });
    }

    const records = async (from: number, to: number): Promise<VectorRecord[]> => {
      const chunks = await mustRead(objects, keys.chunks(job.id), isChunks);
      const out: VectorRecord[] = [];
      const batches = new Map<number, number[][]>();
      for (let i = from; i < Math.min(to, chunks.length); i++) {
        const b = Math.floor(i / config.embedBatch);
        let batch = batches.get(b);
        if (!batch) batches.set(b, (batch = await mustRead(objects, keys.embeddings(job.id, b), isVectors)));
        const values = batch[i - b * config.embedBatch];
        if (!values) throw new FatalError(`no embedding stored for chunk ${i}`);
        const c = chunks[i]!;
        out.push({
          id: vectorIdFor(job.id, CHUNKER_VERSION, i),
          values,
          metadata: { jobId: job.id, apiKey: job.apiKey, chunkIndex: i, startSec: c.startSec, endSec: c.endSec, text: c.text },
        });
      }
      return out;
    };

    const upsertBatches = Math.ceil(chunkCount / config.upsertBatch);
    for (let b = 0; b < upsertBatches; b++) {
      const written = await step.do(`upsert:${b}`, async (): Promise<WrittenBatch> => {
        const recs = await records(b * config.upsertBatch, (b + 1) * config.upsertBatch);
        const { mutationId } = await vectors.upsert(recs);
        return { count: recs.length, mutationId, writtenAtMs: clock.nowMs() };
      });
      // Vectorize writes become visible asynchronously: wait for them rather than assume read-your-writes,
      // and for the index to report this batch processed, since a read can come from a replica that is behind.
      await step.do(`verify:${b}`, async () => {
        const ids = Array.from({ length: Math.min(config.upsertBatch, chunkCount - b * config.upsertBatch) }, (_, k) =>
          vectorIdFor(job.id, CHUNKER_VERSION, b * config.upsertBatch + k),
        );
        const got = await vectors.getByIds(ids);
        if (got.length < ids.length) throw new RetryableError(`${ids.length - got.length} of ${ids.length} vectors not visible yet`);
        const mine = typeof written === "number" ? LEGACY_BATCH : written;
        if (!mutationReached(mine, await vectors.processedUpTo(), clock.nowMs())) throw new RetryableError(`the index has not processed mutation ${mine.mutationId} yet`);
        return got.length;
      });
    }

    await step.do("finalize", async () => {
      await settle("ready");
      return null;
    });
  } catch (e) {
    if (!(e instanceof StepFailedError)) throw e;
    const failure = { step: e.step, error: e.message };
    await step.do("fail", async () => {
      await settle("failed", failure);
      return null;
    });
    await releaseQuietly(step, deps, reservationId);
    return { kind: "failed", ...failure };
  }
  // The job is ready whatever happens next; a release that cannot finish is left to the sweep.
  await releaseQuietly(step, deps, reservationId);
  return { kind: "ready", vectorCount: chunkCount };
}

/** Returns the unspent hold, waiting (by retrying) for lost attempts to be presumed spent first. */
async function releaseQuietly(step: StepRunner, deps: IngestDeps, reservationId: string): Promise<void> {
  try {
    await step.do("release", async () => {
      const r = await deps.ledger.release({ id: reservationId });
      if (!r.ok && r.reason === "open_attempts") {
        await deps.ledger.expireAttempts();
        throw new RetryableError("attempts still open; waiting for the attempt timeout");
      }
      return null;
    });
  } catch (e) {
    if (!(e instanceof StepFailedError)) throw e;
    // The periodic sweep (admission.onSweep) releases holds left on finished jobs.
  }
}
