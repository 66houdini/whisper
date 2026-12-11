/**
 * The public HTTP API (M4). Translates requests into core calls; all policy lives in core.
 *
 *   PUT  /v1/audio/:contentHash/:index   one pre-split chunk, stored under the caller's key; R2 checks it against x-chunk-sha256
 *   POST /v1/ingest                      { manifest } once every chunk is uploaded
 *   GET  /v1/jobs/:id                    job state
 *   POST /v1/jobs/:id/retry              start a new run of a failed job
 *   GET  /v1/budget                      today's Neurons
 *
 * Every request needs `Authorization: Bearer <token>`; the key's name is the tenant for quotas.
 */
import { onIngestRequest, onRetry, type AdmissionDeps } from "../core/admission";
import { MAX_CHUNKS, validateManifest, type ChunkManifest } from "../core/chunking";
import { KEY_NAME, audioKeyFor, isContentHash, jobIdFor } from "../core/ids";
import { DEFAULT_INGEST_CONFIG } from "../core/ingest";
import type { R2Like } from "./bindings";
import type { LedgerSummary } from "./ledger-store";

export interface ApiDeps {
  /** Key name -> token. */
  apiKeys: Record<string, string>;
  bucket: R2Like;
  admission: AdmissionDeps;
  budget(): Promise<LedgerSummary>;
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

async function listChunkIndices(bucket: R2Like, apiKey: string, contentHash: string): Promise<Set<number>> {
  const prefix = audioKeyFor(apiKey, contentHash, 0).slice(0, -1);
  const out = new Set<number>();
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor ? { prefix, cursor } : { prefix });
    for (const o of page.objects) out.add(Number(o.key.slice(prefix.length)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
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
    if (!req.body) return error(400, "empty body");
    // The audio of a job that exists is fixed unless that job failed (a retry may follow a re-upload).
    const existing = await jobs.get(jobIdFor(tenant, hash));
    if (existing && existing.state !== "failed") return error(409, "this audio belongs to a job that has not failed; it cannot be replaced");
    try {
      await deps.bucket.put(audioKeyFor(tenant, hash, index), req.body, { sha256 });
    } catch {
      return error(400, "chunk rejected by storage (most often: it does not match x-chunk-sha256)");
    }
    return json({ stored: audioKeyFor(tenant, hash, index) }, 201);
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
    const present = await listChunkIndices(deps.bucket, tenant, manifest.contentHash);
    const missing = manifest.chunks.map((c) => c.index).filter((i) => !present.has(i));
    if (missing.length) return error(409, "upload every chunk before starting ingestion", { missing });
    const r = await onIngestRequest({ apiKey: tenant, manifest }, { ...deps.admission, pricing: DEFAULT_INGEST_CONFIG.pricing, models: DEFAULT_INGEST_CONFIG.models });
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

  return error(404, "not found");
}
