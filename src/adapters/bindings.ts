/**
 * The parts of the Cloudflare bindings the adapters use, as structural types. The real bindings
 * (Ai, R2Bucket, VectorizeIndex, D1Database) satisfy them, and tests can pass small fakes. Keeping
 * them narrow also documents exactly which binding calls each adapter makes.
 */
export interface AiLike {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface R2ObjectLike {
  customMetadata?: Record<string, string>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

/** An object's description without its body (head, and list entries). */
export interface R2ObjectInfoLike {
  key: string;
  size: number;
  customMetadata?: Record<string, string>;
}

export interface R2Like {
  get(key: string): Promise<R2ObjectLike | null>;
  head(key: string): Promise<R2ObjectInfoLike | null>;
  put(key: string, value: string | ArrayBuffer | ArrayBufferView | ReadableStream, options?: { sha256?: string; customMetadata?: Record<string, string> }): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
  list(options: { prefix: string; cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
}

export interface VectorizeLike {
  upsert(vectors: { id: string; values: number[]; metadata?: Record<string, unknown> }[]): Promise<{ mutationId: string }>;
  getByIds(ids: string[]): Promise<{ id: string; values: number[] | Float32Array | Float64Array; metadata?: Record<string, unknown> }[]>;
  deleteByIds(ids: string[]): Promise<unknown>;
  /** Vectorize V2 query (docs read 2026-12-15): topK at most 50 with returnMetadata "all". */
  query(
    vector: number[],
    opts: { topK?: number; filter?: Record<string, unknown>; returnMetadata?: "none" | "indexed" | "all"; returnValues?: boolean },
  ): Promise<{ count?: number; matches: { id: string; score: number; metadata?: Record<string, unknown> }[] }>;
  /** processedUpTo* are strings (a UUID, an ISO time) as measured in M5; numbers in some type versions. */
  describe(): Promise<{ vectorCount: number; processedUpToMutation?: string | number; processedUpToDatetime?: string | number }>;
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
