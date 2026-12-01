import { describe, expect, it } from "vitest";
import {
  DEFAULT_CHUNKER,
  MAX_CHUNKS,
  assembleWords,
  chunkTranscript,
  validateManifest,
  type ChunkManifest,
  type Word,
} from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";

const H = sha256Hex("audio");
const m = (chunks: [number, number][], totalSec: number, contentHash = H): ChunkManifest => ({
  contentHash,
  totalSec,
  chunks: chunks.map(([startSec, durationSec], index) => ({ index, startSec, durationSec })),
});
const w = (word: string, start: number, end: number): Word => ({ word, start, end });

describe("validateManifest", () => {
  it("accepts a well-formed pre-split manifest with 2 s overlaps", () => {
    expect(validateManifest(m([[0, 120], [118, 120], [236, 30]], 266))).toEqual({ ok: true });
    expect(validateManifest(m([[0, 45]], 45))).toEqual({ ok: true });
  });

  it("rejects malformed manifests", () => {
    const bad: [string, ChunkManifest][] = [
      ["empty", m([], 0)],
      ["overlap over 5 s", m([[0, 120], [114, 120]], 234)],
      ["gap", m([[0, 120], [121, 120]], 241)],
      ["wrong total", m([[0, 120], [118, 120]], 300)],
      ["not starting at 0", m([[1, 120]], 121)],
      ["indices out of order", { contentHash: H, totalSec: 238, chunks: [{ index: 1, startSec: 0, durationSec: 120 }, { index: 0, startSec: 118, durationSec: 120 }] }],
      ["chunk too long", m([[0, 601]], 601)],
      ["zero duration", m([[0, 0]], 0)],
      ["tiny middle chunk", m([[0, 120], [118, 8], [124, 60]], 184)],
      ["bad content hash", m([[0, 10]], 10, "nope")],
    ];
    for (const [why, manifest] of bad) {
      const r = validateManifest(manifest);
      expect(r.ok, why).toBe(false);
      if (!r.ok) expect(r.error.length, why).toBeGreaterThan(0);
    }
  });
});

describe("chunk cap", () => {
  const nChunks = (n: number) => m(Array.from({ length: n }, (_, i) => [i * 118, 120] as [number, number]), (n - 1) * 118 + 120);
  it("accepts 40 chunks and rejects 41", () => {
    expect(MAX_CHUNKS).toBe(40);
    expect(validateManifest(nChunks(40))).toEqual({ ok: true });
    const r = validateManifest(nChunks(41));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("at most 40 chunks");
  });
});

describe("assembleWords", () => {
  it("keeps each word heard in an overlap once, by which side of the seam midpoint it falls", () => {
    const manifest = m([[0, 10], [8, 10]], 18); // overlap 8..10, seam midpoint 9
    const a = [w("one", 1, 2), w("two", 7.5, 8.4), w("three", 8.6, 9.2), w("four", 9.4, 9.9)];
    const b = [w("two", 7.9, 8.4), w("three", 8.6, 9.2), w("four", 9.4, 9.9), w("five", 11, 12)];
    expect(assembleWords(manifest, [a, b]).map((x) => x.word)).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("returns words in time order even if a chunk's words arrive out of order", () => {
    const out = assembleWords(m([[0, 10]], 10), [[w("b", 5, 6), w("a", 1, 2)]]);
    expect(out.map((x) => x.word)).toEqual(["a", "b"]);
  });

  it("refuses per-chunk word lists that do not match the manifest", () => {
    expect(() => assembleWords(m([[0, 10]], 10), [])).toThrow();
  });
});

describe("chunkTranscript", () => {
  const sentence = (n: number, start: number): Word[] =>
    Array.from({ length: n }, (_, i) => w(i === n - 1 ? `end${start + i}.` : `w${start + i}`, start + i, start + i + 0.5));

  it("closes at a sentence end once the chunk reaches minTokens", () => {
    const words = [...sentence(150, 0), ...sentence(150, 150)]; // 150 words = 210 tokens each
    const chunks = chunkTranscript(words);
    expect(chunks.map((c) => c.tokenCount)).toEqual([210, 210]);
    expect(chunks[0]).toMatchObject({ index: 0, startSec: 0, endSec: 149.5 });
    expect(chunks[1]).toMatchObject({ index: 1, startSec: 150, endSec: 299.5 });
  });

  it("cuts at maxTokens when no sentence ends", () => {
    const words = Array.from({ length: 700 }, (_, i) => w(`w${i}`, i, i + 0.5));
    const chunks = chunkTranscript(words);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(DEFAULT_CHUNKER.maxTokens);
    expect(chunks.slice(0, -1).every((c) => c.tokenCount >= DEFAULT_CHUNKER.minTokens)).toBe(true);
    expect(chunks.map((c) => c.text).join(" ")).toBe(words.map((x) => x.word).join(" "));
  });

  it("an empty transcript has no chunks; a short one has one", () => {
    expect(chunkTranscript([])).toEqual([]);
    expect(chunkTranscript([w("hi.", 0, 1)])).toEqual([{ index: 0, text: "hi.", startSec: 0, endSec: 1, tokenCount: 2 }]);
  });
});
