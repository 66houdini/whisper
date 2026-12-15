/** EmbeddingCache over D1 (M6): table query_embeddings, migration 0003. */
import type { Clock } from "../core/clock";
import type { EmbeddingCache } from "../core/ports";
import type { D1Like } from "./bindings";

export class D1EmbeddingCache implements EmbeddingCache {
  constructor(
    private readonly db: D1Like,
    private readonly clock: Clock,
  ) {}

  /** A row that does not parse as a list of numbers is a miss. */
  async get(key: string): Promise<number[] | null> {
    const r = await this.db.prepare("SELECT vector FROM query_embeddings WHERE cache_key = ?").bind(key).first<{ vector: string }>();
    if (!r) return null;
    try {
      const v: unknown = JSON.parse(r.vector);
      return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "number" && Number.isFinite(x)) ? (v as number[]) : null;
    } catch {
      return null;
    }
  }

  /** The first write wins: two parallel askers of one question store the same vector. */
  async put(key: string, vector: number[]): Promise<void> {
    await this.db
      .prepare("INSERT INTO query_embeddings (cache_key, vector, created_ms) VALUES (?, ?, ?) ON CONFLICT(cache_key) DO NOTHING")
      .bind(key, JSON.stringify(vector), this.clock.nowMs())
      .run();
  }
}
