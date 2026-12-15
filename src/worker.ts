/**
 * The deployed Worker (M4): HTTP API, queue consumer, crons, the ingest Workflow and the ledger
 * Durable Object. Everything here is wiring; the behaviour lives in src/core and src/adapters, which
 * are tested without Cloudflare.
 */
import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import type { AiLike, D1Like, R2Like, VectorizeLike } from "./adapters/bindings";
import { D1EmbeddingCache } from "./adapters/d1-embedding-cache";
import { D1JobStore } from "./adapters/d1-job-store";
import { handleApi, parseApiKeys, sameSecret } from "./adapters/http-api";
import { handleLedgerDebug } from "./adapters/ledger-debug";
import { LedgerStore, type LedgerSummary } from "./adapters/ledger-store";
import { R2ObjectStore } from "./adapters/r2-object-store";
import { VectorizeStore } from "./adapters/vectorize-store";
import { workflowStepRunner, type WorkflowStepLike } from "./adapters/workflow-step";
import { WorkersAiModelClient } from "./adapters/workers-ai";
import { onQueueMessage, onReset, onSweep, type AdmissionDeps } from "./core/admission";
import { DEFAULT_ASK_CONFIG, runAsk, type AskDeps } from "./core/ask";
import { instanceStatuses } from "./adapters/workflow-status";
import { DEFAULT_INGEST_CONFIG, runIngest, type IngestDeps } from "./core/ingest";
import { DEFAULT_LEDGER_CONFIG, type LedgerState, type Ok, type Pool } from "./core/ledger-math";
import type { Ledger } from "./core/ports";
import { DEFAULT_SCHEDULER_CONFIG } from "./core/scheduler";

interface IngestParams {
  jobId: string;
  runNo: number;
}

export interface Env {
  AI: AiLike;
  VECTORS: VectorizeLike;
  OBJECTS: R2Like;
  JOBS: D1Like;
  LEDGER: DurableObjectNamespace<LedgerDO>;
  INGEST: Workflow<IngestParams>;
  PROBE: Workflow;
  INGEST_QUEUE: Queue<{ jobId: string }>;
  /** Secret: JSON { "<key name>": "<token>" }. */
  API_KEYS: string;
  /** "1" enables the measurement probe. */
  PROBES?: string;
  /** "1" enables /v1/debug/ledger for the deployed concurrency run (M5); "0" otherwise. */
  CONCURRENCY_TEST?: string;
}

const clock = { nowMs: () => Date.now() };

/** createBatch's per-instance error code for an id that already exists (limits.ts workflows.createDuplicate). */
const DUPLICATE_INSTANCE = 10405;
/** Rows of the question-embedding cache deleted per 15-minute sweep: up to 48,000 a day. */
const CACHE_PRUNE_PER_SWEEP = 500;
/** Must match the crons in wrangler.jsonc. */
const RESET_CRON = "0 0 * * *";
const SWEEP_CRON = "*/15 * * * *";

// ---------- the ledger: one global Durable Object ----------

export class LedgerDO extends DurableObject<Env> {
  private store: LedgerStore;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = this.openStore();
  }
  private openStore(): LedgerStore {
    const st = this.ctx.storage;
    return new LedgerStore({ sql: st.sql, transactionSync: (fn) => st.transactionSync(fn) }, DEFAULT_LEDGER_CONFIG, clock);
  }
  /** Debug methods run only on an object named test-…, and only if that name is really this object's. */
  private assertTestObject(name: string): void {
    if (!/^test-[a-z0-9-]{1,40}$/.test(name) || !this.ctx.id.equals(this.env.LEDGER.idFromName(name))) throw new Error("debug methods run only on test ledger objects");
  }
  /** The state rebuilt from storage alone, as a snapshot (the concurrency run compares it with snapshot()). */
  debugStored(name: string) {
    this.assertTestObject(name);
    return this.openStore().snapshot();
  }
  async debugReset(name: string) {
    this.assertTestObject(name);
    await this.ctx.storage.deleteAll();
    this.store = this.openStore();
    return { reset: true };
  }
  reserve(a: { id: string; pool: Pool; apiKey: string; amountMn: number }) {
    return this.store.reserve(a);
  }
  extend(a: { id: string; extensionId: string; extraMn: number }) {
    return this.store.extend(a);
  }
  beginAttempt(a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number }) {
    return this.store.beginAttempt(a);
  }
  commitAttempt(a: { attemptId: string; actualMn: number }) {
    return this.store.commitAttempt(a);
  }
  expireAttempts() {
    return this.store.expireAttempts();
  }
  release(a: { id: string }) {
    return this.store.release(a);
  }
  reservationStatus(id: string) {
    return this.store.reservationStatus(id);
  }
  admissionView(a: { apiKeys: string[]; reservationIds: string[] }) {
    return this.store.admissionView(a);
  }
  reserveMany(items: { id: string; pool: Pool; apiKey: string; amountMn: number }[]) {
    return this.store.reserveMany(items);
  }
  releaseMany(ids: string[]) {
    return this.store.releaseMany(ids);
  }
  openReservations() {
    return this.store.openReservations();
  }
  ingestAvailableMn() {
    return this.store.ingestAvailableMn();
  }
  keyAvailableMn(apiKey: string) {
    return this.store.keyAvailableMn(apiKey);
  }
  snapshot() {
    return this.store.snapshot();
  }
  summary() {
    return this.store.summary();
  }
}

