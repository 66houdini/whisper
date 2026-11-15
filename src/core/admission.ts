/**
 * What happens before a Workflow starts: content-level dedup at upload, scheduling passes on every
 * queue message and at every UTC reset, and a periodic sweep.
 *
 * A pass considers every queued and deferred job, asks the scheduler which fit, and for each one it
 * starts: reserves the whole estimate, marks the job running, then starts its Workflow. A crash can
 * stop a pass between any two of those, so every pass first resumes jobs that already hold their
 * reservation, a running job's start is re-issued on redelivery and by the sweep, and every state
 * change is a compare-and-set. Deferred jobs wait in the job store, not in the queue, so deferral
 * costs no queue operations.
 */
import { validateManifest, type ChunkManifest } from "./chunking";
import { nextUtcResetMs, type Clock } from "./clock";
import { jobIdFor } from "./ids";
import { reservationIdFor, type IngestConfig } from "./ingest";
import { transition, type Job } from "./job-state";
import { estimateJobMn, type PricingTable } from "./pricing";
import type { JobStore, Ledger } from "./ports";
import { decide, type SchedulerConfig } from "./scheduler";

export interface AdmissionDeps {
  jobs: JobStore;
  ledger: Ledger;
  clock: Clock;
  scheduler: SchedulerConfig;
  /** Must be a no-op for an instance id that already exists (the M4 adapter catches the duplicate). */
  startWorkflow(instanceId: string, jobId: string, runNo: number): Promise<void>;
  enqueue(jobId: string): Promise<void>;
}

export function instanceIdFor(job: Pick<Job, "id" | "runNo">): string {
  return `${job.id}-run${job.runNo}`;
}

export async function onIngestRequest(
  req: { apiKey: string; manifest: ChunkManifest },
  deps: AdmissionDeps & { pricing: PricingTable; models: IngestConfig["models"] },
): Promise<{ ok: true; jobId: string; existing: boolean } | { ok: false; error: string }> {
  const v = validateManifest(req.manifest);
  if (!v.ok) return v;
  const existing = await deps.jobs.byContentHash(req.manifest.contentHash);
  if (existing) return { ok: true, jobId: existing.id, existing: true };
  const nowMs = deps.clock.nowMs();
  const job: Job = {
    id: jobIdFor(req.manifest.contentHash),
    contentHash: req.manifest.contentHash,
    apiKey: req.apiKey,
    manifest: req.manifest,
    state: "queued",
    runNo: 1,
    estimateMn: estimateJobMn(deps.pricing, {
      chunkSeconds: req.manifest.chunks.map((c) => c.durationSec),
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

/** Marks a job running (if it still is what we read) and starts its instance. */
async function launch(deps: AdmissionDeps, job: Job, nowMs: number): Promise<boolean> {
  const t = transition(job, "running", { nowMs });
  if (!t.ok) return false;
  if (!(await deps.jobs.putIf(t.job, { state: job.state, runNo: job.runNo }))) return false;
  await deps.startWorkflow(instanceIdFor(t.job), job.id, job.runNo);
  return true;
}

async function schedulingPass(deps: AdmissionDeps): Promise<PassResult> {
  const { jobs, ledger, clock } = deps;
  const nowMs = clock.nowMs();
  const out: PassResult = { started: [], deferred: [], rejected: [] };
  const all = await jobs.listByState(["queued", "deferred"]);

  // A job that already holds its reservation was admitted by a pass that died before starting it.
  // Resume it; never let it compete against its own hold.
  const pending: Job[] = [];
  for (const job of all) {
    if ((await ledger.reservationStatus(reservationIdFor(job))) === "open") {
      if (await launch(deps, job, nowMs)) out.started.push(job.id);
    } else {
      pending.push(job);
    }
  }

  const keyAvailableMn: Record<string, number> = {};
  for (const j of pending) if (!(j.apiKey in keyAvailableMn)) keyAvailableMn[j.apiKey] = await ledger.keyAvailableMn(j.apiKey);
  const d = decide(deps.scheduler, {
    nowMs,
    ingestAvailableMn: await ledger.ingestAvailableMn(),
    keyAvailableMn,
    pending: pending.map((j) => ({ id: j.id, apiKey: j.apiKey, estimateMn: j.estimateMn, enqueuedAtMs: j.enqueuedAtMs })),
  });
  const byId = new Map(pending.map((j) => [j.id, j]));
  const eligibleAfterMs = nextUtcResetMs(nowMs);

  const defer = async (job: Job) => {
    out.deferred.push(job.id);
    if (job.state === "deferred" && job.eligibleAfterMs === eligibleAfterMs) return;
    const t = transition(job, "deferred", { nowMs, eligibleAfterMs });
    if (t.ok) await jobs.putIf(t.job, { state: job.state, runNo: job.runNo });
  };

  for (const id of d.start) {
    const job = byId.get(id)!;
    const r = await ledger.reserve({ id: reservationIdFor(job), pool: "ingest", apiKey: job.apiKey, amountMn: job.estimateMn });
    if (!r.ok) {
      await defer(job);
      continue;
    }
    if (await launch(deps, job, nowMs)) out.started.push(job.id);
  }
  for (const x of d.defer) await defer(byId.get(x.id)!);
  for (const x of d.reject) {
    const job = byId.get(x.id)!;
    const t = transition(job, "rejected", { nowMs });
    if (t.ok) await jobs.putIf(t.job, { state: job.state, runNo: job.runNo });
    out.rejected.push(x.id);
  }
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
    await deps.startWorkflow(instanceIdFor(job), job.id, job.runNo);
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
 * Periodic safety net (cron every 15 minutes): re-issue the start of every running job, in case an
 * admission crashed before starting it, and release any hold left open on a finished job (a release
 * whose step ran out of retries, or an instance that died before releasing).
 */
export async function onSweep(deps: AdmissionDeps): Promise<{ restarted: string[]; released: string[] }> {
  const { jobs, ledger } = deps;
  const out = { restarted: [] as string[], released: [] as string[] };
  for (const job of await jobs.listByState(["running"])) {
    await deps.startWorkflow(instanceIdFor(job), job.id, job.runNo);
    out.restarted.push(job.id);
  }
  let expired = false;
  for (const job of await jobs.listByState(["ready", "failed", "rejected"])) {
    // A failed job's latest run is released by its own instance; earlier runs and finished jobs are checked here.
    for (let run = 1; run <= job.runNo; run++) {
      const id = reservationIdFor({ id: job.id, runNo: run });
      if ((await ledger.reservationStatus(id)) !== "open") continue;
      if (!expired) {
        await ledger.expireAttempts();
        expired = true;
      }
      const r = await ledger.release({ id });
      if (r.ok && !r.replay) out.released.push(id);
    }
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
