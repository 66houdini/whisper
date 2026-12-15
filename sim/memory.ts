/** In-memory port implementations, shared by core tests and the simulator. */
import type { Clock } from "../src/core/clock";
import type { Job, JobState } from "../src/core/job-state";
import type { EmbeddingCache, JobStore, ObjectStore, VectorMatch, VectorRecord, VectorStore, ProcessedUpTo } from "../src/core/ports";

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
  async putIf(job: Job, expected: { state: JobState; runNo: number }): Promise<boolean> {
    const cur = this.jobs.get(job.id);
    if (!cur || cur.state !== expected.state || cur.runNo !== expected.runNo) return false;
    this.jobs.set(job.id, structuredClone(job));
    return true;
  }
  async putIfMany(items: { job: Job; expected: { state: JobState; runNo: number } }[]): Promise<boolean[]> {
    const out: boolean[] = [];
    for (const it of items) out.push(await this.putIf(it.job, it.expected));
    return out;
  }
  async getMany(ids: string[]): Promise<Job[]> {
    return ids.flatMap((id) => {
      const j = this.jobs.get(id);
      return j ? [structuredClone(j)] : [];
    });
  }
  async insert(job: Job): Promise<boolean> {
    if (this.jobs.has(job.id)) return false;
    this.jobs.set(job.id, structuredClone(job));
    return true;
  }
  async byContentHash(apiKey: string, hash: string): Promise<Job | null> {
    for (const j of this.jobs.values()) if (j.apiKey === apiKey && j.contentHash === hash) return structuredClone(j);
    return null;
  }
  async listByState(states: readonly JobState[], limit?: number, perKey?: number): Promise<Job[]> {
    const all = [...this.jobs.values()]
      .filter((j) => states.includes(j.state))
      .sort((a, b) => a.enqueuedAtMs - b.enqueuedAtMs || (a.id < b.id ? -1 : 1));
    const seenPerKey = new Map<string, number>();
    return all
      .filter((j, i) => {
        const rank = (seenPerKey.get(j.apiKey) ?? 0) + 1;
        seenPerKey.set(j.apiKey, rank);
        return i < (limit ?? Number.POSITIVE_INFINITY) || (perKey !== undefined && rank <= perKey);
      })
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
 * `visibilityDelayMs(id, writeNo)` returns the delay for the n-th write of an id (1-based), or null for a
 * write that never becomes visible.
 */
export interface MemoryVectorOptions {
  /** Extra time before a mutation counts as processed, after its vectors are visible. */
  processingDelayMs?: number;
  /** Per read: how long a vector already read reads as missing again, or 0 (the readRegress fault). */
  regressMs?: () => number;
}

export class MemoryVectorStore implements VectorStore {
  private readonly records = new Map<string, { record: VectorRecord; visibleAtMs: number }>();
  private readonly writes = new Map<string, number>();
  /** In write order; processedAtMs never decreases along the list (in-order processing). */
  private readonly mutations: { id: string; processedAtMs: number }[] = [];
  private readonly everRead = new Set<string>();
  private readonly hiddenUntil = new Map<string, number>();
  upserts = 0;

  constructor(
    private readonly clock: Clock,
    private readonly visibilityDelayMs: (id: string, writeNo: number) => number | null = () => 0,
    private readonly opts: MemoryVectorOptions = {},
  ) {}

  async upsert(vectors: VectorRecord[]): Promise<{ mutationId: string | null }> {
    const now = this.clock.nowMs();
    let processedAtMs = now + (this.opts.processingDelayMs ?? 0);
    for (const v of vectors) {
      this.upserts++;
      const prior = this.records.get(v.id);
      const writeNo = (this.writes.get(v.id) ?? 0) + 1;
      this.writes.set(v.id, writeNo);
      const delay = this.visibilityDelayMs(v.id, writeNo);
      const fresh = delay === null ? Number.POSITIVE_INFINITY : this.clock.nowMs() + delay;
      this.records.set(v.id, { record: structuredClone(v), visibleAtMs: prior ? Math.min(prior.visibleAtMs, fresh) : fresh });
      if (Number.isFinite(fresh)) processedAtMs = Math.max(processedAtMs, fresh + (this.opts.processingDelayMs ?? 0));
    }
    const prev = this.mutations[this.mutations.length - 1];
    // Ids carry no order, like Vectorize's UUIDs.
    const id = `mut-${((this.mutations.length + 1) * 2_654_435_761 >>> 0).toString(16)}`;
    this.mutations.push({ id, processedAtMs: Math.max(processedAtMs, prev?.processedAtMs ?? 0) });
    return { mutationId: id };
  }

  async processedUpTo(): Promise<ProcessedUpTo> {
    const now = this.clock.nowMs();
    let i = this.mutations.length - 1;
    while (i >= 0 && this.mutations[i]!.processedAtMs > now) i--;
    // A backward read reports the mutation before the latest processed one.
    if (i > 0 && (this.opts.regressMs?.() ?? 0) > 0) i--;
    return i < 0 ? { mutationId: null, atMs: null } : { mutationId: this.mutations[i]!.id, atMs: this.mutations[i]!.processedAtMs };
  }

  /** Brute-force cosine search over the key's vectors readable now (M6). */
  async query(req: { vector: number[]; topK: number; apiKey: string }): Promise<VectorMatch[]> {
    const now = this.clock.nowMs();
    const cos = (a: number[], b: number[]) => {
      let d = 0, x = 0, y = 0;
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
        const p = a[i] ?? 0, q = b[i] ?? 0;
        d += p * q; x += p * p; y += q * q;
      }
      return x && y ? d / Math.sqrt(x * y) : 0;
    };
    const out: VectorMatch[] = [];
    for (const r of this.records.values()) {
      if (r.visibleAtMs > now || r.record.metadata.apiKey !== req.apiKey) continue;
      out.push({ id: r.record.id, score: cos(req.vector, r.record.values), metadata: structuredClone(r.record.metadata) });
    }
    return out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1)).slice(0, req.topK);
  }

  /** Readable on the index itself, ignoring backward reads: for invariants. */
  async readable(ids: string[]): Promise<VectorRecord[]> {
    const now = this.clock.nowMs();
    return ids.flatMap((id) => {
      const r = this.records.get(id);
      return r && r.visibleAtMs <= now ? [structuredClone(r.record)] : [];
    });
  }

  async getByIds(ids: string[]): Promise<VectorRecord[]> {
    const now = this.clock.nowMs();
    // One roll per read: vectors this read would return that were read before go missing for a while.
    const regress = this.opts.regressMs?.() ?? 0;
    const out: VectorRecord[] = [];
    for (const id of ids) {
      const r = this.records.get(id);
      if (!r || r.visibleAtMs > now) continue;
      if (regress > 0 && this.everRead.has(id)) this.hiddenUntil.set(id, now + regress);
      if ((this.hiddenUntil.get(id) ?? 0) > now) continue;
      this.everRead.add(id);
      out.push(structuredClone(r.record));
    }
    return out;
  }

  /** Everything written, visible or not: the eventual state, for invariants. */
  all(): VectorRecord[] {
    return [...this.records.values()].map((r) => structuredClone(r.record));
  }
}

/** Question embeddings in memory (M6). */
export class MemoryEmbeddingCache implements EmbeddingCache {
  readonly entries = new Map<string, number[]>();
  async get(key: string): Promise<number[] | null> {
    const v = this.entries.get(key);
    return v ? [...v] : null;
  }
  async put(key: string, vector: number[]): Promise<void> {
    if (!this.entries.has(key)) this.entries.set(key, [...vector]);
  }
}
