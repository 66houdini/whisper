import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_CHUNKER, MAX_OVERLAP_SEC, assembleWords, chunkTranscript, validateManifest, type ChunkManifest, type Word } from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";

/**
 * A true word timeline is cut into overlapping chunks the way a transcriber hears them: a chunk
 * "hears" every word whose midpoint falls inside it, so words in an overlap are heard twice.
 * Assembly must recover the true timeline exactly: nothing duplicated, nothing dropped.
 */
const scenario = fc
  .record({
    durations: fc.array(fc.integer({ min: 11, max: 120 }), { minLength: 1, maxLength: 8 }),
    last: fc.integer({ min: 1, max: 120 }),
    overlap: fc.integer({ min: 0, max: MAX_OVERLAP_SEC * 10 }).map((x) => x / 10),
    gaps: fc.array(fc.integer({ min: 0, max: 15 }).map((x) => x / 10), { minLength: 1, maxLength: 2000 }),
    lengths: fc.array(fc.integer({ min: 1, max: 9 }).map((x) => x / 10), { minLength: 1, maxLength: 2000 }),
  })
  .map(({ durations, last, overlap, gaps, lengths }) => {
    const all = [...durations, last];
    const chunks = [];
    let start = 0;
    for (let i = 0; i < all.length; i++) {
      chunks.push({ index: i, startSec: start, durationSec: all[i]! });
      start = start + all[i]! - overlap;
    }
    const lastChunk = chunks[chunks.length - 1]!;
    const totalSec = lastChunk.startSec + lastChunk.durationSec;
    const manifest: ChunkManifest = { contentHash: sha256Hex("x"), totalSec, chunks };
    const truth: Word[] = [];
    let t = 0;
    for (let i = 0; ; i++) {
      t += gaps[i % gaps.length]!;
      const end = t + lengths[i % lengths.length]!;
      if (end > totalSec) break;
      truth.push({ word: `w${i}`, start: t, end });
      t = end;
    }
    const mid = (x: Word) => (x.start + x.end) / 2;
    const heard = chunks.map((c) => truth.filter((x) => mid(x) >= c.startSec && mid(x) < c.startSec + c.durationSec));
    return { manifest, truth, heard };
  });

describe("assembleWords properties", () => {
  it("recovers the true word timeline exactly from overlapping chunks", () => {
    fc.assert(
      fc.property(scenario, ({ manifest, truth, heard }) => {
        expect(validateManifest(manifest)).toEqual({ ok: true });
        expect(assembleWords(manifest, heard)).toEqual(truth);
      }),
      { numRuns: 300 },
    );
  });
});

describe("chunkTranscript properties", () => {
  const wordsArb = fc
    .array(fc.record({ end: fc.boolean(), len: fc.integer({ min: 1, max: 20 }).map((x) => x / 10) }), { maxLength: 1500 })
    .map((xs) => {
      let t = 0;
      return xs.map((x, i) => {
        const word = { word: `w${i}${x.end ? "." : ""}`, start: t, end: t + x.len };
        t += x.len + 0.1;
        return word;
      });
    });

  it("covers every word once, in order, within token bounds and with non-decreasing times", () => {
    fc.assert(
      fc.property(wordsArb, (words) => {
        const chunks = chunkTranscript(words);
        expect(chunks.map((c) => c.text).join(" ")).toBe(words.map((x) => x.word).join(" "));
        chunks.forEach((c, i) => {
          expect(c.index).toBe(i);
          expect(c.tokenCount).toBeLessThanOrEqual(DEFAULT_CHUNKER.maxTokens);
          if (i < chunks.length - 1) expect(c.tokenCount).toBeGreaterThanOrEqual(DEFAULT_CHUNKER.minTokens);
          expect(c.startSec).toBeLessThanOrEqual(c.endSec);
          if (i > 0) expect(c.startSec).toBeGreaterThanOrEqual(chunks[i - 1]!.endSec);
        });
      }),
      { numRuns: 300 },
    );
  });
});
