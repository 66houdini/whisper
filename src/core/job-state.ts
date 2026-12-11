/** An ingestion job's lifecycle, as an explicit state machine with only legal transitions. */
import type { ChunkAudio, ChunkManifest } from "./chunking";

export type JobState = "queued" | "deferred" | "running" | "ready" | "failed" | "rejected";

export interface Job {
  /** jobIdFor(apiKey, contentHash): one job per key and distinct audio file. */
  id: string;
  contentHash: string;
  apiKey: string;
  manifest: ChunkManifest;
  /** Per chunk, index-aligned with manifest.chunks: the audio pinned when the job was created (M5). */
  chunkAudio: ChunkAudio[];
  state: JobState;
  /** Starts at 1; a manual retry after failure starts run 2, with a new reservation and Workflow instance. */
  runNo: number;
  /** Conservative whole-job estimate in milli-Neurons, fixed at upload. */
  estimateMn: number;
  enqueuedAtMs: number;
  updatedAtMs: number;
  /** For a deferred job: the earliest time it may be considered again (the next UTC reset). */
  eligibleAfterMs: number | null;
  failure: { step: string; error: string } | null;
}

export const TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  queued: ["running", "deferred", "rejected"],
  // deferred -> deferred: considered again at a reset and deferred once more.
  deferred: ["running", "deferred", "rejected"],
  // running -> deferred: the plan step's reservation was refused after admission (a race).
  running: ["ready", "failed", "deferred"],
  ready: [],
  failed: ["queued"],
  rejected: [],
};

export function transition(
  job: Job,
  to: JobState,
  at: { nowMs: number; eligibleAfterMs?: number; failure?: { step: string; error: string } },
): { ok: true; job: Job } | { ok: false; reason: "illegal_transition" } {
  if (!TRANSITIONS[job.state].includes(to)) return { ok: false, reason: "illegal_transition" };
  return {
    ok: true,
    job: {
      ...job,
      state: to,
      updatedAtMs: at.nowMs,
      runNo: job.state === "failed" && to === "queued" ? job.runNo + 1 : job.runNo,
      eligibleAfterMs: to === "deferred" ? (at.eligibleAfterMs ?? null) : null,
      failure: to === "failed" ? (at.failure ?? { step: "unknown", error: "unknown" }) : null,
    },
  };
}
