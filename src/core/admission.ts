/**
 * What happens before a Workflow starts: content-level dedup at upload, scheduling passes on every
 * queue message and at every UTC reset, and a periodic sweep.
 *
 * A pass reserves each started job's whole estimate, marks it running, then starts its Workflow. A
 * crash can stop a pass between any two of those, so every pass first resumes jobs that already hold
 * their reservation, a running job's start is re-issued on redelivery and by the sweep, and every
 * state change is a compare-and-set. Deferred jobs wait in the job store, not in the queue, so
 * deferral costs no queue operations.
 *
 * Every handler makes a fixed number of calls, however many jobs are waiting: the Free plan allows
 * 50 per invocation. A pass looks at one page of the oldest queued jobs, and at the oldest deferred
 * jobs plus each tenant's oldest few (so one tenant's stuck backlog cannot hide another tenant's
 * jobs from the scheduler). If queued jobs were left behind it sends one follow-up message, before
 * writing anything, so the next page gets its own invocation even if this one dies.
 */
import { validateManifest, type ChunkManifest, checkMeasured, type ChunkAudio } from "./chunking";
import { DEFAULT_ASK_CONFIG, parseAskReservationId } from "./ask";
import { nextUtcResetMs, type Clock } from "./clock";
import { KEY_NAME, jobIdFor } from "./ids";
import { reservationIdFor, type IngestConfig } from "./ingest";
import { transition, type Job, type JobState } from "./job-state";
import { estimateJobMn, type PricingTable } from "./pricing";
import type { JobStore, Ledger } from "./ports";
import { decide, type SchedulerConfig } from "./scheduler";

/** Jobs considered per page; a pass reads at most one page of queued and one of deferred jobs. */
export const PASS_PAGE = 20;
/** The deferred page also holds each tenant's oldest few, so one tenant's backlog cannot hide another's. */
export const KEY_PAGE = 3;
/** The sweep cron's period. Each run looks at a different page of running jobs and open holds. */
export const SWEEP_PERIOD_MS = 15 * 60_000;

/** The page of `list` a sweep at `nowMs` looks at: successive sweeps rotate through every page. */
function rotatingPage<T>(list: T[], nowMs: number): T[] {
  if (list.length <= PASS_PAGE) return list;
  const pages = Math.ceil(list.length / PASS_PAGE);
  const i = Math.floor(nowMs / SWEEP_PERIOD_MS) % pages;
  return list.slice(i * PASS_PAGE, (i + 1) * PASS_PAGE);
}

export interface WorkflowStart {
  instanceId: string;
  jobId: string;
  runNo: number;
}

/** A Workflow instance's status as the platform reports it; "unknown" when no such instance exists. */
export type InstanceStatus = "queued" | "running" | "paused" | "errored" | "terminated" | "complete" | "waiting" | "waitingForPause" | "unknown";

/** Statuses after which an instance will never run again, so its job would stay running forever. */
const ENDED_ERROR: Partial<Record<InstanceStatus, string>> = {
  errored: "instance errored",
  terminated: "instance terminated",
  complete: "instance complete without finalising",
};

export interface AdmissionDeps {
  jobs: JobStore;
  ledger: Ledger;
  clock: Clock;
  scheduler: SchedulerConfig;
  /** One call for many instances; ids that already exist are no-ops (Workflows createBatch). */
  startWorkflows(items: WorkflowStart[]): Promise<void>;
  /** Index-aligned with instanceIds. One call for a whole page of running jobs. */
  instanceStatus(instanceIds: string[]): Promise<InstanceStatus[]>;
  enqueue(jobId: string): Promise<void>;
  /** A question's hold older than this is released by the sweep (M6). Default DEFAULT_ASK_CONFIG.staleAfterMs. */
  askStaleAfterMs?: number;
}

export function instanceIdFor(job: Pick<Job, "id" | "runNo">): string {
  return `${job.id}-run${job.runNo}`;
}

const startOf = (job: Pick<Job, "id" | "runNo">): WorkflowStart => ({ instanceId: instanceIdFor(job), jobId: job.id, runNo: job.runNo });

