/**
 * EmbeddingCache over D1 (M6): table query_embeddings, migrations 0003 and 0004.
 * A vector is stored as "f32:" + base64 of its float32 bytes (about 4 KB for 768 dimensions, a quarter of
 * JSON); rows written as a JSON array before that format are still read. The sweep prunes old rows.
 */
import type { Clock } from "../core/clock";
import type { EmbeddingCache } from "../core/ports";
import type { D1Like } from "./bindings";

const F32 = "f32:";

function encode(vector: number[]): string {
  const bytes = new Uint8Array(Float32Array.from(vector).buffer);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return F32 + btoa(bin);
}

function decode(stored: string): number[] | null {
  try {
    if (stored.startsWith(F32)) {
      const bin = atob(stored.slice(F32.length));
      if (bin.length === 0 || bin.length % 4 !== 0) return null;
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      const v = Array.from(new Float32Array(bytes.buffer));
      return v.every(Number.isFinite) ? v : null;
    }
    const v: unknown = JSON.parse(stored);
    return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? (v as number[]) : null;
  } catch {
    return null;
  }
}

export class D1EmbeddingCache implements EmbeddingCache {
  constructor(
    private readonly db: D1Like,
    private readonly clock: Clock,
  ) {}

  /** A row that does not decode to a list of finite numbers is a miss. */
  async get(key: string): Promise<number[] | null> {
    const r = await this.db.prepare("SELECT vector FROM query_embeddings WHERE cache_key = ?").bind(key).first<{ vector: string }>();
    return r ? decode(r.vector) : null;
  }

  /** The first write wins: two parallel askers of one question store the same vector. */
  async put(key: string, vector: number[]): Promise<void> {
    await this.db
      .prepare("INSERT INTO query_embeddings (cache_key, vector, created_ms) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO NOTHING")
      .bind(key, encode(vector), this.clock.nowMs())
      .run();
  }

  /** Deletes up to `limit` rows created before `beforeMs`, oldest first, so the cache cannot fill the database. */
  async prune(beforeMs: number, limit: number): Promise<number> {
    const r = await this.db
      .prepare("DELETE FROM query_embeddings WHERE cache_key IN (SELECT cache_key FROM query_embeddings WHERE created_ms < ? ORDER BY created_ms LIMIT ?)")
      .bind(beforeMs, limit)
      .run();
    return r.meta.changes;
  }
}
