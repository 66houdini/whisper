/**
 * Audio chunk manifests, seam deduplication, and transcript-to-retrieval chunking.
 *
 * Audio is pre-split by the client (decided after the M0 spike): the Worker never parses audio, it
 * validates the manifest the client sends. Adjacent chunks overlap by a few seconds so no word is
 * cut in half; assembly then keeps each word heard in an overlap exactly once.
 */
import { isContentHash, sha256Hex } from "./ids";

export interface AudioChunk {
  index: number;
  /** Position in the original file, in seconds. */
  startSec: number;
  /** Length of this chunk, overlap included: what the transcriber is billed for. */
  durationSec: number;
}

export interface ChunkManifest {
  contentHash: string;
  totalSec: number;
  chunks: AudioChunk[];
}

export const MAX_OVERLAP_SEC = 5;
export const MAX_CHUNK_SEC = 600;
/**
 * At most this many chunks per file. The per-key quota already caps a job at about 56 minutes (about
 * 29 chunks), and steps that read one object per chunk must stay within 50 Cloudflare calls.
 */
export const MAX_CHUNKS = 40;
/** Every chunk but the last must be longer than two overlaps, so only neighbours ever overlap. */
const MIN_INNER_CHUNK_SEC = 2 * MAX_OVERLAP_SEC;
const EPS = 1e-6;

export function validateManifest(m: ChunkManifest): { ok: true } | { ok: false; error: string } {
  if (!isContentHash(m.contentHash)) return { ok: false, error: "contentHash must be 64 lowercase hex characters" };
  if (m.chunks.length === 0) return { ok: false, error: "manifest has no chunks" };
  if (m.chunks.length > MAX_CHUNKS) return { ok: false, error: `a file may have at most ${MAX_CHUNKS} chunks, got ${m.chunks.length}` };
  let prevEnd = 0;
  for (let i = 0; i < m.chunks.length; i++) {
    const c = m.chunks[i]!;
    if (c.index !== i) return { ok: false, error: `chunk ${i} has index ${c.index}` };
    if (!(c.durationSec > 0) || c.durationSec > MAX_CHUNK_SEC) return { ok: false, error: `chunk ${i} duration must be in (0, ${MAX_CHUNK_SEC}] s` };
    if (i < m.chunks.length - 1 && c.durationSec <= MIN_INNER_CHUNK_SEC) return { ok: false, error: `chunk ${i} is shorter than ${MIN_INNER_CHUNK_SEC} s` };
    if (i === 0) {
      if (Math.abs(c.startSec) > EPS) return { ok: false, error: "first chunk must start at 0" };
    } else {
      const overlap = prevEnd - c.startSec;
      if (overlap < -EPS) return { ok: false, error: `gap of ${-overlap} s before chunk ${i}` };
      if (overlap > MAX_OVERLAP_SEC + EPS) return { ok: false, error: `overlap of ${overlap} s before chunk ${i} exceeds ${MAX_OVERLAP_SEC} s` };
    }
    prevEnd = c.startSec + c.durationSec;
  }
  if (Math.abs(prevEnd - m.totalSec) > 0.01) return { ok: false, error: `chunks end at ${prevEnd} s but totalSec is ${m.totalSec}` };
  return { ok: true };
}

/** How the upload CLI pre-splits audio: 120 s chunks overlapping by 2 s, the last one shorter. */
/**
 * What the server knows about one uploaded chunk (M5): the SHA-256 R2 verified on upload, and the
 * length measured from its MP3 frames. Pinned to the job when it is created; every cost uses
 * measuredSec, and transcription refuses audio whose checksum no longer matches.
 */
export interface ChunkAudio {
  sha256: string;
  measuredSec: number;
}

/** How far a chunk's declared length may be from its measured one: MP3 frames are 26-72 ms, encoder priming ~70 ms. */
export const DURATION_TOLERANCE_SEC = 0.25;

/** Declared lengths must match measured ones within the tolerance, one measurement per chunk. */
export function checkMeasured(manifest: ChunkManifest, audio: readonly ChunkAudio[]): { ok: true } | { ok: false; error: string; measured: number[] } {
  const measured = audio.map((a) => a.measuredSec);
  if (audio.length !== manifest.chunks.length) return { ok: false, error: `expected ${manifest.chunks.length} measured chunks, got ${audio.length}`, measured };
  const off = manifest.chunks.filter((c, i) => !(Math.abs(c.durationSec - audio[i]!.measuredSec) <= DURATION_TOLERANCE_SEC)).map((c) => c.index);
  if (off.length) return { ok: false, error: `declared durationSec differs from the measured audio by more than ${DURATION_TOLERANCE_SEC} s for chunk(s) ${off.join(", ")}`, measured };
  return { ok: true };
}

