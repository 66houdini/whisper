/**
 * One simulated run: a seeded workload over several days, the real core admission and ingest logic,
 * emulated Cloudflare services, injected faults, and invariants checked against independent truth.
 */
import { instanceIdFor, onIngestRequest, onQueueMessage, onReset, onRetry, onSweep, type AdmissionDeps, PASS_PAGE, SWEEP_PERIOD_MS } from "../src/core/admission";
import { assembleWords, chunkTranscript, declaredAudio, type ChunkManifest, type RetrievalChunk } from "../src/core/chunking";
import { DAY_MS, utcDay } from "../src/core/clock";
import { CHUNKER_VERSION, vectorIdFor } from "../src/core/ids";
import { DEFAULT_ASK_CONFIG, parseAskReservationId, runAsk, type AskDeps, type AskResult } from "../src/core/ask";
import { DEFAULT_INGEST_CONFIG, reservationIdFor, runIngest, type IngestConfig, type IngestDeps } from "../src/core/ingest";
import { transition, type Job } from "../src/core/job-state";
import { LocalLedger } from "../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG, emptyLedger, poolBudgetMn, type LedgerState, type Ok } from "../src/core/ledger-math";
import { costMn, estimateJobMn } from "../src/core/pricing";
import type { JobStore, Ledger, VectorRecord, VectorStore, ModelClient } from "../src/core/ports";
import { mulberry32 } from "../src/core/prng";
import { DEFAULT_SCHEDULER_CONFIG } from "../src/core/scheduler";
import { LIMITS } from "../config/limits";
import { DEFAULT_FAULTS, Faults, type FaultRates } from "./faults";
import { SimLoop } from "./loop";
import { MemoryEmbeddingCache, MemoryJobStore, MemoryObjectStore, MemoryVectorStore } from "./memory";
import { MockProvider, syntheticEmbedding, syntheticWords } from "./provider";
import { QueueEmulator } from "./queue";
import { generateQuestions, generateWorkload } from "./workload";
import { WorkflowEmulator } from "./workflows";
import { CallMeter, GETBYIDS_BATCH, UPSERT_BATCH, metered } from "./calls";

export type Policy = "sjf-aging" | "fifo" | "naive";

/** Deliberate bugs, for proving the simulator can catch them. Test-only. */
// "ledger-bypassed": admission and ingest talk to a ledger that records nothing (a miswired binding).
// "unbatched-calls": the store and ledger adapters do one call per item instead of batching (and lists ignore page limits).
// "ask-skips-release": the question path never releases its hold.
// "ask-ignores-key": the route passes another key's name to runAsk, so a key is answered from audio not its own.
export type PlantedBug =
  | "unstable-vector-ids"
  | "reused-attempt-ids"
  | "ledger-bypassed"
  | "verify-lies"
  | "unbatched-calls"
  | "audio-swapped"
  | "sweep-ignores-status"
  | "ask-skips-release"
  | "ask-ignores-key";

export interface RunOptions {
  seed: number;
  policy: Policy;
  days: number;
  faults: FaultRates;
  trace: boolean;
  plantBug?: PlantedBug;
}

export const DEFAULT_RUN: Omit<RunOptions, "seed"> = { policy: "sjf-aging", days: 7, faults: DEFAULT_FAULTS, trace: false };

export interface Metrics {
  uploads: number;
  jobs: number;
  jobsReady: number;
  jobsReadyByDay: number[];
  meanHoursToReady: number;
  maxHoursToReady: number;
  neuronsBilled: number;
  /** Jobs that failed once and were retried by their user (exercises manual retry). */
  manualRetries: number;
  /** Most Neurons the provider billed in one UTC day. */
  neuronsMaxDay: number;
  /** UTC days on which ingestion spent more than its pool, i.e. ate into the 2,000 N kept for /ask. */
  daysIntoQueryReserve: number;
  /** Most Neurons one tenant was billed in a single UTC day (the key quota allows 3,850). */
  maxTenantNeuronsInDay: number;
  /** Jobs that had to pause part-way because budget ran out (the failure mode admission control prevents). */
  midJobBudgetPauses: number;
  providerRefusals: number;
  queueOpsMaxDay: number;
  /** Ledger spend minus provider spend, in Neurons: how far the books over-count (never negative). */
  ledgerOverMeterNeurons: number;
  workflowRestarts: number;
  /** Most Cloudflare binding calls made by one invocation (the Free plan allows 50). */
  maxCallsPerInvocation: number;
  faultsFired: Record<string, number>;
  /** Questions (M6): how many were asked, and how each ended. */
  questions: { asked: number; answer: number; not_found: number; retrieved: number; budget: number; failed: number; embeddingCached: number; abandoned: number };
  /** Most Neurons questions were billed in one UTC day (the query pool is 2,000). */
  neuronsQueryMaxDay: number;
}

