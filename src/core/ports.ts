/**
 * The small interfaces that stand between core logic and Cloudflare. M3 implements them over
 * Workers AI, Vectorize, R2/DO and D1; the simulator implements them in memory.
 */
import type { AudioChunk, Word } from "./chunking";
import type { Job, JobState } from "./job-state";
import type { LedgerState, Ok, Pool } from "./ledger-math";

export type { Clock } from "./clock";

export type ModelErrorKind = "budget_exhausted" | "invalid_input" | "transient";

/**
 * A failed model call. `billed` is what the caller can know: "no" when the provider refused before
 * running the model, "unknown" when the call may have run (a timeout, a lost response). An
 * "unknown" attempt is left open in the ledger and presumed spent after the timeout.
 */
export class ModelError extends Error {
  constructor(
    readonly kind: ModelErrorKind,
    readonly billed: "no" | "unknown",
    message: string,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export interface ModelClient {
  /** Words are relative to the chunk's start; the caller offsets them. */
  /**
   * audioSha256 is the checksum pinned to the job: the client must refuse (FatalError) audio whose
   * stored checksum differs, before any model call. measuredSec prices the call when the provider
   * reports no usage.
   */
  transcribe(req: { jobId: string; audioKey: string; audioSha256: string; chunk: AudioChunk; measuredSec: number }): Promise<{ words: Word[]; neurons: number }>;
  complete(req: { jobId: string; system: string; user: string; maxTokens: number }): Promise<{ text: string; inputTokens: number; outputTokens: number; neurons: number }>;
  embed(req: { jobId: string; texts: string[] }): Promise<{ vectors: number[][]; inputTokens: number }>;
  /** Scores in [0, 1], index-aligned with texts. inputTokens is null when the provider reports none (M6). */
  /** jobId names what the call is billed to (a question's reservation id); providers may ignore it. */
  rerank(req: { jobId?: string; query: string; texts: string[] }): Promise<{ scores: number[]; inputTokens: number | null }>;
}

export interface VectorRecord {
  id: string;
  values: number[];
  metadata: { jobId: string; apiKey: string; chunkIndex: number; startSec: number; endSec: number; text: string };
}

/** Writes may become visible to reads only after a delay, as in Vectorize. */
/** How far the index has processed writes: describe().processedUpToMutation / processedUpToDatetime. */
export interface ProcessedUpTo {
  mutationId: string | null;
  atMs: number | null;
}

/** A search hit: higher score is more similar. */
export interface VectorMatch {
  id: string;
  score: number;
  metadata: VectorRecord["metadata"];
}

/** Question embeddings, keyed by cacheKeyFor (M6). */
export interface EmbeddingCache {
  get(key: string): Promise<number[] | null>;
  put(key: string, vector: number[]): Promise<void>;
}

export interface VectorStore {
  /** The key's vectors nearest to `vector`, best first, at most topK (M6). */
  query(req: { vector: number[]; topK: number; apiKey: string }): Promise<VectorMatch[]>;
  /** The mutation id of the (last) write; null if the store reports none. */
  upsert(vectors: VectorRecord[]): Promise<{ mutationId: string | null }>;
  getByIds(ids: string[]): Promise<VectorRecord[]>;
  /** May go backwards between reads (measured M5): read it as a lower bound, never as a promise. */
  processedUpTo(): Promise<ProcessedUpTo>;
}

export interface ObjectStore {
  put(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
}

export interface JobStore {
  get(id: string): Promise<Job | null>;
  put(job: Job): Promise<void>;
  /**
   * Compare-and-set: writes the job only if the stored job still has the expected state and run.
   * Every state transition goes through this, so a stale writer cannot overwrite a newer state.
   */
  putIf(job: Job, expected: { state: JobState; runNo: number }): Promise<boolean>;
  /** Many compare-and-set writes in one call (one D1 batch). Results are in input order. */
  putIfMany(items: { job: Job; expected: { state: JobState; runNo: number } }[]): Promise<boolean[]>;
  /** Several jobs in one call; missing ids are absent from the result. */
  getMany(ids: string[]): Promise<Job[]>;
  /** Writes the job only if no job with its id exists. Returns whether it was written. */
  insert(job: Job): Promise<boolean>;
  /** The key's job for this audio, if any: deduplication is per key. */
  byContentHash(apiKey: string, hash: string): Promise<Job | null>;
  /**
   * Ordered by enqueuedAtMs, then id; at most `limit` jobs when given. With `perKey`, also includes each
   * API key's oldest `perKey` jobs, so one tenant's backlog cannot hide another tenant's jobs.
   */
  listByState(states: readonly JobState[], limit?: number, perKey?: number): Promise<Job[]>;
  /** Atomic counter per (job, step), starting at 1. Gives every execution of a step its own attempt id. */
  nextAttemptNo(jobId: string, step: string): Promise<number>;
}

/** The ledger operations of ledger-math, with the day and time supplied by the implementation. */
export interface Ledger {
  reserve(a: { id: string; pool: Pool; apiKey: string; amountMn: number }): Promise<Ok>;
  extend(a: { id: string; extensionId: string; extraMn: number }): Promise<Ok>;
  beginAttempt(a: { attemptId: string; reservationId: string; model: string; step: string; attemptNo: number; estimateMn: number }): Promise<Ok>;
  commitAttempt(a: { attemptId: string; actualMn: number }): Promise<Ok<{ overrunMn: number }>>;
  expireAttempts(): Promise<{ presumed: string[] }>;
  release(a: { id: string }): Promise<Ok<{ releasedMn: number }>>;
  reservationStatus(id: string): Promise<"open" | "released" | "none">;
  /** Everything a scheduling pass needs to read, in one call. `open` lists which of `reservationIds` are open. */
  admissionView(a: { apiKeys: string[]; reservationIds: string[] }): Promise<{ ingestAvailableMn: number; keyAvailableMn: Record<string, number>; open: string[] }>;
  /** Several reserves in one call, applied in order; results are in input order. */
  reserveMany(items: { id: string; pool: Pool; apiKey: string; amountMn: number }[]): Promise<Ok[]>;
  /** Several releases in one call, after presuming lost attempts spent. */
  releaseMany(ids: string[]): Promise<Ok<{ releasedMn: number }>[]>;
  /** Ids of every reservation still open. */
  openReservations(): Promise<string[]>;
  ingestAvailableMn(): Promise<number>;
  keyAvailableMn(apiKey: string): Promise<number>;
  snapshot(): Promise<LedgerState>;
}

/** Thrown inside a step when retrying cannot help (bad input, a broken invariant). Never retried. */
export class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalError";
  }
}

/** Thrown inside a step to ask the runner to retry that step after a delay. */
export class RetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RetryableError";
  }
}

/** Thrown by a StepRunner when a step has definitively failed (a fatal error, or retries exhausted). */
export class StepFailedError extends Error {
  constructor(
    readonly step: string,
    message: string,
  ) {
    super(message);
    this.name = "StepFailedError";
  }
}

/**
 * The subset of Cloudflare Workflows' step API that the ingest steps use.
 *
 * Contract the M4 adapter must meet (the simulator's emulator meets it):
 * - Any error other than FatalError is retried after a delay; FatalError maps to NonRetryableError.
 * - The retry budget of every step must outlast the ledger's attempt timeout (15 min), because
 *   `release` waits for lost attempts to be presumed spent, and `verify` waits for Vectorize
 *   visibility. The emulator uses 10 retries 5 minutes apart.
 * - When retries are exhausted, `do` throws StepFailedError naming the step.
 * - Step names and their order are deterministic for a given job and run, so replays line up.
 * - Starting an instance whose id already exists is a no-op (the adapter catches the duplicate).
 */
export interface StepRunner {
  /** Runs `fn` once; its JSON result is checkpointed and returned on every replay without running again. */
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  /** Waits until `atMs`. Checkpointed by name, and not counted as a step. */
  sleepUntil(name: string, atMs: number): Promise<void>;
}