/** Test and simulator stand-in: chunks measured exactly as declared, with a stable checksum per chunk. */
export function declaredAudio(manifest: ChunkManifest): ChunkAudio[] {
  return manifest.chunks.map((c) => ({ sha256: sha256Hex(`${manifest.contentHash}|${c.index}`), measuredSec: c.durationSec }));
}

export const CHUNK_SEC = 120;
export const OVERLAP_SEC = 2;

export function planChunks(totalSec: number, chunkSec = CHUNK_SEC, overlapSec = OVERLAP_SEC): AudioChunk[] {
  if (!(totalSec > 0)) throw new RangeError(`totalSec must be positive, got ${totalSec}`);
  const chunks: AudioChunk[] = [];
  for (let s = 0, i = 0; ; i++) {
    if (totalSec - s <= chunkSec) {
      chunks.push({ index: i, startSec: s, durationSec: totalSec - s });
      return chunks;
    }
    chunks.push({ index: i, startSec: s, durationSec: chunkSec });
    s += chunkSec - overlapSec;
  }
}

export interface Word {
  word: string;
  /** Absolute seconds in the original file. */
  start: number;
  end: number;
}

/**
 * Stitches per-chunk words (already in absolute time) into one timeline. For the seam between
 * chunks i and i+1, at the midpoint of their overlap, chunk i keeps the words whose midpoint is
 * before it and chunk i+1 keeps the rest. A word heard by both chunks is therefore kept once.
 */
export function assembleWords(manifest: ChunkManifest, perChunk: readonly (readonly Word[])[]): Word[] {
  const n = manifest.chunks.length;
  if (perChunk.length !== n) throw new RangeError(`expected words for ${n} chunks, got ${perChunk.length}`);
  const seam = (i: number) => {
    const a = manifest.chunks[i]!;
    const b = manifest.chunks[i + 1]!;
    return (a.startSec + a.durationSec + b.startSec) / 2;
  };
  const out: Word[] = [];
  for (let i = 0; i < n; i++) {
    const lo = i > 0 ? seam(i - 1) : Number.NEGATIVE_INFINITY;
    const hi = i < n - 1 ? seam(i) : Number.POSITIVE_INFINITY;
    for (const w of perChunk[i]!) {
      const mid = (w.start + w.end) / 2;
      if (mid >= lo && mid < hi) out.push(w);
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

export interface RetrievalChunk {
  index: number;
  text: string;
  startSec: number;
  endSec: number;
  tokenCount: number;
}

export interface ChunkerOptions {
  minTokens: number;
  maxTokens: number;
  /** Rough English average; the embedding model's own tokenizer is not available in the Worker. */
  tokensPerWord: number;
}

export const DEFAULT_CHUNKER: ChunkerOptions = { minTokens: 200, maxTokens: 400, tokensPerWord: 1.4 };

const SENTENCE_END = /[.?!]["')\]]*$/;

/**
 * Greedy chunking over timestamped words: close a chunk at a sentence end once it has minTokens,
 * and before it would exceed maxTokens. Every word lands in exactly one chunk, in order.
 */
export function chunkTranscript(words: readonly Word[], o: ChunkerOptions = DEFAULT_CHUNKER): RetrievalChunk[] {
  const chunks: RetrievalChunk[] = [];
  let current: Word[] = [];
  const tokens = (n: number) => Math.ceil(n * o.tokensPerWord);
  const close = () => {
    if (current.length === 0) return;
    chunks.push({
      index: chunks.length,
      text: current.map((w) => w.word).join(" "),
      startSec: current[0]!.start,
      endSec: current[current.length - 1]!.end,
      tokenCount: tokens(current.length),
    });
    current = [];
  };
  for (const w of words) {
    if (current.length > 0 && tokens(current.length + 1) > o.maxTokens) close();
    current.push(w);
    if (tokens(current.length) >= o.minTokens && SENTENCE_END.test(w.word)) close();
  }
  close();
  return chunks;
}
