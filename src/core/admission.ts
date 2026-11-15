/**
 * What happens before a Workflow starts: content-level dedup at upload, and scheduling passes on
 * every queue message and at every UTC reset.
 *
 * A pass considers every queued and deferred job, asks the scheduler which fit, and reserves each
 * started job's whole estimate before starting its Workflow. Reserving here, not in the Workflow,
 * means two passes cannot both count the same free budget. Deferred jobs wait in the job store, not
 * in the queue, so deferral costs no queue operations.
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
  /** Must be a no-op for an instance id that already exists (Workflows behaves this way). */
  startWorkflow(instanceId: string, jobId: string): Promise<void>;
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

async function schedulingPass(deps: AdmissionDeps): Promise<PassResult> {
  const { jobs, ledger, clock } = deps;
  const nowMs = clock.nowMs();
  const pending = await jobs.listByState(["queued", "deferred"]);
  const keyAvailableMn: Record<string, number> = {};
  for (const j of pending) if (!(j.apiKey in keyAvailableMn)) keyAvailableMn[j.apiKey] = await ledger.keyAvailableMn(j.apiKey);
  const d = decide(deps.scheduler, {
    nowMs,
    ingestAvailableMn: await ledger.ingestAvailableMn(),
    keyAvailableMn,
    pending: pending.map((j) => ({ id: j.id, apiKey: j.apiKey, estimateMn: j.estimateMn, enqueuedAtMs: j.enqueuedAtMs })),
  });
  const byId = new Map(pending.map((j) => [j.id, j]));
  const out: PassResult = { started: [], deferred: [], rejected: [] };
  const eligibleAfterMs = nextUtcResetMs(nowMs);

  const defer = async (job: Job) => {
    out.deferred.push(job.id);
    if (job.state === "deferred" && job.eligibleAfterMs === eligibleAfterMs) return;
    const t = transition(job, "deferred", { nowMs, eligibleAfterMs });
    if (t.ok) await jobs.put(t.job);
  };

  for (const id of d.start) {
    const job = byId.get(id)!;
    const r = await ledger.reserve({ id: reservationIdFor(job), pool: "ingest", apiKey: job.apiKey, amountMn: job.estimateMn });
    if (!r.ok) {
      await defer(job);
      continue;
    }
    const t = transition(job, "running", { nowMs });
    if (!t.ok) continue;
    await jobs.put(t.job);
    await deps.startWorkflow(instanceIdFor(t.job), job.id);
    out.started.push(job.id);
  }
  for (const x of d.defer) await defer(byId.get(x.id)!);
  for (const x of d.reject) {
    const t = transition(byId.get(x.id)!, "rejected", { nowMs });
    if (t.ok) await jobs.put(t.job);
    out.rejected.push(x.id);
  }
  return out;
}

/** Queue consumer. A message for a job that is no longer queued is a duplicate delivery: ignore it. */
export async function onQueueMessage(msg: { jobId: string }, deps: AdmissionDeps): Promise<"started" | "deferred" | "rejected" | "ignored"> {
  const job = await deps.jobs.get(msg.jobId);
  if (!job || job.state !== "queued") return "ignored";
  const r = await schedulingPass(deps);
  if (r.started.includes(msg.jobId)) return "started";
  if (r.rejected.includes(msg.jobId)) return "rejected";
  return "deferred";
}

/** Cron at 00:00 UTC: the allocation is whole again, so reconsider everything waiting. */
export function onReset(deps: AdmissionDeps): Promise<PassResult> {
  return schedulingPass(deps);
}

/** POST /v1/jobs/:id/retry: a failed job starts a new run, resuming from its stored outputs. */
export async function onRetry(req: { jobId: string }, deps: AdmissionDeps): Promise<{ ok: true } | { ok: false; error: string }> {
  const job = await deps.jobs.get(req.jobId);
  if (!job) return { ok: false, error: "unknown job" };
  const t = transition(job, "queued", { nowMs: deps.clock.nowMs() });
  if (!t.ok) return { ok: false, error: `cannot retry a ${job.state} job` };
  await deps.jobs.put(t.job);
  await deps.enqueue(job.id);
  return { ok: true };
}