export interface Violation {
  invariant: string;
  detail: string;
  atMs: number;
}

/** Slack after the backlog could have drained at full budget, before a waiting job counts as starved. */
const SETTLE_DAYS = 3;
const START_MS = Date.UTC(2026, 0, 5);

/** Admits everything and records nothing: the naive baseline's "ledger". */
class PermissiveLedger implements Ledger {
  private readonly yes: Ok = { ok: true, replay: false };
  async reserve() {
    return this.yes;
  }
  async extend() {
    return this.yes;
  }
  async beginAttempt() {
    return this.yes;
  }
  async commitAttempt() {
    return { ok: true as const, replay: false, overrunMn: 0 };
  }
  async expireAttempts() {
    return { presumed: [] };
  }
  async release() {
    return { ok: true as const, replay: false, releasedMn: 0 };
  }
  async reservationStatus(): Promise<"none"> {
    return "none";
  }
  async admissionView(a: { apiKeys: string[] }) {
    return { ingestAvailableMn: Number.POSITIVE_INFINITY, keyAvailableMn: Object.fromEntries(a.apiKeys.map((k) => [k, Number.POSITIVE_INFINITY])), open: [] };
  }
  async reserveMany(items: unknown[]) {
    return items.map(() => this.yes);
  }
  async releaseMany(ids: string[]) {
    return ids.map(() => ({ ok: true as const, replay: false, releasedMn: 0 }));
  }
  async openReservations(): Promise<string[]> {
    return [];
  }
  async ingestAvailableMn() {
    return Number.POSITIVE_INFINITY;
  }
  async keyAvailableMn() {
    return Number.POSITIVE_INFINITY;
  }
  async snapshot(): Promise<LedgerState> {
    return emptyLedger("1970-01-01");
  }
}

/** The retrieval chunks a job must end with, computed from the provider's synthetic truth, not from the pipeline. */
function expectedChunks(manifest: ChunkManifest): RetrievalChunk[] {
  const perChunk = manifest.chunks.map((c) => syntheticWords(c).map((w) => ({ word: w.word, start: w.start + c.startSec, end: w.end + c.startSec })));
  return chunkTranscript(assembleWords(manifest, perChunk));
}