export async function onIngestRequest(
  req: { apiKey: string; manifest: ChunkManifest; chunkAudio: ChunkAudio[] },
  deps: AdmissionDeps & { pricing: PricingTable; models: IngestConfig["models"] },
): Promise<{ ok: true; jobId: string; existing: boolean } | { ok: false; error: string }> {
  const v = validateManifest(req.manifest);
  if (!v.ok) return v;
  if (!KEY_NAME.test(req.apiKey)) return { ok: false, error: "invalid key name" };
  const measured = checkMeasured(req.manifest, req.chunkAudio);
  if (!measured.ok) return { ok: false, error: measured.error };
  const existing = await deps.jobs.byContentHash(req.apiKey, req.manifest.contentHash);
  if (existing) return { ok: true, jobId: existing.id, existing: true };
  const nowMs = deps.clock.nowMs();
  const job: Job = {
    id: jobIdFor(req.apiKey, req.manifest.contentHash),
    contentHash: req.manifest.contentHash,
    apiKey: req.apiKey,
    manifest: req.manifest,
    chunkAudio: req.chunkAudio.map((a) => ({ sha256: a.sha256, measuredSec: a.measuredSec })),
    state: "queued",
    runNo: 1,
    estimateMn: estimateJobMn(deps.pricing, {
      chunkSeconds: req.chunkAudio.map((a) => a.measuredSec),
      transcribeModel: deps.models.transcribe,
      llmModel: deps.models.llm,
      embedModel: deps.models.embed,
    }).totalMn,
    enqueuedAtMs: nowMs,
    updatedAtMs: nowMs,
    eligibleAfterMs: null,
    failure: null,
  };
  // A concurrent upload of the same content loses the insert and gets the existing job.
  if (!(await deps.jobs.insert(job))) return { ok: true, jobId: job.id, existing: true };
  await deps.enqueue(job.id);
  return { ok: true, jobId: job.id, existing: false };
}

export interface PassResult {
  started: string[];
  deferred: string[];
  rejected: string[];
}

async function schedulingPass(deps: AdmissionDeps): Promise<PassResult> {
  const { jobs, ledger, clock } = deps;
  const nowMs = clock.nowMs();
  const out: PassResult = { started: [], deferred: [], rejected: [] };

  const queuedPlusOne = await jobs.listByState(["queued"], PASS_PAGE + 1);
  const queued = queuedPlusOne.slice(0, PASS_PAGE);
  const nextPage = queuedPlusOne[PASS_PAGE];
  const deferredPage = await jobs.listByState(["deferred"], PASS_PAGE, KEY_PAGE);
  const page = [...queued, ...deferredPage];
  if (page.length === 0) return out;
  // Queued jobs beyond this page get their own pass, in their own invocation. Sent first, so a crash
  // later in this pass cannot lose it.
  if (nextPage) await deps.enqueue(nextPage.id);

  const view = await ledger.admissionView({
    apiKeys: [...new Set(page.map((j) => j.apiKey))],
    reservationIds: page.map((j) => reservationIdFor(j)),
  });
  const open = new Set(view.open);

  // A job that already holds its reservation was admitted by a pass that died before starting it:
  // resume it, never let it compete against its own hold.
  const resume = page.filter((j) => open.has(reservationIdFor(j)));
  const pending = page.filter((j) => !open.has(reservationIdFor(j)));
  const d = decide(deps.scheduler, {
    nowMs,
    ingestAvailableMn: view.ingestAvailableMn,
    keyAvailableMn: view.keyAvailableMn,
    pending: pending.map((j) => ({ id: j.id, apiKey: j.apiKey, estimateMn: j.estimateMn, enqueuedAtMs: j.enqueuedAtMs })),
  });
  const byId = new Map(page.map((j) => [j.id, j]));
  const eligibleAfterMs = nextUtcResetMs(nowMs);

  const toStart = d.start.map((id) => byId.get(id)!);
  const reserved = toStart.length
    ? await ledger.reserveMany(toStart.map((j) => ({ id: reservationIdFor(j), pool: "ingest" as const, apiKey: j.apiKey, amountMn: j.estimateMn })))
    : [];

  const writes: { job: Job; expected: { state: JobState; runNo: number }; outcome: keyof PassResult }[] = [];
  const write = (job: Job, to: JobState, outcome: keyof PassResult) => {
    if (to === "deferred" && job.state === "deferred" && job.eligibleAfterMs === eligibleAfterMs) {
      out.deferred.push(job.id); // nothing changed: no write
      return;
    }
    const t = transition(job, to, to === "deferred" ? { nowMs, eligibleAfterMs } : { nowMs });
    if (t.ok) writes.push({ job: t.job, expected: { state: job.state, runNo: job.runNo }, outcome });
  };
  for (const j of resume) write(j, "running", "started");
  toStart.forEach((j, i) => write(j, reserved[i]!.ok ? "running" : "deferred", reserved[i]!.ok ? "started" : "deferred"));
  for (const x of d.defer) write(byId.get(x.id)!, "deferred", "deferred");
  for (const x of d.reject) write(byId.get(x.id)!, "rejected", "rejected");

  const applied = writes.length ? await jobs.putIfMany(writes.map(({ job, expected }) => ({ job, expected }))) : [];
  const starts: WorkflowStart[] = [];
  writes.forEach((w, i) => {
    if (!applied[i]) return; // another writer moved the job first
    out[w.outcome].push(w.job.id);
    if (w.outcome === "started") starts.push(startOf(w.job));
  });
  if (starts.length) await deps.startWorkflows(starts);
  return out;
}

/**
 * Queue consumer. A message for a running job may be a redelivery after a consumer died between
 * marking it running and starting its instance, so the start is re-issued (it is idempotent).
 */
