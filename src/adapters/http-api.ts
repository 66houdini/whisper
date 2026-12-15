/**
 * The public HTTP API (M4). Translates requests into core calls; all policy lives in core.
 *
 *   PUT  /v1/audio/:contentHash/:index   one pre-split MP3 chunk, stored under the caller's key with its
 *                                        measured length; checked against x-chunk-sha256 here and by R2
 *   POST /v1/ingest                      { manifest } once every chunk is uploaded
 *   GET  /v1/jobs/:id                    job state
 *   POST /v1/jobs/:id/retry              start a new run of a failed job
 *   GET  /v1/budget                      today's Neurons
 *   POST /v1/ask                         { question, mode?, topK?, rerank?, minScore? }: an answer with
 *                                        citations, or ranked chunks (mode "retrieve"); 429 when the
 *                                        query budget is exhausted, with Retry-After (M6)
 *
 * Every request needs `Authorization: Bearer <token>`; the key's name is the tenant for quotas.
 */
import { onIngestRequest, onRetry, type AdmissionDeps } from "../core/admission";
import { MAX_CHUNKS, checkMeasured, validateManifest, type ChunkAudio, type ChunkManifest } from "../core/chunking";
import { measureMp3 } from "../core/mp3";
import { KEY_NAME, audioKeyFor, isContentHash, jobIdFor } from "../core/ids";
import { DEFAULT_INGEST_CONFIG } from "../core/ingest";
import { DEFAULT_ASK_CONFIG, parseAskBody, type AskParams, type AskResult } from "../core/ask";
import type { R2Like } from "./bindings";
import type { LedgerSummary } from "./ledger-store";

export interface ApiDeps {
  /** Key name -> token. */
  apiKeys: Record<string, string>;
  bucket: R2Like;
  admission: AdmissionDeps;
  budget(): Promise<LedgerSummary>;
  /** One question under the ledger (runAsk with the deployed adapters). */
  ask(apiKey: string, requestId: string, params: AskParams): Promise<AskResult>;
  /** For Retry-After; the Worker's clock by default. */
  nowMs?: () => number;
}

/** The response for one question's result. */
function askResponse(r: AskResult, nowMs: number): Response {
  const spentN = (mn: number) => mn / 1000;
  switch (r.kind) {
    case "answer":
      return json({ answered: true, answer: r.answer, citations: r.citations, spentN: spentN(r.spentMn), cached: { embedding: r.embeddingCached } });
    case "not_found":
      return json({ answered: false, reason: "not found in your audio", citations: [], spentN: spentN(r.spentMn), cached: { embedding: r.embeddingCached } });
    case "retrieved":
      return json({ chunks: r.chunks, spentN: spentN(r.spentMn), cached: { embedding: r.embeddingCached } });
    case "budget": {
      const retryAfter = Math.max(1, Math.ceil((r.resetsAtMs - nowMs) / 1000));
      return Response.json({ error: "budget exhausted", reason: r.reason, resetsAt: new Date(r.resetsAtMs).toISOString() }, { status: 429, headers: { "retry-after": String(retryAfter) } });
    }
    case "failed":
      if (r.step === "ledger") return error(503, "ledger unavailable");
      return error(502, r.step === "search" ? "search failed" : "model call failed", { step: r.step });
  }
}

/**
 * Largest chunk accepted: about the largest audio the transcriber took in the M0 spike
 * (limits.ts whisperTurbo.maxRequestBytes, 2.56 MB as base64). 120 s of 32 kbps mono MP3 is ~0.5 MB.
 */
export const MAX_CHUNK_BYTES = 1_900_000;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const error = (status: number, message: string, extra: Record<string, unknown> = {}) => json({ error: message, ...extra }, status);