/** The Ledger port, over RPC to the global ledger object. */
class DurableLedger implements Ledger {
  private readonly stub: DurableObjectStub<LedgerDO>;
  constructor(ns: DurableObjectNamespace<LedgerDO>) {
    this.stub = ns.get(ns.idFromName("global"));
  }
  reserve(a: { id: string; pool: Pool; apiKey: string; amountMn: number }) {
    return this.stub.reserve(a) as Promise<Ok>;
  }
  extend(a: { id: string; extensionId: string; extraMn: number }) {
    return this.stub.extend(a) as Promise<Ok>;
  }
  beginAttempt(a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number }) {
    return this.stub.beginAttempt(a) as Promise<Ok>;
  }
  commitAttempt(a: { attemptId: string; actualMn: number }) {
    return this.stub.commitAttempt(a) as Promise<Ok<{ overrunMn: number }>>;
  }
  expireAttempts() {
    return this.stub.expireAttempts() as Promise<{ presumed: string[] }>;
  }
  release(a: { id: string }) {
    return this.stub.release(a) as Promise<Ok<{ releasedMn: number }>>;
  }
  reservationStatus(id: string) {
    return this.stub.reservationStatus(id) as Promise<"open" | "released" | "none">;
  }
  admissionView(a: { apiKeys: string[]; reservationIds: string[] }) {
    return this.stub.admissionView(a) as Promise<{ ingestAvailableMn: number; keyAvailableMn: Record<string, number>; open: string[] }>;
  }
  reserveMany(items: { id: string; pool: Pool; apiKey: string; amountMn: number }[]) {
    return this.stub.reserveMany(items) as Promise<Ok[]>;
  }
  releaseMany(ids: string[]) {
    return this.stub.releaseMany(ids) as Promise<Ok<{ releasedMn: number }>[]>;
  }
  openReservations() {
    return this.stub.openReservations() as Promise<string[]>;
  }
  ingestAvailableMn() {
    return this.stub.ingestAvailableMn() as Promise<number>;
  }
  keyAvailableMn(apiKey: string) {
    return this.stub.keyAvailableMn(apiKey) as Promise<number>;
  }
  snapshot() {
    return this.stub.snapshot() as Promise<LedgerState>;
  }
  summary() {
    return this.stub.summary() as Promise<LedgerSummary>;
  }
}

// ---------- wiring ----------

function wire(env: Env) {
  const ledger = new DurableLedger(env.LEDGER);
  const jobs = new D1JobStore(env.JOBS);
  const admission: AdmissionDeps = {
    jobs,
    ledger,
    clock,
    scheduler: DEFAULT_SCHEDULER_CONFIG,
    // createBatch takes up to 100 instances and reports per-instance errors instead of throwing. An id
    // that already exists (10405) is the expected case on a re-issued start; anything else is logged,
    // and the job stays running for the sweep to start again.
    startWorkflows: async (items) => {
      for (let i = 0; i < items.length; i += 100) {
        const r = await env.INGEST.createBatch({ instances: items.slice(i, i + 100).map((x) => ({ id: x.instanceId, params: { jobId: x.jobId, runNo: x.runNo } })) });
        for (const e of r.errors) if (e.code !== DUPLICATE_INSTANCE) console.error(JSON.stringify({ event: "workflow_create_failed", id: e.id, code: e.code, message: e.message }));
      }
    },
    instanceStatus: (ids) => instanceStatuses(env.INGEST, ids),
    enqueue: async (jobId) => {
      await env.INGEST_QUEUE.send({ jobId });
    },
  };
  const config = DEFAULT_INGEST_CONFIG;
  const ingest: IngestDeps = {
    models: new WorkersAiModelClient(env.AI, env.OBJECTS, config.models, config.pricing),
    vectors: new VectorizeStore(env.VECTORS),
    objects: new R2ObjectStore(env.OBJECTS),
    jobs,
    ledger,
    clock,
    config,
  };
  const ask: AskDeps = {
    ledger,
    models: new WorkersAiModelClient(env.AI, env.OBJECTS, config.models, config.pricing, DEFAULT_ASK_CONFIG.models.rerank),
    vectors: new VectorizeStore(env.VECTORS),
    jobs,
    cache: new D1EmbeddingCache(env.JOBS, clock),
    clock,
    pricing: config.pricing,
    config: DEFAULT_ASK_CONFIG,
  };
  return { admission, ingest, ledger, ask };
}

