import { describe, expect, it } from "vitest";
import type { AlignedWord } from "../../eval/lib/align";
import { scoringRegion, segmentReference } from "../../eval/lib/regions";

const m = (word: string, t: number | null): AlignedWord => ({ word, start: t, end: t === null ? null : t + 0.5, matched: t !== null });

describe("scoringRegion", () => {
  it("runs from the first to the last reliable span, keeping unmatched book words inside it", () => {
    // book: two unread words, a 5-word run, one misread word, a 5-word run, two unread words
    const aligned = [m("u1", null), m("u2", null), ...[10, 11, 12, 13, 14].map((t, i) => m(`a${i}`, t)), m("x", null), ...[16, 17, 18, 19, 20].map((t, i) => m(`b${i}`, t)), m("u3", null), m("u4", null)];
    expect(scoringRegion(aligned, 5)).toEqual({ from: 2, to: 12, startSec: 10, endSec: 20.5, bookWords: 11, matched: 10 });
  });
  it("is null when nothing aligned reliably", () => {
    expect(scoringRegion([m("a", 1), m("b", null)], 5)).toBeNull();
  });
});

describe("segmentReference", () => {
  it("takes the book words from the first matched word starting at or after the cut to the last matched word ending by its end", () => {
    const aligned = [m("a", 170), m("b", 179.8), m("c", 180.2), m("d", null), m("e", 250), m("f", 299.4), m("g", 299.8), m("h", 310)];
    // f ends 299.9 ≤ 300; g ends 300.3 > 300
    expect(segmentReference(aligned, 180, 300)).toEqual(["c", "d", "e", "f"]);
  });
});