/** Compares two strings in time that does not depend on where they first differ. */
export function sameSecret(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function tenantOf(req: Request, keys: Record<string, string>): string | null {
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
  if (!m || typeof keys !== "object" || keys === null) return null;
  let found: string | null = null;
  for (const [name, token] of Object.entries(keys)) if (typeof token === "string" && sameSecret(m[1]!, token)) found = name;
  return found;
}

function isManifestShaped(x: unknown): x is ChunkManifest {
  if (typeof x !== "object" || x === null) return false;
  const m = x as Record<string, unknown>;
  return (
    typeof m["contentHash"] === "string" &&
    typeof m["totalSec"] === "number" &&
    Array.isArray(m["chunks"]) &&
    m["chunks"].every((c: unknown) => {
      if (typeof c !== "object" || c === null) return false;
      const r = c as Record<string, unknown>;
      return typeof r["index"] === "number" && typeof r["startSec"] === "number" && typeof r["durationSec"] === "number";
    })
  );
}

/**
 * Parses the API_KEYS secret: JSON { "<key name>": "<token>" }. Names outside KEY_NAME, or tokens
 * that are not strings, are left out and reported, so one bad entry disables only itself.
 */
export function parseApiKeys(raw: string): { keys: Record<string, string>; rejected: string[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { keys: {}, rejected: [] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { keys: {}, rejected: [] };
  const keys: Record<string, string> = {};
  const rejected: string[] = [];
  for (const [name, token] of Object.entries(parsed)) {
    if (KEY_NAME.test(name) && typeof token === "string" && token.length > 0) keys[name] = token;
    else rejected.push(name);
  }
  return { keys, rejected };
}

/**
 * What the server recorded for each uploaded chunk of a manifest: one head per chunk (at most 40).
 * A chunk is missing if it was never uploaded, or was stored without a measured length.
 */
async function storedChunks(bucket: R2Like, apiKey: string, manifest: ChunkManifest): Promise<{ audio: ChunkAudio[]; missing: number[] }> {
  const audio: ChunkAudio[] = [];
  const missing: number[] = [];
  for (const c of manifest.chunks) {
    const info = await bucket.head(audioKeyFor(apiKey, manifest.contentHash, c.index));
    const sha256 = info?.customMetadata?.["sha256"];
    const measuredSec = Number(info?.customMetadata?.["durationSec"]);
    if (!sha256 || !(measuredSec > 0)) missing.push(c.index);
    else audio.push({ sha256, measuredSec });
  }
  return { audio, missing };
}

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function handleApi(req: Request, deps: ApiDeps): Promise<Response> {
  const tenant = tenantOf(req, deps.apiKeys);
  if (!tenant) return error(401, "missing or invalid API key");
  const { pathname } = new URL(req.url);
  const { jobs } = deps.admission;

  let m = /^\/v1\/audio\/([^/]+)\/(\d+)$/.exec(pathname);
  if (m && req.method === "PUT") {
    const [, hash, idx] = m as unknown as [string, string, string];
    const index = Number(idx);
    if (!isContentHash(hash)) return error(400, "contentHash must be 64 lowercase hex characters");
    if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) return error(400, `chunk index must be 0..${MAX_CHUNKS - 1}`);
    const sha256 = (req.headers.get("x-chunk-sha256") ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha256)) return error(400, "x-chunk-sha256 header (hex SHA-256 of the chunk) is required");
    const length = Number(req.headers.get("content-length"));
    if (!(length > 0) || length > MAX_CHUNK_BYTES) return error(400, `content-length must be 1..${MAX_CHUNK_BYTES} bytes`);
    // A job's audio is pinned when the job is created, in every state: a retry uses the same audio.
    if (await jobs.get(jobIdFor(tenant, hash))) return error(409, "this audio belongs to an existing job and cannot be replaced");
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.length !== length) return error(400, "body length does not match content-length");
    // Checked here as well as by R2, so a mismatch never reaches storage.
    if ((await sha256Hex(bytes)) !== sha256) return error(400, "chunk does not match x-chunk-sha256");
    const mp3 = measureMp3(bytes);
    if (!mp3.ok) return error(400, `not an MP3 this service can measure: ${mp3.error}`);
    const key = audioKeyFor(tenant, hash, index);
    try {
      await deps.bucket.put(key, bytes, { sha256, customMetadata: { durationSec: String(mp3.seconds), sha256 } });
    } catch {
      return error(400, "chunk rejected by storage");
    }
    return json({ stored: key, measuredSec: mp3.seconds }, 201);
  }

  if (pathname === "/v1/ingest" && req.method === "POST") {
    let manifest: ChunkManifest;
    try {
      manifest = ((await req.json()) as { manifest: ChunkManifest }).manifest;
    } catch {
      return error(400, "body must be JSON: { manifest }");
    }
    if (!isManifestShaped(manifest)) return error(400, "manifest must be { contentHash, totalSec, chunks: [{ index, startSec, durationSec }] }");
    const v = validateManifest(manifest);
    if (!v.ok) return error(400, v.error);
    const { audio, missing } = await storedChunks(deps.bucket, tenant, manifest);
    if (missing.length) return error(409, "upload every chunk before starting ingestion", { missing });
    const measured = checkMeasured(manifest, audio);
    if (!measured.ok) return error(400, measured.error, { measured: measured.measured });
    const r = await onIngestRequest({ apiKey: tenant, manifest, chunkAudio: audio }, { ...deps.admission, pricing: DEFAULT_INGEST_CONFIG.pricing, models: DEFAULT_INGEST_CONFIG.models });
    if (!r.ok) return error(400, r.error);
    const job = await jobs.get(r.jobId);
    return json({ jobId: r.jobId, existing: r.existing, estimateNeurons: (job?.estimateMn ?? 0) / 1000 }, 202);
  }

  m = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
  if (m && req.method === "GET") {
    const job = await jobs.get(m[1]!);
    // Another key's job is reported as absent, not as forbidden.
    if (!job || job.apiKey !== tenant) return error(404, "no such job");
    return json({
      id: job.id,
      state: job.state,
      runNo: job.runNo,
      chunks: job.manifest.chunks.length,
      audioSeconds: job.manifest.totalSec,
      estimateNeurons: job.estimateMn / 1000,
      enqueuedAt: new Date(job.enqueuedAtMs).toISOString(),
      updatedAt: new Date(job.updatedAtMs).toISOString(),
      eligibleAfter: job.eligibleAfterMs === null ? null : new Date(job.eligibleAfterMs).toISOString(),
      failure: job.failure,
    });
  }

  m = /^\/v1\/jobs\/([^/]+)\/retry$/.exec(pathname);
  if (m && req.method === "POST") {
    const job = await jobs.get(m[1]!);
    if (!job || job.apiKey !== tenant) return error(404, "no such job");
    const r = await onRetry({ jobId: m[1]! }, deps.admission);
    if (r.ok) return json({ retried: m[1] }, 202);
    return error(r.error === "unknown job" ? 404 : 409, r.error);
  }

  if (pathname === "/v1/budget" && req.method === "GET") return json(await deps.budget());

  if (pathname === "/v1/ask" && req.method === "POST") {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return error(400, "body must be JSON");
    }
    const parsed = parseAskBody(body, DEFAULT_ASK_CONFIG);
    if (!parsed.ok) return error(400, parsed.error);
    // The platform's ray id names the request in the ledger; colons would break the reservation id.
    const requestId = (req.headers.get("cf-ray") ?? crypto.randomUUID()).replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) || crypto.randomUUID();
    let r: AskResult;
    try {
      r = await deps.ask(tenant, requestId, parsed.value);
    } catch {
      return Response.json({ error: "ledger unavailable" }, { status: 503, headers: { "retry-after": "30" } });
    }
    return askResponse(r, (deps.nowMs ?? Date.now)());
  }

  return error(404, "not found");
}