export class IngestWorkflow extends WorkflowEntrypoint<Env, IngestParams> {
  override async run(event: WorkflowEvent<IngestParams>, step: WorkflowStep) {
    const { ingest } = wire(this.env);
    const runner = workflowStepRunner(step as unknown as WorkflowStepLike, (m) => new NonRetryableError(m), clock.nowMs);
    return runIngest(event.payload.jobId, event.payload.runNo, runner, ingest);
  }
}

/**
 * Measurement probe (M4): does D1's 50-queries-per-invocation limit apply per Workflow step or per
 * instance? Three steps make 45 queries each: if the limit spanned the instance, the second would fail.
 * A fourth step makes 120 R2 reads, beyond 50, to see whether R2 counts toward the same limit.
 */
export class ProbeWorkflow extends WorkflowEntrypoint<Env> {
  override async run(_event: WorkflowEvent<unknown>, step: WorkflowStep) {
    if (this.env.PROBES !== "1") return { disabled: true };
    const results: Record<string, string> = {};
    for (const s of [1, 2, 3]) {
      results[`d1-step-${s}`] = await step.do(`d1-${s}`, { retries: { limit: 0, delay: 1000 } }, async () => {
        try {
          for (let i = 0; i < 45; i++) await this.env.JOBS.prepare("SELECT 1 AS one").first();
          return "45 queries ok";
        } catch (e) {
          return `failed: ${e instanceof Error ? e.message : String(e)}`;
        }
      });
    }
    results["r2-120"] = await step.do("r2-120", { retries: { limit: 0, delay: 1000 } }, async () => {
      try {
        for (let i = 0; i < 120; i++) await this.env.OBJECTS.get(`probe/none-${i}`);
        return "120 reads ok";
      } catch (e) {
        return `failed: ${e instanceof Error ? e.message : String(e)}`;
      }
    });
    return results;
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ ok: true });
    const { admission, ledger, ask } = wire(env);
    const { keys: apiKeys, rejected } = parseApiKeys(env.API_KEYS ?? "");
    if (rejected.length) console.warn(JSON.stringify({ event: "api_keys_rejected", names: rejected }));
    if (Object.keys(apiKeys).length === 0) return Response.json({ error: "service unavailable" }, { status: 503 });
    const debug = await handleLedgerDebug(req, {
      enabled: env.CONCURRENCY_TEST === "1",
      tokens: Object.values(apiKeys).filter((t): t is string => typeof t === "string"),
      ledgerFor: (name) => env.LEDGER.get(env.LEDGER.idFromName(name)) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>,
    });
    if (debug) return debug;
    // Measurement probe, behind the same API keys.
    if (url.pathname.startsWith("/v1/debug/probe") && env.PROBES === "1") {
      const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
      let authorised = false;
      for (const t of Object.values(apiKeys)) if (typeof t === "string" && sameSecret(given, t)) authorised = true;
      if (!authorised) return Response.json({ error: "missing or invalid API key" }, { status: 401 });
      if (req.method === "POST") return Response.json({ id: (await env.PROBE.create()).id });
      const id = url.pathname.split("/").pop()!;
      try {
        return Response.json(await (await env.PROBE.get(id)).status());
      } catch {
        return Response.json({ error: "no such probe" }, { status: 404 });
      }
    }
    return handleApi(req, {
      apiKeys,
      bucket: env.OBJECTS,
      admission,
      budget: () => ledger.summary(),
      ask: (apiKey, requestId, params) => runAsk({ apiKey, requestId, params }, ask),
    });
  },

  async queue(batch: MessageBatch<{ jobId: string }>, env: Env): Promise<void> {
    const { admission } = wire(env);
    // max_batch_size is 1: one delivery is one scheduling pass, inside the per-invocation call budget.
    for (const msg of batch.messages) await onQueueMessage(msg.body, admission);
  },

  async scheduled(event: ScheduledController, env: Env): Promise<void> {
    const { admission, ledger } = wire(env);
    if (event.cron === RESET_CRON) {
      await onReset(admission);
    } else if (event.cron === SWEEP_CRON) {
      await ledger.expireAttempts();
      await onSweep(admission);
      // Old question embeddings go, a bounded batch per sweep (M6 review): the cache shares D1 with the jobs.
      try {
        await new D1EmbeddingCache(env.JOBS, clock).prune(clock.nowMs() - DEFAULT_ASK_CONFIG.cacheTtlMs, CACHE_PRUNE_PER_SWEEP);
      } catch (e) {
        console.error(JSON.stringify({ event: "cache_prune_failed", message: e instanceof Error ? e.message : String(e) }));
      }
    } else {
      throw new Error(`unknown cron "${event.cron}": update RESET_CRON/SWEEP_CRON to match wrangler.jsonc`);
    }
  },
} satisfies ExportedHandler<Env, { jobId: string }>;
