/**
 * Integration-test Worker (M3). Runs the real adapters inside the Workers runtime under `wrangler dev`,
 * against real Workers AI, Vectorize, R2 and D1. Driven over HTTP by test/integration/*.it.test.ts.
 * Never deployed. Every model call is checked against a 300-Neuron budget per run, and, where a run
 * sets a real-spend cap (M6), against what Workers AI has reported so far plus the call's upper bound.
 */
import type { AiLike, D1Like, D1StmtLike, R2Like, VectorizeLike } from "../../src/adapters/bindings";
import { D1EmbeddingCache } from "../../src/adapters/d1-embedding-cache";
import { D1JobStore } from "../../src/adapters/d1-job-store";
import { R2ObjectStore } from "../../src/adapters/r2-object-store";
import { VectorizeStore } from "../../src/adapters/vectorize-store";
import { WorkersAiModelClient } from "../../src/adapters/workers-ai";
import { onIngestRequest, onQueueMessage, type AdmissionDeps } from "../../src/core/admission";
import { DEFAULT_ASK_CONFIG, parseAskBody, runAsk } from "../../src/core/ask";
import type { ChunkManifest } from "../../src/core/chunking";
import { CHUNKER_VERSION, audioKeyFor, jobIdFor, vectorIdFor } from "../../src/core/ids";
import { measureMp3 } from "../../src/core/mp3";
import { DEFAULT_INGEST_CONFIG, runIngest, type IngestDeps, type IngestOutcome } from "../../src/core/ingest";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";
import { FatalError, ModelError, RetryableError, StepFailedError, type ModelClient, type StepRunner } from "../../src/core/ports";
import { costMn } from "../../src/core/pricing";
import { DEFAULT_SCHEDULER_CONFIG } from "../../src/core/scheduler";

interface Env {
  AI: AiLike;
  VECTORS: VectorizeLike;
  OBJECTS: R2Like;
  JOBS: D1Like;
}

const BUDGET_MN = 300_000;
/** With the driver waiting 10 s between retries, enough for Vectorize writes that take several minutes to become readable. */
const MAX_STEP_RETRIES = 90;
const config = DEFAULT_INGEST_CONFIG;
const clock = { nowMs: () => Date.now() };

// ---------- per-request call counting ----------

let calls = 0;
function counted<T extends object>(obj: T): T {
  return new Proxy(obj, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => {
        calls++;
        return (v as (...x: unknown[]) => unknown).apply(t, a);
      };
    },
  });
}
/** Counts D1 queries. The real batch() only accepts real statements, so each wrapper keeps its original. */
const RAW = Symbol("raw");
type Wrapped = D1StmtLike & { [RAW]: D1StmtLike };
function countedD1(db: D1Like): D1Like {
  const wrap = (s: D1StmtLike): Wrapped => ({
    [RAW]: s,
    bind: (...v) => wrap(s.bind(...v)),
    first: <T>() => (calls++, s.first<T>()),
    all: <T>() => (calls++, s.all<T>()),
    run: () => (calls++, s.run()),
  });
  return { prepare: (sql) => wrap(db.prepare(sql)), batch: (stmts) => (calls++, db.batch(stmts.map((x) => (x as Wrapped)[RAW] ?? x))) };
}

// ---------- runs: budget, ledger and end-to-end state live in this isolate for the session ----------

interface Run {
  estimatedMn: number;
  reportedN: number;
  /** A cap on real spend: reported so far plus the next call's upper bound (M6). */
  realCapMn: number | null;
  /** The guard's cap on estimated spend: 300 N unless the run asked for up to 600 N (M7's Whisper comparison). */
  budgetMn: number;
  asks: number;
  ledger: LocalLedger;
  e2e?: { jobId: string; runNo: number; contentHash: string; outcome?: IngestOutcome; stepCalls: Record<string, number> };
}
const runs = new Map<string, Run>();

