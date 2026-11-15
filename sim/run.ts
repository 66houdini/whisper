/**
 * One simulated run: a seeded workload over several days, the real core admission and ingest logic,
 * emulated Cloudflare services, injected faults, and invariants checked against independent truth.
 */
import { onIngestRequest, onQueueMessage, onReset, type AdmissionDeps } from "../src/core/admission";
import { assembleWords, chunkTranscript, type ChunkManifest, type RetrievalChunk } from "../src/core/chunking";
import { DAY_MS, utcDay } from "../src/core/clock";
import { CHUNKER_VERSION, vectorIdFor } from "../src/core/ids";
import { DEFAULT_INGEST_CONFIG, reservationIdFor, runIngest, type IngestDeps } from "../src/core/ingest";
import { transition, type Job } from "../src/core/job-state";
import { LocalLedger } from "../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG, emptyLedger, poolBudgetMn, type LedgerState, type Ok } from "../src/core/ledger-math";
import { estimateJobMn } from "../src/core/pricing";
import type { JobStore, Ledger, VectorRecord, VectorStore } from "../src/core/ports";
import { mulberry32 } from "../src/core/prng";
import { DEFAULT_SCHEDULER_CONFIG } from "../src/core/scheduler";
import { LIMITS } from "../config/limits";
import { DEFAULT_FAULTS, Faults, type FaultRates } from "./faults";
import { SimLoop } from "./loop";
import { MemoryJobStore, MemoryObjectStore, MemoryVectorStore } from "./memory";
import { MockProvider, syntheticWords } from "./provider";
import { QueueEmulator } from "./queue";
import { generateWorkload } from "./workload";
import { WorkflowEmulator } from "./workflows";

export type Policy = "sjf-aging" | "fifo" | "naive";