export async function onQueueMessage(msg: { jobId: string }, deps: AdmissionDeps): Promise<"started" | "deferred" | "rejected" | "ignored"> {
  const job = await deps.jobs.get(msg.jobId);
  if (!job) return "ignored";
  if (job.state === "running") {
    await deps.startWorkflows([startOf(job)]);
    return "started";
  }
  if (job.state !== "queued") return "ignored";
  const r = await schedulingPass(deps);
  if (r.started.includes(msg.jobId)) return "started";
  if (r.rejected.includes(msg.jobId)) return "rejected";
  return "deferred";
}

/** Cron at 00:00 UTC: the allocation is whole again, so reconsider everything waiting. */
export function onReset(deps: AdmissionDeps): Promise<PassResult> {
  return schedulingPass(deps);
}

/**
 * Periodic safety net (cron every 15 minutes): re-issue the start of running jobs, in case an
 * admission crashed before starting them, and release holds left open on finished jobs (a release
 * whose step ran out of retries, or an instance that died before releasing). Constant calls: each run
 * handles one page of running jobs and one page of open holds, and successive runs rotate through
 * every page, so nothing is hidden behind the first twenty for more than a few runs.
 */
export async function onSweep(deps: AdmissionDeps): Promise<{ restarted: string[]; released: string[]; ended: string[] }> {
  const { jobs, ledger } = deps;
  const out = { restarted: [] as string[], released: [] as string[], ended: [] as string[] };

  const nowMs = deps.clock.nowMs();
  const running = rotatingPage(await jobs.listByState(["running"]), nowMs);
  if (running.length) {
    // An instance that does not exist (its start was lost) is started again; one the platform ended
    // fails its job, so the hold is released below and the user can retry. Others are left alone.
    const statuses = await deps.instanceStatus(running.map(instanceIdFor));
    const lost = running.filter((_, i) => statuses[i] === "unknown");
    if (lost.length) {
      await deps.startWorkflows(lost.map(startOf));
      out.restarted.push(...lost.map((j) => j.id));
    }
    const ended: { job: Job; expected: { state: JobState; runNo: number } }[] = [];
    running.forEach((j, i) => {
      const error = ENDED_ERROR[statuses[i]!];
      if (!error) return;
      const t = transition(j, "failed", { nowMs, failure: { step: "workflow", error } });
      if (t.ok) ended.push({ job: t.job, expected: { state: "running", runNo: j.runNo } });
    });
    if (ended.length) {
      const written = await jobs.putIfMany(ended);
      ended.forEach((e, i) => {
        if (written[i]) out.ended.push(e.job.id);
      });
    }
  }

  const allOpen = rotatingPage(await ledger.openReservations(), nowMs);
  // A question's hold (M6) is abandoned once it is older than the attempt timeout plus a margin: the
  // request that held it died. Releasing it first presumes any open attempt spent (releaseMany).
  const staleAfterMs = deps.askStaleAfterMs ?? DEFAULT_ASK_CONFIG.staleAfterMs;
  const staleAsks = allOpen.filter((rid) => {
    const q = parseAskReservationId(rid);
    return q !== null && q.startedAtMs + staleAfterMs < nowMs;
  });
  const openIds = allOpen.filter((rid) => parseAskReservationId(rid) === null);
  const jobIdOf = (rid: string) => rid.slice(0, rid.lastIndexOf(":run"));
  const holders = new Map((openIds.length ? await jobs.getMany([...new Set(openIds.map(jobIdOf))]) : []).map((j) => [j.id, j]));
  const finished = new Set<JobState>(["ready", "failed", "rejected"]);
  const toRelease = openIds.filter((rid) => {
    const j = holders.get(jobIdOf(rid));
    // Finished jobs, and runs older than the job's current run, hold budget they will never spend.
    return j !== undefined && (finished.has(j.state) || Number(rid.slice(rid.lastIndexOf(":run") + 4)) < j.runNo);
  });
  toRelease.push(...staleAsks);
  if (toRelease.length) {
    const results = await ledger.releaseMany(toRelease);
    toRelease.forEach((rid, i) => {
      const r = results[i]!;
      if (r.ok && !r.replay) out.released.push(rid);
    });
  }
  return out;
}

/** POST /v1/jobs/:id/retry: a failed job starts a new run, resuming from its stored outputs. */
export async function onRetry(req: { jobId: string }, deps: AdmissionDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  const job = await deps.jobs.get(req.jobId);
  if (!job) return { ok: false, error: "unknown job" };
  const t = transition(job, "queued", { nowMs: deps.clock.nowMs() });
  if (!t.ok) return { ok: false, error: `cannot retry a ${job.state} job` };
  if (!(await deps.jobs.putIf(t.job, { state: job.state, runNo: job.runNo }))) return { ok: false, error: "job changed concurrently; try again" };
  await deps.enqueue(job.id);
  return { ok: true };
}