/** Refuses any model call that would take the run past the integration budget, and tallies spend. */
class GuardedModels implements ModelClient {
  constructor(
    private readonly inner: ModelClient,
    private readonly run: Run,
  ) {}
  admit(estimateMn: number): void {
    if (this.run.estimatedMn + estimateMn > this.run.budgetMn) {
      throw new FatalError(`integration budget guard: ${(this.run.estimatedMn + estimateMn) / 1000} N would exceed ${this.run.budgetMn / 1000} N`);
    }
    if (this.run.realCapMn !== null && this.run.reportedN * 1000 + estimateMn > this.run.realCapMn) {
      throw new FatalError(`integration budget guard: ${this.run.reportedN.toFixed(2)} N reported plus up to ${(estimateMn / 1000).toFixed(2)} N would exceed the ${this.run.realCapMn / 1000} N real-spend cap`);
    }
    this.run.estimatedMn += estimateMn;
  }
  /** Adds spend measured outside the wrapped client (M7's direct Whisper calls). */
  report(neurons: number): void {
    this.run.reportedN += neurons;
  }
  async transcribe(req: Parameters<ModelClient["transcribe"]>[0]) {
    this.admit(costMn(config.pricing, config.models.transcribe, { kind: "audio", seconds: req.chunk.durationSec }));
    const r = await this.inner.transcribe(req);
    this.run.reportedN += r.neurons;
    return r;
  }
  async complete(req: Parameters<ModelClient["complete"]>[0]) {
    const inputTokens = new TextEncoder().encode(req.system + req.user).length + 64;
    this.admit(costMn(config.pricing, config.models.llm, { kind: "tokens", inputTokens, outputTokens: req.maxTokens }));
    const r = await this.inner.complete(req);
    this.run.reportedN += r.neurons;
    return r;
  }
  async embed(req: Parameters<ModelClient["embed"]>[0]) {
    const inputTokens = req.texts.reduce((n, t) => n + new TextEncoder().encode(t).length + 2, 0);
    this.admit(costMn(config.pricing, config.models.embed, { kind: "tokens", inputTokens, outputTokens: 0 }));
    const r = await this.inner.embed(req);
    this.run.reportedN += costMn(config.pricing, config.models.embed, { kind: "tokens", inputTokens: r.inputTokens, outputTokens: 0 }) / 1000;
    return r;
  }
  async rerank(req: Parameters<ModelClient["rerank"]>[0]) {
    const bound = req.texts.reduce((n, t) => n + new TextEncoder().encode(req.query + t).length + 4, 0);
    this.admit(costMn(config.pricing, RERANK_MODEL, { kind: "tokens", inputTokens: bound, outputTokens: 0 }));
    const r = await this.inner.rerank(req);
    this.run.reportedN += costMn(config.pricing, RERANK_MODEL, { kind: "tokens", inputTokens: r.inputTokens ?? bound, outputTokens: 0 }) / 1000;
    return r;
  }
}
const RERANK_MODEL = "@cf/baai/bge-reranker-base";

function services(env: Env, run: Run) {
  const ai = counted(env.AI);
  const r2 = counted(env.OBJECTS);
  const jobs = new D1JobStore(countedD1(env.JOBS));
  const objects = new R2ObjectStore(r2);
  const vectors = new VectorizeStore(counted(env.VECTORS));
  const models = new GuardedModels(new WorkersAiModelClient(ai, r2, config.models, config.pricing), run);
  const deps: IngestDeps = { models, vectors, objects, jobs, ledger: run.ledger, clock, config };
  return { jobs, objects, vectors, models, deps, r2 };
}

// ---------- a step runner that does one step per request, checkpoints in one R2 object per run ----------

class Yield extends Error {}

