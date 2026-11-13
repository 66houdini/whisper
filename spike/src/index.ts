// THROWAWAY M0 feasibility spike. Not part of the pipeline; nothing in src/ may import from here.
// It measures what happens when Whisper is called from a Workflow step on the Workers Free plan.
import { DurableObject, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { MODELS } from "../../config/limits";

declare const Buffer: { from(b: ArrayBuffer): { toString(enc: "base64"): string } };

interface LooseAi {
  run(model: string, input: unknown): Promise<unknown>;
}

interface Env {
  AI: LooseAi;
  SPIKE_WF: Workflow;
  BLOBS: DurableObjectNamespace<BlobStore>;
  SPIKE_TOKEN: string;
}

type ModelKey = "whisper" | "turbo";
type Encoding = "array" | "binary" | "base64";

interface RunParams {
  name: string;
  model: ModelKey;
  encoding: Encoding;
  via: "workflow" | "direct";
}

interface RunResult extends RunParams {
  modelId: string;
  audioBytes: number;
  /** Size of the encoded audio handed to the AI binding; null when computing it would itself cost CPU. */
  requestBytes: number | null;
  /** Wall time. Date.now() only advances across I/O in Workers, so pure-CPU work reads as 0 here. */
  loadMs: number;
  inferMs: number;
  ok: boolean;
  error?: string;
  responseKeys?: string[];
  responseBytes?: number;
  textSample?: string;
  wordCount?: number;
  wordsLength?: number;
  segmentCount?: number;
  /** JSON of the first five word items. */
  firstWords?: string;
  firstSegmentKeys?: string[];
  /** JSON of transcription_info. */
  transcriptionInfo?: string;
  vttSample?: string;
  /** JSON of the response usage field, when the model returns one. */
  usage?: string;
}

const CHUNK = 1024 * 1024;

/** Stand-in for R2 so the spike does not depend on an R2 subscription. */
export class BlobStore extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS blob (name TEXT NOT NULL, seq INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (name, seq))",
    );
  }

  async put(name: string, bytes: ArrayBuffer): Promise<number> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM blob WHERE name = ?", name);
    for (let off = 0, seq = 0; off < bytes.byteLength; off += CHUNK, seq++) {
      sql.exec("INSERT INTO blob (name, seq, data) VALUES (?, ?, ?)", name, seq, bytes.slice(off, off + CHUNK));
    }
    return bytes.byteLength;
  }

  async get(name: string): Promise<ArrayBuffer | null> {
    const rows = this.ctx.storage.sql.exec("SELECT data FROM blob WHERE name = ? ORDER BY seq", name).toArray();
    if (rows.length === 0) return null;
    const parts = rows.map((r) => new Uint8Array(r["data"] as ArrayBuffer));
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out.buffer;
  }
}

function blobs(env: Env): DurableObjectStub<BlobStore> {
  return env.BLOBS.get(env.BLOBS.idFromName("spike"));
}

async function runOnce(env: Env, p: RunParams): Promise<RunResult> {
  const modelId = p.model === "whisper" ? MODELS.whisper : MODELS.whisperTurbo;
  const base = { ...p, modelId, audioBytes: 0, requestBytes: null, loadMs: 0, inferMs: 0 };

  const t0 = Date.now();
  const buf = await blobs(env).get(p.name);
  const loadMs = Date.now() - t0;
  if (buf === null) return { ...base, loadMs, ok: false, error: `no audio named ${p.name}` };

  let input: unknown;
  let requestBytes: number | null = null;
  if (p.encoding === "array") {
    input = { audio: [...new Uint8Array(buf)] };
  } else if (p.encoding === "binary") {
    input = new Uint8Array(buf);
    requestBytes = buf.byteLength;
  } else {
    const b64 = Buffer.from(buf).toString("base64");
    requestBytes = b64.length;
    input = { audio: b64 };
  }

  const t1 = Date.now();
  let out: unknown;
  try {
    out = await env.AI.run(modelId, input);
  } catch (e) {
    return {
      ...base,
      audioBytes: buf.byteLength,
      requestBytes,
      loadMs,
      inferMs: Date.now() - t1,
      ok: false,
      error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
    };
  }
  const inferMs = Date.now() - t1;

  const r = (out ?? {}) as Record<string, unknown>;
  const words = Array.isArray(r["words"]) ? (r["words"] as unknown[]) : undefined;
  const segments = Array.isArray(r["segments"]) ? (r["segments"] as Record<string, unknown>[]) : undefined;
  const result: RunResult = {
    ...base,
    audioBytes: buf.byteLength,
    requestBytes,
    loadMs,
    inferMs,
    ok: true,
    responseKeys: Object.keys(r),
    responseBytes: JSON.stringify(out).length,
  };
  if (typeof r["text"] === "string") result.textSample = r["text"].slice(0, 300);
  if (typeof r["word_count"] === "number") result.wordCount = r["word_count"];
  if (typeof r["vtt"] === "string") result.vttSample = r["vtt"].slice(0, 200);
  if (r["transcription_info"] !== undefined) result.transcriptionInfo = JSON.stringify(r["transcription_info"]);
  if (r["usage"] !== undefined) result.usage = JSON.stringify(r["usage"]);
  if (words) {
    result.wordsLength = words.length;
    result.firstWords = JSON.stringify(words.slice(0, 5));
  }
  if (segments) {
    result.segmentCount = segments.length;
    const first = segments[0];
    if (first) {
      result.firstSegmentKeys = Object.keys(first);
      if (Array.isArray(first["words"])) result.firstWords = JSON.stringify((first["words"] as unknown[]).slice(0, 5));
    }
  }
  return result;
}