/** Deliberate bugs, for proving the simulator can catch them. Test-only. */
// "ledger-bypassed": admission and ingest talk to a ledger that records nothing (a miswired binding).
export type PlantedBug = "unstable-vector-ids" | "reused-attempt-ids" | "ledger-bypassed" | "verify-lies";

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
  /** Jobs that had to pause part-way because budget ran out (the failure mode admission control prevents). */
  midJobBudgetPauses: number;
  providerRefusals: number;
  queueOpsMaxDay: number;
  /** Ledger spend minus provider spend, in Neurons: how far the books over-count (never negative). */
  ledgerOverMeterNeurons: number;
  workflowRestarts: number;
  faultsFired: Record<string, number>;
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
  const objects = new MemoryObjectStore();
  const vectorsInner = new MemoryVectorStore(loop, () => (faults.roll("vectorNeverVisible") ? null : faults.delayMs("vectorVisibilityMaxMs")));
  const localLedger = checked ? new LocalLedger(DEFAULT_LEDGER_CONFIG, loop) : null;
  const ledger: Ledger = localLedger && o.plantBug !== "ledger-bypassed" ? localLedger : new PermissiveLedger();
  const provider = new MockProvider(loop, rng.fork("provider"), faults, {
    capMn: (LIMITS["workersAi.neuronsPerDay"]!.value as number) * 1000,
    pricing: DEFAULT_INGEST_CONFIG.pricing,
    models: DEFAULT_INGEST_CONFIG.models,
  });
  const wf = new WorkflowEmulator(loop, faults, {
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
  const expectedIds = (job: Pick<Job, "contentHash" | "manifest">) => {
    let ids = idCache.get(job.contentHash);
    if (!ids) idCache.set(job.contentHash, (ids = expectedFor(job).map((_, i) => vectorIdFor(job.contentHash, CHUNKER_VERSION, i))));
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
      if (o.plantBug === "verify-lies") return ids.map((id) => ({ id, values: [], metadata: { jobId: "", chunkIndex: 0, startSec: 0, endSec: 0, text: "" } }));
      return vectorsInner.getByIds(ids);
    },
  };
  const jobs: JobStore = {
    get: (id) => jobsInner.get(id),
    insert: (j) => jobsInner.insert(j),
    byContentHash: (h) => jobsInner.byContentHash(h),
    listByState: (s) => jobsInner.listByState(s),
    nextAttemptNo: async (jobId, step) => {
      const n = await jobsInner.nextAttemptNo(jobId, step);
      return o.plantBug === "reused-attempt-ids" ? 1 : n;
    },
    put: async (j) => {
      const prev = await jobsInner.get(j.id);
      if (j.state === "ready" && prev?.state !== "ready") {
        // ready must mean searchable: every vector readable at this moment
        const ids = expectedIds(j);
        const visible = await vectorsInner.getByIds(ids);
        if (visible.length !== ids.length) violate("ready-implies-readable", `${j.id} marked ready with ${ids.length - visible.length} of ${ids.length} vectors not yet readable`);
      }
      return jobsInner.put(j);
    },
  };

  const deps: IngestDeps = { models: provider, vectors, objects, jobs, ledger, clock: loop, config: DEFAULT_INGEST_CONFIG };
  const startWorkflow = (instanceId: string, jobId: string) => wf.create(instanceId, (step) => runIngest(jobId, step, deps));
  // eslint-disable-next-line prefer-const
  let queue: QueueEmulator;
  const admission: AdmissionDeps = {
    jobs,
    ledger,
    clock: loop,
    scheduler: { ...DEFAULT_SCHEDULER_CONFIG, policy: o.policy === "fifo" ? "fifo" : "sjf-aging" },
    startWorkflow,
    enqueue: (jobId) => queue.send({ jobId }),
  };

  /** Without admission control: every job starts the moment its message arrives. */
  const startImmediately = async (msg: { jobId: string }) => {
    const job = await jobs.get(msg.jobId);
    if (!job || job.state !== "queued") return;
    const t = transition(job, "running", { nowMs: loop.nowMs() });
    if (!t.ok) return;
    await jobs.put(t.job);
    await startWorkflow(`${job.id}-run${job.runNo}`, job.id);
  };
  queue = new QueueEmulator(loop, faults, admitted ? (m) => onQueueMessage(m, admission) : startImmediately);

  if (checked && localLedger) {
    provider.onCall = async (jobId) => {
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
    loop.at(u.atMs, `upload ${u.manifest.contentHash.slice(0, 8)}${u.duplicate ? " (dup)" : ""}`, async () => {
      const r = await onIngestRequest({ apiKey: u.apiKey, manifest: u.manifest }, { ...admission, pricing: DEFAULT_INGEST_CONFIG.pricing, models: DEFAULT_INGEST_CONFIG.models });
      if (!r.ok) violate("upload-accepted", `valid upload refused: ${r.error}`);
      else submitted.add(r.jobId);
    });
  }
  // The workload may be more than the Free plan can ingest in the upload window (one tenant is capped at
  // its key quota per day). Run long enough for the whole backlog to drain at full budget, plus slack.
  const est = (u: (typeof uploads)[number]) =>
    estimateJobMn(DEFAULT_INGEST_CONFIG.pricing, {
      chunkSeconds: u.manifest.chunks.map((c) => c.durationSec),
      transcribeModel: DEFAULT_INGEST_CONFIG.models.transcribe,
      llmModel: DEFAULT_INGEST_CONFIG.models.llm,
      embedModel: DEFAULT_INGEST_CONFIG.models.embed,
    }).totalMn;
  const perKey = new Map<string, number>();
  for (const u of uploads) if (!u.duplicate) perKey.set(u.apiKey, (perKey.get(u.apiKey) ?? 0) + est(u));
  const total = [...perKey.values()].reduce((a, b) => a + b, 0);
  const drainDays = Math.ceil(Math.max(total / poolBudgetMn(DEFAULT_LEDGER_CONFIG, "ingest"), ...[...perKey.values()].map((v) => v / DEFAULT_LEDGER_CONFIG.keyQuotaMn)));
  const horizonDays = o.days + drainDays + SETTLE_DAYS;
  const endMs = START_MS + horizonDays * DAY_MS;
  for (let t = START_MS + 15 * 60_000; t < endMs; t += 15 * 60_000) {
    loop.at(t, "cron expire", async () => {
      await ledger.expireAttempts();
      sampleLedger();
    });
  }
  for (let d = 1; d < horizonDays; d++) {
    loop.at(START_MS + d * DAY_MS - 1, "sample ledger", () => sampleLedger());
    if (admitted) loop.at(START_MS + d * DAY_MS, "cron reset", () => onReset(admission));
  }
  const origCommit = ledger.commitAttempt.bind(ledger);
  ledger.commitAttempt = async (a) => {
    const r = await origCommit(a);
    sampleLedger();
    return r;
  };

  await loop.run(endMs);
  sampleLedger();

  // --- end-of-run invariants ---
  for (const e of loop.errors) violate("sim-error", e.message);
  const allJobs = jobsInner.all();
  const stored = vectorsInner.all();
  const byJob = new Map<string, VectorRecord[]>();
  for (const v of stored) byJob.set(v.metadata.jobId, [...(byJob.get(v.metadata.jobId) ?? []), v]);
  const known = new Map<string, Job>(allJobs.map((j) => [j.id, j]));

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
        }
      }
    } else if (job.state === "failed") {
      violate("no-failures", `${job.id} failed at ${job.failure?.step}: ${job.failure?.error}`);
    } else if (job.state !== "rejected") {
      violate("settled", `${job.id} still ${job.state} after ${horizonDays} days (backlog drains in ${drainDays} at full budget)`);
    }
  }
  for (const v of stored) {
    const job = known.get(v.metadata.jobId);
    if (!job || !new Set(expectedIds(job)).has(v.id)) violate("no-orphan-vectors", `vector ${v.id} belongs to no job's expected set`);
  }
  for (const id of submitted) if (!known.has(id)) violate("no-lost-jobs", `accepted upload ${id} has no job`);
  for (const [id, inst] of wf.instances) if (inst.status === "errored") violate("instance-errored", `${id}: ${inst.error}`);

  if (checked && provider.refusals > 0) violate("no-provider-refusals", `${provider.refusals} model calls refused for budget`);
  const queueLimit = LIMITS["queues.opsPerDay"]!.value as number;
  const queueOpsMaxDay = Math.max(0, ...queue.opsByDay.values());
  if (queueOpsMaxDay > queueLimit) violate("queue-ops-under-free-limit", `${queueOpsMaxDay} queue operations in one day`);
  const meterTotal = [...provider.meterMn.values()].reduce((a, b) => a + b, 0);
  const ledgerTotal = [...ledgerByDay.values()].reduce((a, b) => a + b, 0);
  if (localLedger && ledgerTotal < meterTotal) violate("ledger-not-below-meter", `ledger recorded ${ledgerTotal} mN, provider billed ${meterTotal} mN`);
  const capMn = (LIMITS["workersAi.neuronsPerDay"]!.value as number) * 1000;
  for (const [day, mn] of provider.meterMn) if (mn > capMn) violate("provider-under-cap", `${day}: ${mn} mN billed`);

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
    midJobBudgetPauses: pauses,
    providerRefusals: provider.refusals,
    queueOpsMaxDay,
    ledgerOverMeterNeurons: localLedger ? (ledgerTotal - meterTotal) / 1000 : 0,
    workflowRestarts: [...wf.instances.values()].reduce((n, i) => n + i.restarts, 0),
    faultsFired: { ...faults.fired },
  };
  void utcDay;
  return { metrics, violations, trace: loop.trace };
}