export async function runSim(o: RunOptions): Promise<{ metrics: Metrics; violations: Violation[]; trace: string[] }> {
  const rng = mulberry32(o.seed);
  const loop = new SimLoop(START_MS, o.trace);
  const faults = new Faults(rng.fork("faults"), o.faults);
  const violations: Violation[] = [];
  const violate = (invariant: string, detail: string) => violations.push({ invariant, detail, atMs: loop.nowMs() });
  // Invariants about admission apply to the admission policies; a planted bug must not switch them off.
  const checked = o.policy !== "naive";
  const admitted = checked;

  // --- services ---
  const jobsInner = new MemoryJobStore();
  const meter = new CallMeter(LIMITS["d1.queriesPerInvocation"]!.value as number);
  const unbatched = o.plantBug === "unbatched-calls";
  const objects = metered(new MemoryObjectStore(), meter);
  const vectorsInner = new MemoryVectorStore(loop, (_id, writeNo) =>
    writeNo === 1 && faults.roll("vectorNeverVisible") ? null : faults.delayMs("vectorVisibilityMaxMs"),
    { regressMs: () => (faults.roll("readRegress") ? Math.max(1, faults.delayMs("readRegressMaxMs")) : 0) },
  );
  // Small batch sizes on some seeds, so the second and later embed and upsert batches are exercised.
  const shape = rng.fork("shape");
  const config: IngestConfig = { ...DEFAULT_INGEST_CONFIG, embedBatch: shape.pick([7, 16, 100]), upsertBatch: shape.pick([5, 13, 600]) };
  // Store calls take a little simulated time, so concurrent passes and instances genuinely interleave.
  const latency = rng.fork("latency");
  const storeDelay = () => (latency.chance(0.3) ? loop.sleep(latency.int(0, 50)) : Promise.resolve());
  const localLedger = checked ? new LocalLedger(DEFAULT_LEDGER_CONFIG, loop) : null;
  const ledgerRaw: Ledger = localLedger && o.plantBug !== "ledger-bypassed" ? localLedger : new PermissiveLedger();
  const ledger: Ledger = metered(ledgerRaw, meter, (m, a) => {
    if (!unbatched) return 1;
    if (m === "reserveMany" || m === "releaseMany") return (a[0] as unknown[]).length;
    // the old pass: one reservation check per waiting job and one availability read per key
    if (m === "admissionView") return (a[0] as { reservationIds: string[]; apiKeys: string[] }).reservationIds.length + (a[0] as { apiKeys: string[] }).apiKeys.length + 1;
    return 1;
  });
  const provider = new MockProvider(loop, rng.fork("provider"), faults, {
    capMn: (LIMITS["workersAi.neuronsPerDay"]!.value as number) * 1000,
    pricing: DEFAULT_INGEST_CONFIG.pricing,
    models: DEFAULT_INGEST_CONFIG.models,
  });
  const wf = new WorkflowEmulator(loop, faults, {
    meter,
    stepRetries: 10,
    retryDelayMs: 5 * 60_000,
    restartDelayMs: 60_000,
    stepLimit: LIMITS["workflows.stepsPerInstance"]!.value as number,
  });

  const expected = new Map<string, RetrievalChunk[]>();
  const expectedFor = (job: Pick<Job, "contentHash" | "manifest">) => {
    let e = expected.get(job.contentHash);
    if (!e) expected.set(job.contentHash, (e = expectedChunks(job.manifest)));
    return e;
  };
  const idCache = new Map<string, string[]>();
  const expectedIds = (job: Pick<Job, "id" | "contentHash" | "manifest">) => {
    let ids = idCache.get(job.id);
    if (!ids) idCache.set(job.id, (ids = expectedFor(job).map((_, i) => vectorIdFor(job.id, CHUNKER_VERSION, i))));
    return ids;
  };

  // --- planted bugs and invariant hooks, as thin wrappers over the real ports ---
  const upsertsSeen = new Map<string, number>();
  const vectors: VectorStore = {
    upsert: async (vs: VectorRecord[]) => {
      if (o.plantBug === "unstable-vector-ids") {
        vs = vs.map((v) => {
          const n = upsertsSeen.get(v.id) ?? 0;
          upsertsSeen.set(v.id, n + 1);
          return n === 0 ? v : { ...v, id: `${v.id}-${n}` };
        });
      }
      return vectorsInner.upsert(vs);
    },
    getByIds: async (ids: string[]) => {
      if (o.plantBug === "verify-lies") return ids.map((id) => ({ id, values: [], metadata: { jobId: "", apiKey: "", chunkIndex: 0, startSec: 0, endSec: 0, text: "" } }));
      return vectorsInner.getByIds(ids);
    },
    // verify-lies also claims every write processed, so the planted bug is not hidden by the mutation check.
    processedUpTo: async () => (o.plantBug === "verify-lies" ? { mutationId: null, atMs: Number.MAX_SAFE_INTEGER } : vectorsInner.processedUpTo()),
    query: (req) => vectorsInner.query(req),
  };
  const checkReady = async (j: Job) => {
    const prev = await jobsInner.get(j.id);
    if (j.state === "ready" && prev?.state !== "ready") {
      // ready must mean searchable: every vector readable at this moment
      const ids = expectedIds(j);
      const visible = await vectorsInner.readable(ids);
      if (visible.length !== ids.length) violate("ready-implies-readable", `${j.id} marked ready with ${ids.length - visible.length} of ${ids.length} vectors not yet readable`);
    }
  };
  const jobs: JobStore = {
    get: async (id) => (await storeDelay(), jobsInner.get(id)),
    insert: async (j) => (await storeDelay(), jobsInner.insert(j)),
    byContentHash: async (k, h) => (await storeDelay(), jobsInner.byContentHash(k, h)),
    listByState: async (st, limit, perKey) => (await storeDelay(), unbatched ? jobsInner.listByState(st) : jobsInner.listByState(st, limit, perKey)),
    getMany: async (ids) => (await storeDelay(), jobsInner.getMany(ids)),
    putIfMany: async (items) => {
      await storeDelay();
      for (const { job, expected } of items) {
        const cur = await jobsInner.get(job.id);
        if (cur && cur.state === expected.state && cur.runNo === expected.runNo) await checkReady(job);
      }
      return jobsInner.putIfMany(items);
    },
    nextAttemptNo: async (jobId, step) => {
      await storeDelay();
      const n = await jobsInner.nextAttemptNo(jobId, step);
      return o.plantBug === "reused-attempt-ids" ? 1 : n;
    },
    put: async (j) => {
      await storeDelay();
      await checkReady(j);
      return jobsInner.put(j);
    },
    putIf: async (j, expected) => {
      await storeDelay();
      const cur = await jobsInner.get(j.id);
      if (cur && cur.state === expected.state && cur.runNo === expected.runNo) await checkReady(j);
      return jobsInner.putIf(j, expected);
    },
  };

  // Every transcription is billed for the audio it is given. Pinned audio means that is the measured
  // length the job reserved for; "audio-swapped" plants audio three times longer behind the first chunk
  // of every job, as if it were replaced after admission and the checksum check were skipped.
  const pinned: ModelClient = {
    complete: (req) => provider.complete(req),
    embed: (req) => provider.embed(req),
    rerank: (req) => provider.rerank(req),
    transcribe: async (req) => {
      const swapped = o.plantBug === "audio-swapped" && req.chunk.index === 0;
      const r = await provider.transcribe(swapped ? { ...req, measuredSec: req.measuredSec * 3 } : req);
      const allowedMn = costMn(DEFAULT_INGEST_CONFIG.pricing, DEFAULT_INGEST_CONFIG.models.transcribe, { kind: "audio", seconds: req.measuredSec }) * 1.05;
      if (checked && r.neurons * 1000 > allowedMn) violate("transcribe-within-measured", `${req.jobId} chunk ${req.chunk.index} billed ${r.neurons.toFixed(2)} N for ${req.measuredSec} s pinned`);
      return r;
    },
  };
  const models = metered(pinned, meter, (m) => (m === "transcribe" ? 2 : 1)); // a transcription reads R2, then calls AI
  const vectorsMetered = metered(vectors, meter, (m, a) => {
    if (m === "processedUpTo" || m === "query") return 1; // one describe() or query() call
    const n = (a[0] as unknown[]).length;
    if (m === "upsert") return Math.max(1, Math.ceil(n / UPSERT_BATCH));
    return unbatched ? n : Math.max(1, Math.ceil(n / GETBYIDS_BATCH));
  });
  const jobsMetered = metered(jobs, meter, (m, a) => (unbatched && (m === "putIfMany" || m === "getMany") ? (a[0] as unknown[]).length : 1));
  const deps: IngestDeps = { models, vectors: vectorsMetered, objects, jobs: jobsMetered, ledger, clock: loop, config };
  const startWorkflow = (instanceId: string, jobId: string, runNo: number) => wf.create(instanceId, (step) => runIngest(jobId, runNo, step, deps));
  const startWorkflows = async (items: { instanceId: string; jobId: string; runNo: number }[]) => {
    meter.add(unbatched ? items.length : 1);
    for (const it of items) await startWorkflow(it.instanceId, it.jobId, it.runNo);
  };
  // eslint-disable-next-line prefer-const
  let queue: QueueEmulator;
  const admission: AdmissionDeps = {
    jobs: jobsMetered,
    ledger,
    clock: loop,
    scheduler: { ...DEFAULT_SCHEDULER_CONFIG, policy: o.policy === "fifo" ? "fifo" : "sjf-aging" },
    startWorkflows,
    // One page per call, as the port says; "sweep-ignores-status" plants a sweep that never sees an ended instance.
    instanceStatus: async (ids) => {
      meter.add(1);
      return ids.map((id) => (o.plantBug === "sweep-ignores-status" ? "running" : wf.status(id)));
    },
    enqueue: (jobId) => queue.send({ jobId }),
  };
  /** The same admission, as seen by a consumer or cron that can die before any of its writes. */
  const crashy = crashingAdmission(admission, faults);

  /** Without admission control: every job starts the moment its message arrives. */
  const startImmediately = async (msg: { jobId: string }) => {
    const job = await jobs.get(msg.jobId);
    if (!job || job.state !== "queued") return;
    const t = transition(job, "running", { nowMs: loop.nowMs() });
    if (!t.ok) return;
    if (!(await jobs.putIf(t.job, { state: "queued", runNo: job.runNo }))) return;
    await startWorkflow(instanceIdFor(job), job.id, job.runNo);
  };
  queue = new QueueEmulator(loop, faults, (m) =>
    meter.run(`deliver ${m.jobId}`, async () => {
      if (admitted) await onQueueMessage(m, crashy);
      else await startImmediately(m);
    }));

  if (checked && localLedger) {
    provider.onCall = async (jobId) => {
      if (parseAskReservationId(jobId)) {
        if (localLedger.peek().reservation(jobId)?.status !== "open") violate("admitted-before-spend", `model call for question ${jobId} without an open hold`);
        return;
      }
      const job = await jobs.get(jobId);
      const r = job ? localLedger.peek().reservation(reservationIdFor(job)) : undefined;
      if (!job || !r || r.status !== "open" || r.grantedMn < job.estimateMn) {
        violate("admitted-before-spend", `model call for ${jobId} without an open reservation of its full estimate`);
      }
    };
  }

  // --- the ledger's own spend per day, sampled after every operation that can change it ---
  const ledgerByDay = new Map<string, number>();
  const sampleLedger = () => {
    if (!localLedger) return;
    const p = localLedger.peek();
    ledgerByDay.set(p.day, Math.max(ledgerByDay.get(p.day) ?? 0, p.committedMn));
  };

  // --- workload and crons ---
  const uploads = generateWorkload(rng.fork("workload"), o.seed, START_MS, o.days);
  const submitted = new Set<string>();
  for (const u of uploads) {
    loop.at(u.atMs, `upload ${u.manifest.contentHash.slice(0, 8)}${u.duplicate ? " (dup)" : ""}`, () => meter.run("upload", async () => {
      const r = await onIngestRequest({ apiKey: u.apiKey, manifest: u.manifest, chunkAudio: declaredAudio(u.manifest) }, { ...admission, pricing: DEFAULT_INGEST_CONFIG.pricing, models: DEFAULT_INGEST_CONFIG.models });
      if (!r.ok) violate("upload-accepted", `valid upload refused: ${r.error}`);
      else submitted.add(r.jobId);
    }));
  }
  // The workload may be more than the Free plan can ingest in the upload window (one tenant is capped at
  // its key quota per day). Run long enough for the whole backlog to drain at full budget, plus slack.
  const est = (u: (typeof uploads)[number]) =>
    estimateJobMn(config.pricing, {
      chunkSeconds: u.manifest.chunks.map((c) => c.durationSec),
      transcribeModel: DEFAULT_INGEST_CONFIG.models.transcribe,
      llmModel: DEFAULT_INGEST_CONFIG.models.llm,
      embedModel: DEFAULT_INGEST_CONFIG.models.embed,
    }).totalMn;
  const perKey = new Map<string, number>();
  for (const u of uploads) if (!u.duplicate) perKey.set(u.apiKey, (perKey.get(u.apiKey) ?? 0) + est(u));
  const total = [...perKey.values()].reduce((a, b) => a + b, 0);
  // Questions share the key quota, so a key may ingest only what its questions leave of it (M6).
  const keyIngestMn = DEFAULT_LEDGER_CONFIG.keyQuotaMn - (checked ? DEFAULT_LEDGER_CONFIG.queryReserveMn : 0);
  const drainDays = Math.ceil(Math.max(total / poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest"), ...[...perKey.values()].map((v) => v / keyIngestMn)));
  // +1: a manual retry after a failure costs up to a day.
  const horizonDays = o.days + drainDays + SETTLE_DAYS + 1;
  const endMs = START_MS + horizonDays * DAY_MS;
  // A user who retries a failed job an hour after it fails, up to three times.
  const retries = new Map<string, number>();
  let manualRetries = 0;
  const retryFailed = async () => {
    for (const j of await jobs.listByState(["failed"])) {
      if (loop.nowMs() - j.updatedAtMs < 3_600_000 || (retries.get(j.id) ?? 0) >= 3) continue;
      if ((await onRetry({ jobId: j.id }, admission)).ok) {
        retries.set(j.id, (retries.get(j.id) ?? 0) + 1);
        manualRetries++;
      }
    }
  };
  // A job whose instance ended must leave "running" within one sweep of each page, plus an hour of slack.
  const stranded = new Set<string>();
  const checkStranded = async () => {
    const running = await jobs.listByState(["running"]);
    const boundMs = SWEEP_PERIOD_MS * Math.max(1, Math.ceil(running.length / PASS_PAGE)) + 3_600_000;
    for (const j of running) {
      const inst = wf.instances.get(instanceIdFor(j));
      if (!inst || inst.endedAtMs === undefined || stranded.has(j.id)) continue;
      if (loop.nowMs() - inst.endedAtMs > boundMs) {
        stranded.add(j.id);
        violate("no-stranded-running", `${j.id} still running ${Math.round((loop.nowMs() - inst.endedAtMs) / 60_000)} min after instance ${instanceIdFor(j)} ended ${inst.status}`);
      }
    }
  };
  const survive = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      if (!(e instanceof SimulatedCrash)) throw e; // a crashed cron pass simply runs again next time
    }
  };
  // --- questions (M6): only under admission control; the naive baseline has no ledger to hold them ---
  const questions = { asked: 0, answer: 0, not_found: 0, retrieved: 0, budget: 0, failed: 0, embeddingCached: 0, abandoned: 0 };
  const cache = metered(new MemoryEmbeddingCache(), meter);
  const queryPool = poolBudgetMn(DEFAULT_LEDGER_CONFIG, "query");
  const abandonRng = rng.fork("abandon");
  const keysInUse = [...new Set(uploads.map((u) => u.apiKey))].sort();
  /** The question's ledger: dies for good at its abandonAt-th call, and with the planted bug never releases. */
  const askLedger = (abandonAt: number | null, held: { id: string | null; dead: boolean }): Ledger => {
    let calls = 0;
    let dead = false;
    const gate = (where: string) => {
      calls++;
      if (dead || calls === abandonAt) {
        dead = true;
        held.dead = true;
        throw new SimulatedCrash(`question ${where}`);
      }
    };
    const l = ledger;
    return {
      ...l,
      reserve: async (x) => (gate("reserve"), (held.id = x.id), l.reserve(x)),
      extend: async (x) => (gate("extend"), l.extend(x)),
      beginAttempt: async (x) => (gate("beginAttempt"), l.beginAttempt(x)),
      commitAttempt: async (x) => (gate("commitAttempt"), l.commitAttempt(x)),
      release: async (x) => {
        gate("release");
        return o.plantBug === "ask-skips-release" ? { ok: true as const, replay: false, releasedMn: 0 } : l.release(x);
      },
      expireAttempts: () => l.expireAttempts(),
      reservationStatus: (x) => l.reservationStatus(x),
      admissionView: (x) => l.admissionView(x),
      reserveMany: (x) => l.reserveMany(x),
      releaseMany: (x) => l.releaseMany(x),
      openReservations: () => l.openReservations(),
      ingestAvailableMn: () => l.ingestAvailableMn(),
      keyAvailableMn: (k) => l.keyAvailableMn(k),
      snapshot: () => l.snapshot(),
    };
  };
  /** Citations and retrieved chunks must come from the asker's own ready jobs. */
  const checkOwnKey = async (asker: string, r: AskResult) => {
    const cited = r.kind === "answer" ? r.citations : r.kind === "retrieved" ? r.chunks : [];
    for (const c of cited) {
      const job = await jobsInner.get(c.jobId);
      if (!job || job.apiKey !== asker || job.state !== "ready") violate("ask-own-key", `${asker} was given ${c.jobId} (${job ? `${job.apiKey}, ${job.state}` : "no such job"})`);
    }
  };
  if (checked && localLedger) {
    const qs = generateQuestions(rng.fork("questions"), uploads, START_MS, o.days);
    qs.forEach((q, i) => {
      loop.at(q.atMs, `ask ${q.apiKey}`, () => meter.run("ask", async () => {
        questions.asked++;
        const abandonAt = faults.roll("askAbandoned") ? abandonRng.int(1, 6) : null; // dies at one of its first six ledger calls
        const held = { id: null as string | null, dead: false };
        const deps: AskDeps = { ledger: askLedger(abandonAt, held), models, vectors: vectorsMetered, jobs: jobsMetered, cache, clock: loop, pricing: config.pricing, config: DEFAULT_ASK_CONFIG };
        // The planted mix-up hands runAsk the next key's name; the invariants still judge by the real asker.
        const asKey = o.plantBug === "ask-ignores-key" ? keysInUse[(keysInUse.indexOf(q.apiKey) + 1) % keysInUse.length]! : q.apiKey;
        let r: AskResult;
        try {
          r = await runAsk({ apiKey: asKey, requestId: `sq${i}`, params: { question: q.question, mode: q.mode, topK: q.topK, rerank: q.rerank, minScore: null } }, deps);
        } catch (e) {
          if (!(e instanceof SimulatedCrash)) throw e;
          questions.abandoned++; // the request died; its hold is the sweep's to release
          return;
        }
        if (held.dead) {
          questions.abandoned++; // runAsk returned a ledger failure, but the request was gone: the sweep releases its hold
          return;
        }
        questions[r.kind]++;
        if ("embeddingCached" in r && r.embeddingCached) questions.embeddingCached++;
        if (held.id && (await localLedger.reservationStatus(held.id)) === "open") violate("ask-released", `${held.id} still open after the question returned ${r.kind}`);
        await checkOwnKey(q.apiKey, r);
        const v = localLedger.peek();
        const qp = v.pool("query");
        if (qp.committedMn + qp.heldMn > queryPool + v.overrunMn) violate("query-pool-accounting", `${v.day}: query committed ${qp.committedMn} + held ${qp.heldMn} > pool ${queryPool} + overrun ${v.overrunMn}`);
        sampleLedger();
      }));
    });
  }
  /** A question's hold is released within the stale time, one sweep period, and an hour of slack. */
  const strandedAsks = new Set<string>();
  const checkAsksReleased = async () => {
    if (!localLedger) return;
    for (const rid of await localLedger.openReservations()) {
      const q = parseAskReservationId(rid);
      if (!q || strandedAsks.has(rid)) continue;
      if (loop.nowMs() - q.startedAtMs > DEFAULT_ASK_CONFIG.staleAfterMs + SWEEP_PERIOD_MS + 3_600_000) {
        strandedAsks.add(rid);
        violate("ask-released", `${rid} still open ${Math.round((loop.nowMs() - q.startedAtMs) / 60_000)} min after the question started`);
      }
    }
  };

  for (let t = START_MS + 15 * 60_000; t < endMs; t += 15 * 60_000) {
    loop.at(t, "cron sweep", () => meter.run("cron sweep", async () => {
      await ledger.expireAttempts();
      if (admitted) await survive(() => onSweep(crashy));
      if (admitted) await checkStranded();
      if (admitted) await checkAsksReleased();
      await retryFailed();
      sampleLedger();
    }));
  }
  for (let d = 1; d < horizonDays; d++) {
    loop.at(START_MS + d * DAY_MS - 1, "sample ledger", () => sampleLedger());
    if (admitted) loop.at(START_MS + d * DAY_MS, "cron reset", () => meter.run("cron reset", () => survive(() => onReset(crashy))));
  }
  const origCommit = ledgerRaw.commitAttempt.bind(ledgerRaw); // the raw ledger, so the metered proxy counts each commit once
  ledgerRaw.commitAttempt = async (a) => {
    const r = await origCommit(a);
    sampleLedger();
    return r;
  };

  await loop.run(endMs);
  sampleLedger();

  // --- end-of-run invariants ---
  const isAsk = (id: string) => parseAskReservationId(id) !== null;
  for (const e of loop.errors) violate("sim-error", e.message);
  for (const x of meter.over) violate("calls-per-invocation", `${x.label}: ${x.calls} Cloudflare calls in one invocation (limit 50)`);
  const allJobs = jobsInner.all();
  const stored = vectorsInner.all();
  const byJob = new Map<string, VectorRecord[]>();
  for (const v of stored) byJob.set(v.metadata.jobId, [...(byJob.get(v.metadata.jobId) ?? []), v]);
  const known = new Map<string, Job>(allJobs.map((j) => [j.id, j]));
  const keyOf = (id: string) => parseAskReservationId(id)?.apiKey ?? known.get(id)?.apiKey ?? "?";

  for (const job of allJobs) {
    if (job.state === "ready") {
      const want = expectedFor(job);
      const ids = expectedIds(job);
      const have = byJob.get(job.id) ?? [];
      const haveIds = new Set(have.map((v) => v.id));
      if (have.length !== ids.length || ids.some((id) => !haveIds.has(id))) {
        violate("exactly-once-vectors", `${job.id}: ${have.length} vectors stored, ${ids.length} expected`);
      }
      for (const v of have) {
        const c = want[v.metadata.chunkIndex];
        if (!c || v.id !== ids[v.metadata.chunkIndex] || v.metadata.text !== c.text || v.metadata.startSec !== c.startSec || v.metadata.endSec !== c.endSec) {
          violate("exactly-once-vectors", `${job.id}: vector ${v.id} does not match chunk ${v.metadata.chunkIndex}`);
        } else if (JSON.stringify(v.values) !== JSON.stringify(syntheticEmbedding(c.text))) {
          violate("vector-values-match-chunk", `${job.id}: vector for chunk ${v.metadata.chunkIndex} holds another chunk's embedding`);
        }
      }
    } else if (job.state === "failed") {
      violate("unrecovered-failure", `${job.id} failed at ${job.failure?.step} after ${retries.get(job.id) ?? 0} retries: ${job.failure?.error}`);
    } else if (job.state !== "rejected") {
      violate("settled", `${job.id} still ${job.state} after ${horizonDays} days (backlog drains in ${drainDays} at full budget)`);
    }
  }
  for (const v of stored) {
    const job = known.get(v.metadata.jobId);
    if (!job || !new Set(expectedIds(job)).has(v.id)) violate("no-orphan-vectors", `vector ${v.id} belongs to no job's expected set`);
  }
  for (const id of submitted) if (!known.has(id)) violate("no-lost-jobs", `accepted upload ${id} has no job`);
  // An instance the platform killed is expected (the sweep fails its job); any other error is a bug.
  for (const [id, inst] of wf.instances) if (inst.status === "errored" && !inst.killed) violate("instance-errored", `${id}: ${inst.error}`);
  if (localLedger) {
    for (const job of allJobs) {
      if (job.state !== "ready" && job.state !== "failed" && job.state !== "rejected") continue;
      for (let run = 1; run <= job.runNo; run++) {
        const r = localLedger.peek().reservation(reservationIdFor({ id: job.id, runNo: run }));
        if (r?.status === "open") violate("no-leaked-holds", `${job.id} is ${job.state} but run ${run} still holds ${r.heldMn} mN`);
      }
    }
  }

  if (checked && provider.refusals > 0) violate("no-provider-refusals", `${provider.refusals} model calls refused for budget`);
  const queueLimit = LIMITS["queues.opsPerDay"]!.value as number;
  const queueOpsMaxDay = Math.max(0, ...queue.opsByDay.values());
  if (queueOpsMaxDay > queueLimit) violate("queue-ops-under-free-limit", `${queueOpsMaxDay} queue operations in one day`);
  const meterTotal = [...provider.meterMn.values()].reduce((a, b) => a + b, 0);
  const ledgerTotal = [...ledgerByDay.values()].reduce((a, b) => a + b, 0);
  if (localLedger && ledgerTotal < meterTotal) violate("ledger-not-below-meter", `ledger recorded ${ledgerTotal} mN, provider billed ${meterTotal} mN`);
  // With no query traffic in M2, what the provider billed in a day must fit the ingestion pool. (The
  // provider's own 10,000 N cap cannot catch an over-admission of up to the query reserve.)
  if (checked) {
    const pool = poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest");
    for (const [day, mn] of provider.billedPerDay((id) => !isAsk(id))) if (mn > pool) violate("ingest-spend-within-pool", `${day}: ${mn} mN billed against a ${pool} mN pool`);
    for (const [day, mn] of provider.billedPerDay(isAsk)) if (mn > queryPool) violate("query-pool-accounting", `${day}: questions billed ${mn} mN against a ${queryPool} mN pool`);
    const keyMax = provider.maxKeyBilledInDay(keyOf);
    if (keyMax > DEFAULT_LEDGER_CONFIG.keyQuotaMn) violate("tenant-within-key-quota", `one tenant billed ${keyMax} mN in a day against a ${DEFAULT_LEDGER_CONFIG.keyQuotaMn} mN quota`);
  }

  // --- metrics ---
  const ready = allJobs.filter((j) => j.state === "ready");
  const hours = ready.map((j) => (j.updatedAtMs - j.enqueuedAtMs) / 3_600_000);
  const readyByDay = Array.from({ length: horizonDays }, () => 0);
  for (const j of ready) readyByDay[Math.min(readyByDay.length - 1, Math.floor((j.updatedAtMs - START_MS) / DAY_MS))]!++;
  let pauses = 0;
  for (const inst of wf.instances.values()) if ([...inst.checkpoints.keys()].some((k) => k.startsWith("wait:"))) pauses++;
  const metrics: Metrics = {
    uploads: uploads.length,
    jobs: allJobs.length,
    jobsReady: ready.length,
    jobsReadyByDay: readyByDay,
    meanHoursToReady: hours.length ? hours.reduce((a, b) => a + b, 0) / hours.length : 0,
    maxHoursToReady: hours.length ? Math.max(...hours) : 0,
    neuronsBilled: meterTotal / 1000,
    manualRetries,
    neuronsMaxDay: Math.max(0, ...provider.meterMn.values()) / 1000,
    daysIntoQueryReserve: [...provider.meterMn.values()].filter((mn) => mn > poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest")).length,
    maxTenantNeuronsInDay: provider.maxKeyBilledInDay(keyOf) / 1000,
    midJobBudgetPauses: pauses,
    providerRefusals: provider.refusals,
    queueOpsMaxDay,
    ledgerOverMeterNeurons: localLedger ? (ledgerTotal - meterTotal) / 1000 : 0,
    workflowRestarts: [...wf.instances.values()].reduce((n, i) => n + i.restarts, 0),
    maxCallsPerInvocation: meter.worst.calls,
    faultsFired: { ...faults.fired },
    questions,
    neuronsQueryMaxDay: Math.max(0, ...provider.billedPerDay(isAsk).values()) / 1000,
  };
  return { metrics, violations, trace: loop.trace };
}

/** Thrown where a consumer or cron pass "dies". */
class SimulatedCrash extends Error {
  constructor(where: string) {
    super(`simulated crash before ${where}`);
  }
}

/** Wraps admission's writes so that a consumer can die before any one of them. */
function crashingAdmission(a: AdmissionDeps, faults: Faults): AdmissionDeps {
  const maybe = (where: string) => {
    if (faults.roll("consumerCrash")) throw new SimulatedCrash(where);
  };
  return {
    ...a,
    jobs: {
      ...a.jobs,
      putIf: async (j, e) => (maybe("job write"), a.jobs.putIf(j, e)),
      putIfMany: async (items) => (maybe("job writes"), a.jobs.putIfMany(items)),
    },
    ledger: {
      reserve: async (x) => (maybe("reserve"), a.ledger.reserve(x)),
      extend: (x) => a.ledger.extend(x),
      beginAttempt: (x) => a.ledger.beginAttempt(x),
      commitAttempt: (x) => a.ledger.commitAttempt(x),
      expireAttempts: () => a.ledger.expireAttempts(),
      release: async (x) => (maybe("release"), a.ledger.release(x)),
      reservationStatus: (x) => a.ledger.reservationStatus(x),
      admissionView: (x) => a.ledger.admissionView(x),
      reserveMany: async (x) => (maybe("reserve"), a.ledger.reserveMany(x)),
      releaseMany: async (x) => (maybe("release"), a.ledger.releaseMany(x)),
      openReservations: () => a.ledger.openReservations(),
      ingestAvailableMn: () => a.ledger.ingestAvailableMn(),
      keyAvailableMn: (k) => a.ledger.keyAvailableMn(k),
      snapshot: () => a.ledger.snapshot(),
    },
    startWorkflows: async (items) => (maybe("start"), a.startWorkflows(items)),
    instanceStatus: (ids) => a.instanceStatus(ids),
  };
}
