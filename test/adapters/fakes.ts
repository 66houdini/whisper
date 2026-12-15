import { createHash } from "node:crypto";
/** Offline stand-ins for Cloudflare bindings, shaped like the real ones the adapters accept. */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { AiLike, D1Like, D1StmtLike, R2Like, VectorizeLike } from "../../src/adapters/bindings";

type Param = string | number | null;

// Vite does not resolve node:sqlite (new in Node 22), so load it through Node directly.
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

/** D1 over Node's built-in SQLite, with the project's migrations applied. Statements run on real SQL. */
export function fakeD1(): D1Like {
  const db = new DatabaseSync(":memory:");
  for (const m of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) db.exec(readFileSync(`migrations/${m}`, "utf8"));
  const stmt = (sql: string, params: Param[] = []): D1StmtLike => ({
    bind: (...v: unknown[]) => stmt(sql, v as Param[]),
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async <T>() => ({ results: db.prepare(sql).all(...params) as T[] }),
    run: async () => ({ meta: { changes: Number(db.prepare(sql).run(...params).changes) } }),
  });
  return {
    prepare: (sql) => stmt(sql),
    batch: async (stmts) => {
      db.exec("BEGIN");
      try {
        const out = [];
        for (const s of stmts) out.push(await s.run());
        db.exec("COMMIT");
        return out;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}

type StoredObject = { bytes: Uint8Array; customMetadata: Record<string, string> };

/** R2 in memory. Records each put's checksum and metadata; like R2, a put with a wrong sha256 fails. */
export function fakeR2(): R2Like & { data: Map<string, Uint8Array>; meta: Map<string, Record<string, string>>; puts: { key: string; sha256?: string }[] } {
  const objects = new Map<string, StoredObject>();
  const data = new Map<string, Uint8Array>();
  const meta = new Map<string, Record<string, string>>();
  const puts: { key: string; sha256?: string }[] = [];
  const enc = new TextEncoder();
  const view = (key: string) => {
    const o = objects.get(key);
    return o ? { key, size: o.bytes.length, customMetadata: { ...o.customMetadata } } : null;
  };
  return {
    data,
    meta,
    puts,
    get: async (key) => {
      const o = objects.get(key);
      if (!o) return null;
      return { customMetadata: { ...o.customMetadata }, text: async () => new TextDecoder().decode(o.bytes), arrayBuffer: async () => o.bytes.slice().buffer };
    },
    head: async (key) => view(key),
    put: async (key, value, options) => {
      puts.push(options?.sha256 ? { key, sha256: options.sha256 } : { key });
      const bytes = typeof value === "string" ? enc.encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : value instanceof Uint8Array ? value.slice() : ArrayBuffer.isView(value) ? new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)) : new Uint8Array(await new Response(value as ReadableStream).arrayBuffer());
      if (options?.sha256) {
        const actual = await sha256HexOf(bytes);
        if (actual !== options.sha256) throw new Error(`put: The SHA-256 checksum you specified did not match what we received. (10037)`);
      }
      const o = { bytes, customMetadata: { ...(options?.customMetadata ?? {}) } };
      objects.set(key, o);
      data.set(key, bytes);
      meta.set(key, o.customMetadata);
    },
    delete: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(k);
        data.delete(k);
        meta.delete(k);
      }
    },
    list: async ({ prefix }) => ({ objects: [...objects.keys()].filter((k) => k.startsWith(prefix)).map((key) => view(key)!), truncated: false }),
  };
}

/** A valid MP3 of about `seconds`: MPEG-2 Layer III, 16 kHz mono, 32 kbps, 36 ms frames (as the CLI encodes). */
export function mp3Of(seconds: number, salt = 0): Uint8Array {
  const frames = Math.round(seconds / 0.036);
  const len = 144; // 72 * 32000 / 16000
  const out = new Uint8Array(frames * len);
  for (let i = 0; i < frames; i++) {
    out.set([0xff, 0xf3, 0x48, 0xc0], i * len); // sync, MPEG-2, Layer III, no CRC; 32 kbps (index 4), 16 kHz (index 2); mono
    out[i * len + 100] = (salt + i) & 0xff; // payload bytes make different clips hash differently
  }
  return out;
}

export async function sha256HexOf(bytes: Uint8Array): Promise<string> {
  return createHash("sha256").update(bytes).digest("hex");
}

export function fakeVectorize(): VectorizeLike & { queries: { vector: number[]; opts: unknown }[]; calls: { op: string; n: number }[]; store: Map<string, { id: string; values: number[]; metadata?: Record<string, unknown> }> } {
  const store = new Map<string, { id: string; values: number[]; metadata?: Record<string, unknown> }>();
  const calls: { op: string; n: number }[] = [];
  const queries: { vector: number[]; opts: unknown }[] = [];
  return {
    calls,
    store,
    upsert: async (vs) => {
      calls.push({ op: "upsert", n: vs.length });
      for (const v of vs) store.set(v.id, structuredClone(v));
      return { mutationId: `m${calls.length}` };
    },
    getByIds: async (ids) => {
      calls.push({ op: "getByIds", n: ids.length });
      return ids.flatMap((id) => {
        const v = store.get(id);
        return v ? [{ ...structuredClone(v), values: Float32Array.from(v.values) }] : [];
      });
    },
    deleteByIds: async (ids) => {
      calls.push({ op: "deleteByIds", n: ids.length });
      for (const id of ids) store.delete(id);
      return { mutationId: "d" };
    },
    describe: async () => ({ vectorCount: store.size }),
    queries,
    query: async (vector, opts) => {
      calls.push({ op: "query", n: opts.topK ?? 5 });
      queries.push({ vector, opts });
      const cos = (a: number[], b: number[]) => {
        let d = 0, x = 0, y = 0;
        for (let i = 0; i < a.length; i++) { d += a[i]! * (b[i] ?? 0); x += a[i]! ** 2; y += (b[i] ?? 0) ** 2; }
        return x && y ? d / Math.sqrt(x * y) : 0;
      };
      const want = opts.filter ?? {};
      const matches = [...store.values()]
        .filter((v) => Object.entries(want).every(([k, val]) => (v.metadata ?? {})[k] === val))
        .map((v) => (opts.returnMetadata === "all" && v.metadata ? { id: v.id, score: cos(vector, v.values), metadata: structuredClone(v.metadata) } : { id: v.id, score: cos(vector, v.values) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, opts.topK ?? 5);
      return { count: matches.length, matches };
    },
  };
}

/** An AI binding that answers from a script, or throws what it is told to. */
export function fakeAi(answer: (model: string, input: unknown) => unknown): AiLike & { calls: { model: string; input: unknown }[] } {
  const calls: { model: string; input: unknown }[] = [];
  return {
    calls,
    run: async (model, input) => {
      calls.push({ model, input });
      const a = answer(model, input);
      if (a instanceof Error) throw a;
      return a;
    },
  };
}
