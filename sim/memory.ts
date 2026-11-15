/** In-memory port implementations, shared by core tests and the simulator. */
import type { Clock } from "../src/core/clock";
import type { Job, JobState } from "../src/core/job-state";
import type { JobStore, ObjectStore, VectorRecord, VectorStore } from "../src/core/ports";

export class MemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, Job>();
  private readonly counters = new Map<string, number>();

  async get(id: string): Promise<Job | null> {
    const j = this.jobs.get(id);
    return j ? structuredClone(j) : null;
  }
  async put(job: Job): Promise<void> {
    this.jobs.set(job.id, structuredClone(job));
  }
  async insert(job: Job): Promise<boolean> {
    if (this.jobs.has(job.id)) return false;
    this.jobs.set(job.id, structuredClone(job));
    return true;
  }
  async byContentHash(hash: string): Promise<Job | null> {
    for (const j of this.jobs.values()) if (j.contentHash === hash) return structuredClone(j);
    return null;
  }
  async listByState(states: readonly JobState[]): Promise<Job[]> {
    return [...this.jobs.values()]
      .filter((j) => states.includes(j.state))
      .sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs || (a.id < b.id ? -1 : 1))
      .map((j) => structuredClone(j));
  }
  async nextAttemptNo(jobId: string, step: string): Promise<number> {
    const k = `${jobId}\u0000${step}`;
    const n = (this.counters.get(k) ?? 0) + 1;
    this.counters.set(k, n);
    return n;
  }
  /** Synchronous view for invariants. */
  all(): Job[] {
    return [...this.jobs.values()].map((j) => structuredClone(j));
  }
}

export class MemoryObjectStore implements ObjectStore {
  readonly data = new Map<string, string>();
  async put(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
}

/**
 * Vectorize-like store: an upsert becomes readable only once its visibility time has passed.
 * `visibilityDelayMs` returns the delay for a write, or null for a write that never becomes visible.
 */
export class MemoryVectorStore implements VectorStore {
  private readonly records = new Map<string, { record: VectorRecord; visibleAtMs: number }>();
  upserts = 0;

  constructor(
    private readonly clock: Clock,
    private readonly visibilityDelayMs: (id: string) => number | null = () => 0,
  ) {}

  async upsert(vectors: VectorRecord[]): Promise<void> {
    for (const v of vectors) {
      this.upserts++;
      const prior = this.records.get(v.id);
      const delay = this.visibilityDelayMs(v.id);
      const fresh = delay === null ? Number.POSITIVE_INFINITY : this.clock.nowMs() + delay;
      this.records.set(v.id, { record: structuredClone(v), visibleAtMs: prior ? Math.min(prior.visibleAtMs, fresh) : fresh });
    }
  }

  async getByIds(ids: string[]): Promise<VectorRecord[]> {
    const now = this.clock.nowMs();
    const out: VectorRecord[] = [];
    for (const id of ids) {
      const r = this.records.get(id);
      if (r && r.visibleAtMs <= now) out.push(structuredClone(r.record));
    }
    return out;
  }

  /** Everything written, visible or not: the eventual state, for invariants. */
  all(): VectorRecord[] {
    return [...this.records.values()].map((r) => structuredClone(r.record));
  }
}
