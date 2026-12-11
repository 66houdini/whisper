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

export function fakeR2(): R2Like & { data: Map<string, Uint8Array>; puts: { key: string; sha256?: string }[] } {
  const data = new Map<string, Uint8Array>();
  const puts: { key: string; sha256?: string }[] = [];
  const enc = new TextEncoder();
  return {
    data,
    puts,
    get: async (key) => {
      const v = data.get(key);
      if (!v) return null;
      return { text: async () => new TextDecoder().decode(v), arrayBuffer: async () => v.slice().buffer };
    },
    put: async (key, value, options) => {
      puts.push(options?.sha256 ? { key, sha256: options.sha256 } : { key });
      const bytes = typeof value === "string" ? enc.encode(value) : value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(await new Response(value).arrayBuffer());
      data.set(key, bytes);
    },
    delete: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) data.delete(k);
    },
    list: async ({ prefix }) => ({ objects: [...data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
  };
}

export function fakeVectorize(): VectorizeLike & { calls: { op: string; n: number }[]; store: Map<string, { id: string; values: number[]; metadata?: Record<string, unknown> }> } {
  const store = new Map<string, { id: string; values: number[]; metadata?: Record<string, unknown> }>();
  const calls: { op: string; n: number }[] = [];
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
