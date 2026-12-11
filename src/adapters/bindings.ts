/**
 * The parts of the Cloudflare bindings the adapters use, as structural types. The real bindings
 * (Ai, R2Bucket, VectorizeIndex, D1Database) satisfy them, and tests can pass small fakes. Keeping
 * them narrow also documents exactly which binding calls each adapter makes.
 */
export interface AiLike {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface R2ObjectLike {
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2Like {
  get(key: string): Promise<R2ObjectLike | null>;
  put(key: string, value: string | ArrayBuffer | ReadableStream, options?: { sha256?: string }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
}

export interface VectorizeLike {
  upsert(vectors: { id: string; values: number[]; metadata?: Record<string, unknown> }[]): Promise<{ mutationId: string }>;
  getByIds(ids: string[]): Promise<{ id: string; values: number[] | Float32Array | Float64Array; metadata?: Record<string, unknown> }[]>;
  deleteByIds(ids: string[]): Promise<unknown>;
  describe(): Promise<{ vectorCount: number }>;
}

export interface D1StmtLike {
  bind(...values: unknown[]): D1StmtLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface D1Like {
  prepare(sql: string): D1StmtLike;
  batch(statements: D1StmtLike[]): Promise<{ meta: { changes: number } }[]>;
}