class OneStepRunner implements StepRunner {
  ran?: { name: string; calls: number; retry?: string };
  constructor(
    private readonly ckpt: Record<string, string>,
    private readonly retries: Record<string, number>,
  ) {}
  async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
    if (name in this.ckpt) return JSON.parse(this.ckpt[name]!) as T;
    const before = calls;
    try {
      const r = await fn();
      this.ckpt[name] = JSON.stringify(r ?? null);
      this.ran = { name, calls: calls - before };
    } catch (e) {
      if (e instanceof Yield || e instanceof StepFailedError) throw e;
      const n = (this.retries[name] = (this.retries[name] ?? 0) + 1);
      if (e instanceof FatalError || n > MAX_STEP_RETRIES) throw new StepFailedError(name, e instanceof Error ? e.message : String(e));
      this.ran = { name, calls: calls - before, retry: e instanceof Error ? e.message : String(e) };
    }
    throw new Yield(); // one step per request
  }
  async sleepUntil(name: string, atMs: number): Promise<void> {
    if (name in this.ckpt) return;
    if (Date.now() < atMs) throw new FatalError(`integration run would have to sleep until ${new Date(atMs).toISOString()}`);
    this.ckpt[name] = "null";
  }
}

// ---------- routes ----------

const json = (v: unknown, status = 200) => Response.json(v, { status });

