/**
 * JobStore over D1 (schema in migrations/0001_jobs.sql and 0002_jobs_per_key.sql). Every state change is a compare-and-set
 * UPDATE; batched writes are one D1 batch, which counts as one query toward the per-invocation limit.
 */
import type { ChunkAudio, ChunkManifest } from "../core/chunking";
import type { Job, JobState } from "../core/job-state";
import type { JobStore } from "../core/ports";
import type { D1Like, D1StmtLike } from "./bindings";

interface Row {
  id: string;
  content_hash: string;
  api_key: string;
  manifest: string;
  state: string;
  run_no: number;
  estimate_mn: number;
  enqueued_at_ms: number;
  updated_at_ms: number;
  eligible_after_ms: number | null;
  failure: string | null;
  chunk_audio: string | null;
}

const COLUMNS = "id, content_hash, api_key, manifest, state, run_no, estimate_mn, enqueued_at_ms, updated_at_ms, eligible_after_ms, failure, chunk_audio";
/** D1 allows 100 bound parameters per query. */
const ID_CHUNK = 90;

function toJob(r: Row): Job {
  const manifest = JSON.parse(r.manifest) as ChunkManifest;
  return {
    id: r.id,
    contentHash: r.content_hash,
    apiKey: r.api_key,
    manifest,
    // A job from before M5 has no pinned audio: an empty checksum, which transcription refuses.
    chunkAudio: r.chunk_audio === null ? manifest.chunks.map((c) => ({ sha256: "", measuredSec: c.durationSec })) : (JSON.parse(r.chunk_audio) as ChunkAudio[]),
    state: r.state as JobState,
    runNo: r.run_no,
    estimateMn: r.estimate_mn,
    enqueuedAtMs: r.enqueued_at_ms,
    updatedAtMs: r.updated_at_ms,
    eligibleAfterMs: r.eligible_after_ms,
    failure: r.failure === null ? null : (JSON.parse(r.failure) as Job["failure"]),
  };
}

const values = (j: Job): unknown[] => [
  j.id,
  j.contentHash,
  j.apiKey,
  JSON.stringify(j.manifest),
  j.state,
  j.runNo,
  j.estimateMn,
  j.enqueuedAtMs,
  j.updatedAtMs,
  j.eligibleAfterMs,
  j.failure === null ? null : JSON.stringify(j.failure),
  JSON.stringify(j.chunkAudio),
];

export class D1JobStore implements JobStore {
  constructor(private readonly db: D1Like) {}

  async get(id: string): Promise<Job | null> {
    const r = await this.db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE id = ?`).bind(id).first<Row>();
    return r ? toJob(r) : null;
  }

  async getMany(ids: string[]): Promise<Job[]> {
    const out: Job[] = [];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      const part = ids.slice(i, i + ID_CHUNK);
      const { results } = await this.db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE id IN (${part.map(() => "?").join(",")})`).bind(...part).all<Row>();
      out.push(...results.map(toJob));
    }
    return out;
  }

  async put(job: Job): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO jobs (${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET content_hash = excluded.content_hash, api_key = excluded.api_key, manifest = excluded.manifest,
           state = excluded.state, run_no = excluded.run_no, estimate_mn = excluded.estimate_mn, enqueued_at_ms = excluded.enqueued_at_ms,
           updated_at_ms = excluded.updated_at_ms, eligible_after_ms = excluded.eligible_after_ms, failure = excluded.failure,
           chunk_audio = excluded.chunk_audio`,
      )
      .bind(...values(job))
      .run();
  }

  private casStatement(job: Job, expected: { state: JobState; runNo: number }): D1StmtLike {
    const v = values(job);
    return this.db
      .prepare(
        `UPDATE jobs SET content_hash = ?, api_key = ?, manifest = ?, state = ?, run_no = ?, estimate_mn = ?, enqueued_at_ms = ?,
           updated_at_ms = ?, eligible_after_ms = ?, failure = ?, chunk_audio = ?
         WHERE id = ? AND state = ? AND run_no = ?`,
      )
      .bind(...v.slice(1), job.id, expected.state, expected.runNo);
  }

  async putIf(job: Job, expected: { state: JobState; runNo: number }): Promise<boolean> {
    return (await this.casStatement(job, expected).run()).meta.changes === 1;
  }

  async putIfMany(items: { job: Job; expected: { state: JobState; runNo: number } }[]): Promise<boolean[]> {
    if (items.length === 0) return [];
    const results = await this.db.batch(items.map((it) => this.casStatement(it.job, it.expected)));
    return results.map((r) => r.meta.changes === 1);
  }

  async insert(job: Job): Promise<boolean> {
    const r = await this.db.prepare(`INSERT INTO jobs (${COLUMNS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).bind(...values(job)).run();
    return r.meta.changes === 1;
  }

  async byContentHash(apiKey: string, hash: string): Promise<Job | null> {
    const r = await this.db.prepare(`SELECT ${COLUMNS} FROM jobs WHERE api_key = ? AND content_hash = ?`).bind(apiKey, hash).first<Row>();
    return r ? toJob(r) : null;
  }

  async listByState(states: readonly JobState[], limit?: number, perKey?: number): Promise<Job[]> {
    if (states.length === 0) return [];
    if (perKey !== undefined) {
      const { results } = await this.db
        .prepare(
          `SELECT ${COLUMNS} FROM (
             SELECT ${COLUMNS},
               ROW_NUMBER() OVER (PARTITION BY api_key ORDER BY enqueued_at_ms, id) AS key_rank,
               ROW_NUMBER() OVER (ORDER BY enqueued_at_ms, id) AS overall_rank
             FROM jobs WHERE state IN (${states.map(() => "?").join(",")}))
           WHERE key_rank <= ? OR overall_rank <= ? ORDER BY enqueued_at_ms, id`,
        )
        .bind(...states, perKey, limit ?? -1)
        .all<Row>();
      return results.map(toJob);
    }
    const { results } = await this.db
      .prepare(`SELECT ${COLUMNS} FROM jobs WHERE state IN (${states.map(() => "?").join(",")}) ORDER BY enqueued_at_ms, id LIMIT ?`)
      .bind(...states, limit ?? -1)
      .all<Row>();
    return results.map(toJob);
  }

  async nextAttemptNo(jobId: string, step: string): Promise<number> {
    const r = await this.db
      .prepare("INSERT INTO attempt_counters (job_id, step, n) VALUES (?, ?, 1) ON CONFLICT(job_id, step) DO UPDATE SET n = n + 1 RETURNING n")
      .bind(jobId, step)
      .first<{ n: number }>();
    if (!r) throw new Error("attempt counter returned no row");
    return r.n;
  }
}