export class SpikeWorkflow extends WorkflowEntrypoint<Env, RunParams> {
  override async run(event: WorkflowEvent<RunParams>, step: WorkflowStep): Promise<RunResult> {
    // No retries: a retried Whisper call would be billed twice and blur the measurement.
    return step.do("transcribe", { retries: { limit: 0, delay: 1000 }, timeout: "10 minutes" }, () =>
      runOnce(this.env, event.payload),
    );
  }
}

async function tryRun(env: Env, input: unknown): Promise<unknown> {
  try {
    return { ok: true, output: await env.AI.run(MODELS.llm, input) };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
}

function isRunParams(v: unknown): v is RunParams {
  const o = v as Partial<RunParams> | null;
  return (
    !!o &&
    typeof o.name === "string" &&
    (o.model === "whisper" || o.model === "turbo") &&
    (o.encoding === "array" || o.encoding === "binary" || o.encoding === "base64") &&
    (o.via === "workflow" || o.via === "direct")
  );
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    // The spike spends Neurons, so it is not left open on workers.dev.
    if (!env.SPIKE_TOKEN || req.headers.get("x-spike-token") !== env.SPIKE_TOKEN) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);

    if (req.method === "PUT" && parts[0] === "audio" && parts[1]) {
      const bytes = await blobs(env).put(parts[1], await req.arrayBuffer());
      return Response.json({ name: parts[1], bytes });
    }

    if (req.method === "POST" && parts[0] === "run") {
      const body: unknown = await req.json();
      if (!isRunParams(body)) return Response.json({ error: "bad params" }, { status: 400 });
      if (body.via === "direct") return Response.json(await runOnce(env, body));
      const instance = await env.SPIKE_WF.create({ params: body });
      return Response.json({ id: instance.id });
    }

    // Zero-Neuron probe: load and encode only, so wrangler tail shows the CPU cost of each encoding.
    if (req.method === "POST" && parts[0] === "encode" && parts[1] && parts[2]) {
      const buf = await blobs(env).get(parts[1]);
      if (buf === null) return Response.json({ error: "no audio" }, { status: 404 });
      const size = parts[2] === "array" ? [...new Uint8Array(buf)].length : Buffer.from(buf).toString("base64").length;
      return Response.json({ name: parts[1], encoding: parts[2], audioBytes: buf.byteLength, size });
    }

    if (req.method === "GET" && parts[0] === "result" && parts[1]) {
      const instance = await env.SPIKE_WF.get(parts[1]);
      return Response.json(await instance.status());
    }

    if (req.method === "POST" && parts[0] === "probe-llm") {
      const messages = [
        { role: "system", content: "Reply with a JSON object only." },
        { role: "user", content: 'Return {"ok": true, "word": "spike"}.' },
      ];
      return Response.json({
        modelId: MODELS.llm,
        plain: await tryRun(env, { messages, max_tokens: 24 }),
        jsonObject: await tryRun(env, { messages, max_tokens: 24, response_format: { type: "json_object" } }),
      });
    }

    return Response.json({ error: "not_found" }, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
