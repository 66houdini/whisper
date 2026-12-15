/**
 * VectorStore over Vectorize. Writes are asynchronous in Vectorize: an upsert returns a mutation id
 * and becomes readable later, which is why core verifies by reading back (the verify step).
 */
import type { ProcessedUpTo, VectorMatch, VectorRecord, VectorStore } from "../core/ports";
import type { VectorizeLike } from "./bindings";

/** Documented limit for one binding upsert call. */
const UPSERT_BATCH = 1000;
/** Ids per getByIds call: undocumented, measured as exactly 20 by the M3 integration run (error 40007 above it). */
const DEFAULT_GETBYIDS_BATCH = 20;
/** Vectorize allows 10 KiB of metadata per vector; the text field gets this much, the rest is small. */
export const MAX_METADATA_TEXT_BYTES = 8_000;

const utf8 = new TextEncoder();

/** The longest prefix of `text` whose UTF-8 encoding fits in `maxBytes`, cut on a character boundary. */
function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8.encode(text).length <= maxBytes) return text;
  let bytes = 0;
  let out = "";
  for (const ch of text) {
    const n = utf8.encode(ch).length;
    if (bytes + n > maxBytes) break;
    bytes += n;
    out += ch;
  }
  return out;
}

/** The metadata ingest writes, or null if any field is missing or of the wrong type. */
function readMetadata(m: Record<string, unknown> | undefined): VectorRecord["metadata"] | null {
  if (!m) return null;
  const { jobId, apiKey, chunkIndex, startSec, endSec, text } = m;
  if (typeof jobId !== "string" || typeof apiKey !== "string" || typeof text !== "string") return null;
  if (![chunkIndex, startSec, endSec].every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  return { jobId, apiKey, chunkIndex: chunkIndex as number, startSec: startSec as number, endSec: endSec as number, text };
}

export class VectorizeStore implements VectorStore {
  private readonly getByIdsBatch: number;

  constructor(
    private readonly index: VectorizeLike,
    opts: { getByIdsBatch?: number } = {},
  ) {
    this.getByIdsBatch = opts.getByIdsBatch ?? DEFAULT_GETBYIDS_BATCH;
  }

  /** Returns the last call's mutation id: the index processes mutations in order, so reaching it covers the rest. */
  async upsert(vectors: VectorRecord[]): Promise<{ mutationId: string | null }> {
    let mutationId: string | null = null;
    for (let i = 0; i < vectors.length; i += UPSERT_BATCH) {
      const r = await this.index.upsert(
        vectors.slice(i, i + UPSERT_BATCH).map((v) => ({
          id: v.id,
          values: v.values,
          metadata: { ...v.metadata, text: truncateUtf8(v.metadata.text, MAX_METADATA_TEXT_BYTES) },
        })),
      );
      mutationId = r?.mutationId ? String(r.mutationId) : null;
    }
    return { mutationId };
  }

  /**
   * returnMetadata "all": "indexed" may truncate the chunk text a citation needs. The filter needs the
   * apiKey metadata index (created M5). A match of another key is dropped even if the filter let it by.
   */
  async query(req: { vector: number[]; topK: number; apiKey: string }): Promise<VectorMatch[]> {
    const r = await this.index.query(req.vector, { topK: req.topK, filter: { apiKey: req.apiKey }, returnMetadata: "all" });
    const out: VectorMatch[] = [];
    for (const m of r?.matches ?? []) {
      const metadata = readMetadata(m.metadata);
      if (!metadata || metadata.apiKey !== req.apiKey || typeof m.score !== "number") continue;
      out.push({ id: m.id, score: m.score, metadata });
    }
    return out.sort((a, b) => b.score - a.score);
  }

  async processedUpTo(): Promise<ProcessedUpTo> {
    const d = await this.index.describe();
    const at = d.processedUpToDatetime;
    const atMs = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : NaN;
    return { mutationId: d.processedUpToMutation === undefined || d.processedUpToMutation === "" ? null : String(d.processedUpToMutation), atMs: Number.isFinite(atMs) ? atMs : null };
  }

  async getByIds(ids: string[]): Promise<VectorRecord[]> {
    const out: VectorRecord[] = [];
    for (let i = 0; i < ids.length; i += this.getByIdsBatch) {
      for (const v of await this.index.getByIds(ids.slice(i, i + this.getByIdsBatch))) {
        const m = v.metadata ?? {};
        out.push({
          id: v.id,
          values: Array.from(v.values),
          metadata: {
            jobId: String(m["jobId"] ?? ""),
            apiKey: String(m["apiKey"] ?? ""),
            chunkIndex: Number(m["chunkIndex"] ?? -1),
            startSec: Number(m["startSec"] ?? 0),
            endSec: Number(m["endSec"] ?? 0),
            text: String(m["text"] ?? ""),
          },
        });
      }
    }
    return out;
  }
}
