/**
 * The ingestion pipeline as checkpointed steps over ports. The M4 Workflow and the simulator both
 * run this function; neither has its own copy of the logic.
 *
 * Write-layer idempotency comes from three things: every step's output is stored under a
 * deterministic key and reused if present; vectors are written under deterministic ids; and every
 * model call is a ledger attempt with an id that is new per execution, so the budget records each
 * time a call may have been billed. Spend is not idempotent and the ledger never pretends it is.
 */
import { assembleWords, chunkTranscript, type RetrievalChunk, type Word } from "./chunking";
import { nextUtcResetMs, type Clock } from "./clock";
import { CHUNKER_VERSION, attemptIdFor, vectorIdFor } from "./ids";
import { transition, type Job } from "./job-state";
import { DEFAULT_PRICING, costMn, toMilliNeurons, type PricingTable } from "./pricing";
import {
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
  upsertBatch: 1000,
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
  | { kind: "deferred"; eligibleAfterMs: number }
  | { kind: "rejected" }
  | { kind: "failed"; step: string; error: string }
  | { kind: "skipped"; state: Job["state"] };

export function reservationIdFor(job: Pick<Job, "id" | "runNo">): string {
  return `${job.id}:run${job.runNo}`;
}

export const OBJECT_KEYS = {
  segment: (jobId: string, i: number) => `seg/${jobId}/${i}`,
  words: (jobId: string) => `words/${jobId}`,
  meta: (jobId: string) => `meta/${jobId}`,
  chunks: (jobId: string) => `chunks/${jobId}`,
  embeddings: (jobId: string, batch: number) => `emb/${jobId}/${batch}`,
};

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
  if (v === null) throw new Error(`missing or unreadable stored output ${key}`);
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
  stepName: string,
  model: string,
  estimateMn: number,
  call: () => Promise<{ value: T; actualMn: number }>,
): Promise<StepResult<T>> {
  const { ledger, jobs, clock } = deps;
  const reservationId = reservationIdFor(job);
  const attemptNo = await jobs.nextAttemptNo(job.id, stepName);
  const attemptId = attemptIdFor(job.id, stepName, attemptNo);
  const begin = { attemptId, reservationId, model, step: stepName, attemptNo, estimateMn };
  let b = await ledger.beginAttempt(begin);
  if (!b.ok && b.reason === "insufficient_hold") {
    const e = await ledger.extend({ id: reservationId, extensionId: attemptId, extraMn: estimateMn });
    if (!e.ok) return { done: false, waitUntilMs: nextUtcResetMs(clock.nowMs()) };
    b = await ledger.beginAttempt(begin);
  }
  if (!b.ok) throw new Error(`ledger refused attempt ${attemptId}: ${b.reason}`);
  try {
    const r = await call();
    await ledger.commitAttempt({ attemptId, actualMn: r.actualMn });
    return { done: true, value: r.value };
  } catch (e) {
    if (!(e instanceof ModelError)) throw e;
    if (e.billed === "no") await ledger.commitAttempt({ attemptId, actualMn: 0 });
    if (e.kind === "budget_exhausted") return { done: false, waitUntilMs: nextUtcResetMs(clock.nowMs()) };
    if (e.kind === "invalid_input") throw new Error(`model rejected input: ${e.message}`);
    throw new RetryableError(`model call failed (${e.billed === "unknown" ? "may have been billed" : "not billed"}): ${e.message}`);
  }
}

/** Upper bound on tokens for a text: generous, so a presumed-spent attempt never under-counts. */
const tokenBound = (chars: number) => Math.ceil(chars / 3);

// ---------- the pipeline ----------

