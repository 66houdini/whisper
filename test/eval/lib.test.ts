import { describe, expect, it } from "vitest";
import fc from "fast-check";
import type { Word } from "../../src/core/chunking";
import { normaliseWords } from "../../eval/lib/normalise";
import { wer } from "../../eval/lib/wer";
import { alignWords, reliableSpans } from "../../eval/lib/align";
import { chunkFixedTokens, chunkTimeWindows } from "../../eval/lib/chunkers";
import { chanceMrr, chanceRecallAt, mrr, rankOf, recallAt, relevantChunk } from "../../eval/lib/metrics";

/** Words one second apart, each lasting 0.8 s. */
const timed = (ws: string[], t0 = 0): Word[] => ws.map((word, i) => ({ word, start: t0 + i, end: t0 + i + 0.8 }));

describe("normaliseWords", () => {
  it("normaliseWords: digits, ordinals, apostrophes and dashes", () => {
    expect(normaliseWords("Chapter 4 — the 1st of 20 men; don't")).toEqual(["chapter", "four", "the", "first", "of", "twenty", "men", "don't"]);
  });
  it("curly apostrophes, hyphenated words, compound numbers and letters with diacritics", () => {
    expect(normaliseWords("Leopard Man’s far-away 25 Tzŭ “Mrs. Packletide's” 105")).toEqual([
      "leopard", "man's", "far", "away", "twenty", "five", "tzŭ", "mrs", "packletide's", "one", "hundred", "five",
    ]);
  });
  it("spelled-out and written numbers normalise alike", () => {
    expect(normaliseWords("twenty-first")).toEqual(normaliseWords("21st"));
    expect(normaliseWords("two thousand twenty")).toEqual(normaliseWords("2020"));
  });
});

describe("wer", () => {
  it("wer: identical is 0; one substitution in 4 is 0.25; empty hypothesis is 1", () => {
    const ref = ["a", "b", "c", "d"];
    expect(wer(ref, ref).wer).toBe(0);
    expect(wer(ref, ["a", "x", "c", "d"])).toEqual({ wer: 0.25, substitutions: 1, deletions: 0, insertions: 0, refWords: 4 });
    expect(wer(ref, []).wer).toBe(1);
    expect(wer(ref, []).deletions).toBe(4);
  });
  it("counts an insertion and a deletion separately", () => {
    expect(wer(["a", "b", "c"], ["a", "c", "d"])).toEqual({ wer: 2 / 3, substitutions: 0, deletions: 1, insertions: 1, refWords: 3 });
  });
});

describe("alignWords", () => {
  it("alignWords: identical text matches every word with its time", () => {
    const spoken = timed(["The", "art", "of", "war."]);
    const a = alignWords(normaliseWords("the art of war"), spoken);
    expect(a.map((w) => [w.word, w.matched, w.start])).toEqual([["the", true, 0], ["art", true, 1], ["of", true, 2], ["war", true, 3]]);
  });

  it("alignWords: a skipped sentence and an inserted phrase stay unmatched and timestamps stay monotonic", () => {
    fc.assert(
      fc.property(fc.integer({ min: 20, max: 120 }), fc.nat(), fc.nat(), fc.integer({ min: 1, max: 8 }), fc.integer({ min: 1, max: 5 }), (n, a, b, skip, ins) => {
        const book = Array.from({ length: n }, (_, i) => `w${i}`);
        const skipAt = a % (n - skip);
        const insAt = b % n;
        const kept = book.filter((_, i) => i < skipAt || i >= skipAt + skip);
        const extra = Array.from({ length: ins }, (_, i) => `x${i}`);
        const spokenWords = [...kept.slice(0, insAt), ...extra, ...kept.slice(insAt)];
        const aligned = alignWords(book, timed(spokenWords));
        expect(aligned.map((w) => w.word)).toEqual(book);
        aligned.forEach((w, i) => expect(w.matched).toBe(i < skipAt || i >= skipAt + skip));
        const starts = aligned.filter((w) => w.matched).map((w) => w.start!);
        starts.forEach((s, i) => i > 0 && expect(s).toBeGreaterThan(starts[i - 1]!));
      }),
      { numRuns: 200 },
    );
  });

  it("a spoken word that normalises to several tokens gives each its time", () => {
    const a = alignWords(normaliseWords("twenty five men"), timed(["25", "men"]));
    expect(a.map((w) => [w.word, w.start])).toEqual([["twenty", 0], ["five", 0], ["men", 1]]);
  });
});