async function handle(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path === "/health") return json({ ok: true });

  if (path === "/reset" && req.method === "POST") {
    const runId = crypto.randomUUID().slice(0, 8);
    const body = (await req.json().catch(() => ({}))) as { realCapN?: number; budgetN?: number };
    const budgetMn = typeof body.budgetN === "number" ? Math.min(body.budgetN, 600) * 1000 : BUDGET_MN;
    runs.set(runId, { estimatedMn: 0, reportedN: 0, realCapMn: typeof body.realCapN === "number" ? body.realCapN * 1000 : null, budgetMn, asks: 0, ledger: new LocalLedger(DEFAULT_LEDGER_CONFIG, clock) });
    return json({ runId });
  }

  const runId = req.headers.get("x-it-run") ?? "";
  const run = runs.get(runId);
  if (!run) return json({ error: "unknown run; POST /reset first" }, 400);
  const s = services(env, run);
  calls = 0;

  try {
    if (path.startsWith("/audio/") && req.method === "PUT") {
      // Stored as the deployed API stores a chunk (M5): with its checksum and measured length.
      const bytes = new Uint8Array(await req.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (x) => x.toString(16).padStart(2, "0")).join("");
      const mp3 = measureMp3(bytes);
      const customMetadata: Record<string, string> = { sha256, ...(mp3.ok ? { durationSec: String(mp3.seconds) } : {}) };
      await env.OBJECTS.put(decodeURIComponent(path.slice("/audio/".length)), bytes, { sha256, customMetadata });
      return json({ ok: true, sha256, measuredSec: mp3.ok ? mp3.seconds : null });
    }

    if (path === "/spend") return json({ estimatedN: run.estimatedMn / 1000, reportedN: run.reportedN });

    if (path === "/vectors/query") {
      const { vector, topK, apiKey } = (await req.json()) as { vector: number[]; topK: number; apiKey: string };
      return json({ matches: await s.vectors.query({ vector, topK, apiKey }) });
    }

    if (path === "/model/rerank") {
      const { query, texts } = (await req.json()) as { query: string; texts: string[] };
      return json(await s.models.rerank({ jobId: `it-${runId}`, query, texts }));
    }

    if (path === "/model/rerank-raw") {
      // The reranker's own response, unmapped: its fields, and whether it reports usage.
      const raw = (await env.AI.run(RERANK_MODEL, { query: "Who wrote it?", contexts: [{ text: "Sun Tzu wrote The Art of War." }, { text: "The weather was cold." }] })) as Record<string, unknown>;
      return json({ raw });
    }

    if (path === "/e2e/ask") {
      // One question through runAsk with the real adapters, the run's ledger and the real-spend guard.
      const parsed = parseAskBody(await req.json(), DEFAULT_ASK_CONFIG);
      if (!parsed.ok) return json({ error: parsed.error }, 400);
      const requestId = `it${runId}n${++run.asks}`;
      const before = run.reportedN;
      const result = await runAsk(
        { apiKey: "it", requestId, params: parsed.value },
        { ledger: run.ledger, models: s.models, vectors: s.vectors, jobs: s.jobs, cache: new D1EmbeddingCache(countedD1(env.JOBS), clock), clock, pricing: config.pricing, config: DEFAULT_ASK_CONFIG },
      );
      const snap = await run.ledger.snapshot();
      const reservation = Object.values(snap.reservations).find((r) => r.id.endsWith(`:${requestId}`));
      const attempts = Object.values(snap.attempts)
        .filter((a) => reservation && a.reservationId === reservation.id)
        .map((a) => ({ step: a.step, estimateN: a.estimateMn / 1000, chargedN: (a.chargedMn ?? 0) / 1000, status: a.status }));
      return json({ result, attempts, heldN: reservation ? reservation.grantedMn / 1000 : 0, status: reservation?.status ?? "none", reportedN: run.reportedN - before, calls });
    }

    if (path === "/objects/roundtrip") {
      const key = `it/${runId}/roundtrip`;
      await s.objects.put(key, '{"é":"漢"}');
      const back = await s.objects.get(key);
      const missing = await s.objects.get(`it/${runId}/missing`);
      await env.OBJECTS.delete(key);
      return json({ back, missing });
    }

    if (path === "/jobs/counter") {
      const { jobId, n } = (await req.json()) as { jobId: string; n: number };
      const got = await Promise.all(Array.from({ length: n }, () => s.jobs.nextAttemptNo(jobId, "it")));
      return json({ got, calls });
    }

    if (path === "/jobs/op") {
      // A thin RPC onto the real D1 adapter, so the shared contract can be checked from Vitest.
      const { op, args } = (await req.json()) as { op: string; args: unknown[] };
      const fn = (s.jobs as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[op];
      if (!fn) return json({ error: `no op ${op}` }, 400);
      return json({ result: (await fn.apply(s.jobs, args)) ?? null });
    }

    if (path === "/wipe") {
      // The integration database is dedicated to these tests: start every suite from empty tables.
      await env.JOBS.batch([env.JOBS.prepare("DELETE FROM jobs"), env.JOBS.prepare("DELETE FROM attempt_counters"), env.JOBS.prepare("DELETE FROM query_embeddings")]);
      return json({ ok: true });
    }

    if (path === "/jobs/delete") {
      const { ids } = (await req.json()) as { ids: string[] };
      for (const id of ids) {
        await env.JOBS.prepare("DELETE FROM jobs WHERE id = ?").bind(id).run();
        await env.JOBS.prepare("DELETE FROM attempt_counters WHERE job_id = ?").bind(id).run();
      }
      return json({ ok: true });
    }

    if (path === "/vectors/upsert") {
      const { records } = (await req.json()) as { records: Parameters<VectorizeStore["upsert"]>[0] };
      const r = await env.VECTORS.upsert(records.map((x) => ({ id: x.id, values: x.values, metadata: x.metadata })));
      return json({ mutationId: r.mutationId, returnedAt: new Date().toISOString() });
    }
    if (path === "/vectors/get") {
      const { ids, raw } = (await req.json()) as { ids: string[]; raw?: boolean };
      if (raw) return json({ found: (await env.VECTORS.getByIds(ids)).map((v) => v.id) });
      return json({ records: await s.vectors.getByIds(ids) });
    }
    if (path === "/vectors/describe") return json(await env.VECTORS.describe());
    if (path === "/vectors/delete") {
      const { ids } = (await req.json()) as { ids: string[] };
      for (let i = 0; i < ids.length; i += 100) await env.VECTORS.deleteByIds(ids.slice(i, i + 100));
      return json({ ok: true });
    }

    if (path === "/model/transcribe") {
      const { audioKey, durationSec } = (await req.json()) as { audioKey: string; durationSec: number };
      const meta = (await env.OBJECTS.head(audioKey))?.customMetadata ?? {};
      return json(await s.models.transcribe({ jobId: `it-${runId}`, audioKey, audioSha256: meta["sha256"] ?? "", chunk: { index: 0, startSec: 0, durationSec }, measuredSec: Number(meta["durationSec"] ?? durationSec) }));
    }
    if (path === "/model/complete") {
      return json(await s.models.complete({ jobId: `it-${runId}`, system: "Reply with one word.", user: "Say hello.", maxTokens: 32 }));
    }
    if (path === "/model/embed") {
      const { texts } = (await req.json()) as { texts: string[] };
      const r = await s.models.embed({ jobId: `it-${runId}`, texts });
      return json({ dims: r.vectors.map((v) => v.length), inputTokens: r.inputTokens });
    }

    if (path === "/model/embed-vectors") {
      const { texts } = (await req.json()) as { texts: string[] };
      return json(await s.models.embed({ jobId: `it-${runId}`, texts }));
    }

    if (path === "/model/transcribe-as") {
      // M7: either Whisper model on a stored cut, called directly: the production client speaks only
      // turbo's request shape (base64), and whisper takes a uint8 number array (config/limits.ts).
      const { audioKey, model, durationSec } = (await req.json()) as { audioKey: string; model: string; durationSec: number };
      if (model !== "@cf/openai/whisper" && model !== "@cf/openai/whisper-large-v3-turbo") return json({ error: `model not allowed: ${model}` }, 400);
      const obj = await env.OBJECTS.get(audioKey);
      if (!obj) return json({ error: "audio missing" }, 404);
      const bytes = new Uint8Array(await obj.arrayBuffer());
      s.models.admit(costMn(config.pricing, model, { kind: "audio", seconds: durationSec }));
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      const input = model === "@cf/openai/whisper" ? { audio: Array.from(bytes) } : { audio: btoa(bin) };
      const raw = (await env.AI.run(model, input)) as { words?: unknown; segments?: { words?: unknown }[]; usage?: { neurons?: unknown } };
      const lists = Array.isArray(raw.segments) ? raw.segments.map((x) => x.words) : [raw.words];
      const words: { word: string; start: number; end: number }[] = [];
      for (const list of lists) {
        if (!Array.isArray(list)) return json({ error: "unexpected transcription shape", keys: Object.keys(raw) }, 502);
        for (const w of list as { word: string; start: number; end: number }[]) words.push({ word: String(w.word).trim(), start: Number(w.start), end: Number(w.end) });
      }
      const reported = typeof raw.usage?.neurons === "number" ? raw.usage.neurons : null;
      const neurons = reported ?? costMn(config.pricing, model, { kind: "audio", seconds: durationSec }) / 1000;
      s.models.report(neurons);
      return json({ words, neurons, neuronsReported: reported !== null });
    }

    if (path === "/e2e/start") {
      const { manifest } = (await req.json()) as { manifest: ChunkManifest };
      const admission: AdmissionDeps = {
        jobs: s.jobs,
        ledger: run.ledger,
        clock,
        scheduler: DEFAULT_SCHEDULER_CONFIG,
        // The pass may start other waiting jobs too (as it should); only this clip's job is driven here.
        startWorkflows: async (items) => {
          const it = items.find((x) => x.jobId === jobIdFor("it", manifest.contentHash));
          if (it) run.e2e = { jobId: it.jobId, runNo: it.runNo, contentHash: manifest.contentHash, stepCalls: {} };
        },
        instanceStatus: async (ids) => ids.map(() => "running" as const),
        enqueue: async () => {},
      };
      const chunkAudio = [];
      for (const c of manifest.chunks) {
        const meta = (await env.OBJECTS.head(audioKeyFor("it", manifest.contentHash, c.index)))?.customMetadata ?? {};
        chunkAudio.push({ sha256: meta["sha256"] ?? "", measuredSec: Number(meta["durationSec"] ?? 0) });
      }
      const up = await onIngestRequest({ apiKey: "it", manifest, chunkAudio }, { ...admission, pricing: config.pricing, models: config.models });
      if (!up.ok) return json(up, 400);
      const msg = await onQueueMessage({ jobId: up.jobId }, admission);
      return json({ jobId: up.jobId, admission: msg, started: run.e2e !== undefined });
    }

    if (path === "/e2e/step") {
      const e2e = run.e2e;
      if (!e2e) return json({ error: "no e2e run started" }, 400);
      if (e2e.outcome) return json({ done: true, outcome: e2e.outcome, stepCalls: e2e.stepCalls });
      const key = `it/${runId}/checkpoints.json`;
      const stored = await env.OBJECTS.get(key);
      const state = stored ? (JSON.parse(await stored.text()) as { ckpt: Record<string, string>; retries: Record<string, number> }) : { ckpt: {}, retries: {} };
      const runner = new OneStepRunner(state.ckpt, state.retries);
      try {
        e2e.outcome = await runIngest(e2e.jobId, e2e.runNo, runner, s.deps);
      } catch (e) {
        if (!(e instanceof Yield)) throw e;
      }
      await env.OBJECTS.put(key, JSON.stringify(state));
      if (runner.ran && !runner.ran.retry) e2e.stepCalls[runner.ran.name] = runner.ran.calls;
      return json({ done: e2e.outcome !== undefined, outcome: e2e.outcome ?? null, step: runner.ran ?? null, estimatedN: run.estimatedMn / 1000, failure: (await s.jobs.get(e2e.jobId))?.failure ?? null });
    }

    if (path === "/e2e/check") {
      const e2e = run.e2e;
      if (!e2e) return json({ error: "no e2e run" }, 400);
      const job = await s.jobs.get(e2e.jobId);
      const count = e2e.outcome?.kind === "ready" ? e2e.outcome.vectorCount : 0;
      const ids = Array.from({ length: count }, (_, i) => vectorIdFor(e2e.jobId, CHUNKER_VERSION, i));
      const readable = await s.vectors.getByIds(ids);
      const snap = await run.ledger.snapshot();
      const ledgerSpentN = (snap.committedMn.ingest + snap.committedMn.query) / 1000;
      return json({ state: job?.state, ids, readable: readable.map((v) => v.id), ledgerSpentN, reportedN: run.reportedN, stepCalls: e2e.stepCalls });
    }

    if (path === "/cleanup") {
      const e2e = run.e2e;
      if (e2e) {
        const count = e2e.outcome?.kind === "ready" ? e2e.outcome.vectorCount : 200;
        const ids = Array.from({ length: count }, (_, i) => vectorIdFor(e2e.jobId, CHUNKER_VERSION, i));
        for (let i = 0; i < ids.length; i += 100) await env.VECTORS.deleteByIds(ids.slice(i, i + 100));
        await env.JOBS.prepare("DELETE FROM jobs WHERE id = ?").bind(e2e.jobId).run();
        await env.JOBS.prepare("DELETE FROM attempt_counters WHERE job_id = ?").bind(e2e.jobId).run();
        await env.JOBS.prepare("DELETE FROM query_embeddings").run(); // the dedicated test database: this run's questions only
      }
      let deleted = 0;
      for (const prefix of ["seg/", "words/", "meta/", "chunks/", "emb/", `audio/`, `it/${runId}/`]) {
        let cursor: string | undefined;
        do {
          const page = await env.OBJECTS.list(cursor ? { prefix, cursor } : { prefix });
          const mine = page.objects.map((o) => o.key).filter((k) => k.startsWith(`it/${runId}/`) || (e2e && (k.includes(e2e.jobId) || k.includes(e2e.contentHash))));
          if (mine.length) await env.OBJECTS.delete(mine);
          deleted += mine.length;
          cursor = page.truncated ? page.cursor : undefined;
        } while (cursor);
      }
      return json({ deleted });
    }

    return json({ error: "not found" }, 404);
  } catch (e) {
    if (e instanceof ModelError) return json({ modelError: { kind: e.kind, billed: e.billed, message: e.message } }, 502);
    if (e instanceof FatalError && e.message.startsWith("integration budget guard")) return json({ error: e.message }, 429);
    return json({ error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) }, 500);
  }
}

export default {
  fetch: (req: Request, env: Env) => handle(req, env),
};

void RetryableError;