export async function runIngest(jobId: string, step: StepRunner, deps: IngestDeps): Promise<IngestOutcome> {
  const { jobs, objects, vectors, ledger, models, clock, config } = deps;
  const load = async (): Promise<Job> => {
    const j = await jobs.get(jobId);
    if (!j) throw new Error(`unknown job ${jobId}`);
    return j;
  };

  try {
    const plan = await step.do("plan", async (): Promise<{ kind: "go" } | IngestOutcome> => {
      const job = await load();
      if (job.state !== "running") return { kind: "skipped", state: job.state };
      const r = await ledger.reserve({ id: reservationIdFor(job), pool: "ingest", apiKey: job.apiKey, amountMn: job.estimateMn });
      // "released": this run already finished once; every output is stored, so no model call is needed.
      if (r.ok || r.reason === "released") return { kind: "go" };
      if (r.reason === "exceeds_daily_budget") {
        const t = transition(job, "failed", { nowMs: clock.nowMs(), failure: { step: "plan", error: "estimate exceeds a whole day's budget" } });
        if (t.ok) await jobs.put(t.job);
        return { kind: "rejected" };
      }
      const eligibleAfterMs = nextUtcResetMs(clock.nowMs());
      const t = transition(job, "deferred", { nowMs: clock.nowMs(), eligibleAfterMs });
      if (t.ok) await jobs.put(t.job);
      return { kind: "deferred", eligibleAfterMs };
    });
    if (plan.kind !== "go") return plan;

    const job = await load();
    const { pricing } = config;

    for (const chunk of job.manifest.chunks) {
      const name = `transcribe:${chunk.index}`;
      await modelStep(step, name, config, async () => {
        const key = OBJECT_KEYS.segment(job.id, chunk.index);
        const stored = await readJson(objects, key, isWords);
        if (stored) return { done: true, value: stored.length };
        const estimate = costMn(pricing, config.models.transcribe, { kind: "audio", seconds: chunk.durationSec });
        return charged(deps, job, name, config.models.transcribe, estimate, async () => {
          const r = await models.transcribe({ jobId: job.id, audioKey: `audio/${job.contentHash}/${chunk.index}`, chunk });
          const abs = r.words.map((w) => ({ word: w.word, start: w.start + chunk.startSec, end: w.end + chunk.startSec }));
          await objects.put(key, JSON.stringify(abs));
          return { value: abs.length, actualMn: toMilliNeurons(r.neurons) };
        });
      });
    }

    await step.do("assemble", async () => {
      const stored = await readJson(objects, OBJECT_KEYS.words(job.id), isWords);
      if (stored) return stored.length;
      const perChunk = [];
      for (const c of job.manifest.chunks) perChunk.push(await mustRead(objects, OBJECT_KEYS.segment(job.id, c.index), isWords));
      const words = assembleWords(job.manifest, perChunk);
      await objects.put(OBJECT_KEYS.words(job.id), JSON.stringify(words));
      return words.length;
    });

    await modelStep(step, "clean", config, async () => {
      if (await readJson(objects, OBJECT_KEYS.meta(job.id), isMeta)) return { done: true, value: null };
      const words = await mustRead(objects, OBJECT_KEYS.words(job.id), isWords);
      const text = words.map((w) => w.word).join(" ").slice(0, config.cleanInputCharCap);
      const estimate = costMn(pricing, config.models.llm, {
        kind: "tokens",
        inputTokens: tokenBound(CLEAN_SYSTEM.length + text.length),
        outputTokens: config.cleanMaxTokens,
      });
      return charged(deps, job, "clean", config.models.llm, estimate, async () => {
        const r = await models.complete({ jobId: job.id, system: CLEAN_SYSTEM, user: text, maxTokens: config.cleanMaxTokens });
        await objects.put(OBJECT_KEYS.meta(job.id), JSON.stringify(parseCleanOutput(r.text, text)));
        return { value: null, actualMn: toMilliNeurons(r.neurons) };
      });
    });

    const chunkCount = await step.do("chunk", async () => {
      const stored = await readJson(objects, OBJECT_KEYS.chunks(job.id), isChunks);
      if (stored) return stored.length;
      const chunks = chunkTranscript(await mustRead(objects, OBJECT_KEYS.words(job.id), isWords));
      await objects.put(OBJECT_KEYS.chunks(job.id), JSON.stringify(chunks));
      return chunks.length;
    });

    const embedBatches = Math.ceil(chunkCount / config.embedBatch);
    for (let b = 0; b < embedBatches; b++) {
      const name = `embed:${b}`;
      await modelStep(step, name, config, async () => {
        const key = OBJECT_KEYS.embeddings(job.id, b);
        if (await readJson(objects, key, isVectors)) return { done: true, value: null };
        const chunks = await mustRead(objects, OBJECT_KEYS.chunks(job.id), isChunks);
        const texts = chunks.slice(b * config.embedBatch, (b + 1) * config.embedBatch).map((c) => c.text);
        const estimate = costMn(pricing, config.models.embed, { kind: "tokens", inputTokens: tokenBound(texts.join("").length), outputTokens: 0 });
        return charged(deps, job, name, config.models.embed, estimate, async () => {
          const r = await models.embed({ jobId: job.id, texts });
          if (r.vectors.length !== texts.length) throw new ModelError("transient", "unknown", `expected ${texts.length} vectors, got ${r.vectors.length}`);
          await objects.put(key, JSON.stringify(r.vectors));
          return { value: null, actualMn: costMn(pricing, config.models.embed, { kind: "tokens", inputTokens: r.inputTokens, outputTokens: 0 }) };
        });
      });
    }

    const records = async (from: number, to: number): Promise<VectorRecord[]> => {
      const chunks = await mustRead(objects, OBJECT_KEYS.chunks(job.id), isChunks);
      const out: VectorRecord[] = [];
      const batches = new Map<number, number[][]>();
      for (let i = from; i < Math.min(to, chunks.length); i++) {
        const b = Math.floor(i / config.embedBatch);
        let batch = batches.get(b);
        if (!batch) batches.set(b, (batch = await mustRead(objects, OBJECT_KEYS.embeddings(job.id, b), isVectors)));
        const c = chunks[i]!;
        out.push({
          id: vectorIdFor(job.contentHash, CHUNKER_VERSION, i),
          values: batch[i % config.embedBatch]!,
          metadata: { jobId: job.id, chunkIndex: i, startSec: c.startSec, endSec: c.endSec, text: c.text },
        });
      }
      return out;
    };

    const upsertBatches = Math.ceil(chunkCount / config.upsertBatch);
    for (let b = 0; b < upsertBatches; b++) {
      await step.do(`upsert:${b}`, async () => {
        const recs = await records(b * config.upsertBatch, (b + 1) * config.upsertBatch);
        await vectors.upsert(recs);
        return recs.length;
      });
      // Vectorize writes become visible asynchronously: wait for them rather than assume read-your-writes.
      await step.do(`verify:${b}`, async () => {
        const ids = Array.from({ length: Math.min(config.upsertBatch, chunkCount - b * config.upsertBatch) }, (_, k) =>
          vectorIdFor(job.contentHash, CHUNKER_VERSION, b * config.upsertBatch + k),
        );
        const got = await vectors.getByIds(ids);
        if (got.length < ids.length) throw new RetryableError(`${ids.length - got.length} of ${ids.length} vectors not visible yet`);
        return got.length;
      });
    }

    await step.do("finalize", async () => {
      const j = await load();
      if (j.state === "running") {
        const t = transition(j, "ready", { nowMs: clock.nowMs() });
        if (t.ok) await jobs.put(t.job);
      }
      return null;
    });
    await releaseStep(step, deps, job);
    return { kind: "ready", vectorCount: chunkCount };
  } catch (e) {
    if (!(e instanceof StepFailedError)) throw e;
    const failure = { step: e.step, error: e.message };
    await step.do("fail", async () => {
      const j = await load();
      const t = transition(j, "failed", { nowMs: clock.nowMs(), failure });
      if (t.ok) await jobs.put(t.job);
      return null;
    });
    await releaseStep(step, deps, await load());
    return { kind: "failed", ...failure };
  }
}

/** Returns the unspent hold. Waits (by retrying) for lost attempts to be presumed spent first. */
async function releaseStep(step: StepRunner, deps: IngestDeps, job: Job): Promise<void> {
  await step.do("release", async () => {
    const r = await deps.ledger.release({ id: reservationIdFor(job) });
    if (!r.ok && r.reason === "open_attempts") {
      await deps.ledger.expireAttempts();
      throw new RetryableError("attempts still open; waiting for the attempt timeout");
    }
    return null;
  });
}