describe("reliableSpans", () => {
  it("reliableSpans: runs shorter than minRun are dropped", () => {
    const m = (word: string, t: number | null) => ({ word, start: t, end: t === null ? null : t + 0.5, matched: t !== null });
    const aligned = [m("a", 0), m("b", 1), m("c", 2), m("x", null), m("d", 4), m("e", 5), m("f", 6), m("g", 7), m("h", 8), m("y", null)];
    expect(reliableSpans(aligned, 5)).toEqual([{ from: 4, to: 8, startSec: 4, endSec: 8.5 }]);
    expect(reliableSpans(aligned, 3)).toHaveLength(2);
  });
});

describe("chunkers", () => {
  const wordStream = fc.array(fc.tuple(fc.double({ min: 0.05, max: 3, noNaN: true }), fc.double({ min: 0.05, max: 1, noNaN: true })), { minLength: 1, maxLength: 900 }).map((gaps) => {
    let t = 0;
    return gaps.map(([gap, dur], i) => {
      const w = { word: `w${i}`, start: t + gap, end: t + gap + dur };
      t = w.end;
      return w;
    });
  });

  it("chunkers: every word lands in exactly one chunk, in order; no fixed-token chunk exceeds 300 tokens; no time window spans more than 60 s", () => {
    fc.assert(
      fc.property(wordStream, (words) => {
        const all = words.map((w) => w.word).join(" ");
        const fixed = chunkFixedTokens(words);
        const timeW = chunkTimeWindows(words);
        for (const chunks of [fixed, timeW]) {
          expect(chunks.map((c) => c.text).join(" ")).toBe(all);
          chunks.forEach((c, i) => expect(c.index).toBe(i));
        }
        for (const c of fixed) expect(c.tokenCount).toBeLessThanOrEqual(300);
        for (const c of timeW) expect(c.endSec - c.startSec).toBeLessThanOrEqual(60);
      }),
      { numRuns: 100 },
    );
  });

  it("a fixed-token chunk holds 214 words at 1.4 tokens a word", () => {
    const chunks = chunkFixedTokens(timed(Array.from({ length: 500 }, (_, i) => `w${i}`)));
    expect(chunks.map((c) => c.text.split(" ").length)).toEqual([214, 214, 72]);
  });
});

describe("metrics", () => {
  const chunk = (index: number, startSec: number, endSec: number) => ({ index, text: "", startSec, endSec, tokenCount: 0 });

  it("relevantChunk: a midpoint on a boundary or in a gap picks exactly one chunk", () => {
    const touching = [chunk(0, 0, 10), chunk(1, 10, 20)];
    expect(relevantChunk(touching, 8, 12)).toBe(0);
    expect(relevantChunk(touching, 14, 18)).toBe(1);
    const gapped = [chunk(0, 0, 10), chunk(1, 12, 20)];
    expect(relevantChunk(gapped, 10.5, 11.5)).toBe(1);
    expect(relevantChunk(gapped, 30, 40)).toBe(1);
  });

  it("metrics: recallAt and mrr on hand-computed ranks; chanceRecallAt(20, 3) = 0.15; chanceMrr(1) = 1", () => {
    expect(rankOf([5, 2, 9], 2)).toBe(2);
    expect(rankOf([5, 2, 9], 7)).toBeNull();
    const ranks = [1, 3, null, 2];
    expect(recallAt(ranks, 1)).toBe(0.25);
    expect(recallAt(ranks, 3)).toBe(0.75);
    expect(mrr(ranks)).toBeCloseTo((1 + 1 / 3 + 0 + 1 / 2) / 4, 12);
    expect(chanceRecallAt(20, 3)).toBeCloseTo(0.15, 12);
    expect(chanceRecallAt(2, 3)).toBe(1);
    expect(chanceMrr(1)).toBe(1);
    expect(chanceMrr(4)).toBeCloseTo((1 + 1 / 2 + 1 / 3 + 1 / 4) / 4, 12);
  });
});
