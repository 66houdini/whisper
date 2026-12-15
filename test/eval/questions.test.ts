import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import type { AlignedWord } from "../../eval/lib/align";
import { locateQuote, quoteSpan, type Question } from "../../eval/questions";

const m = (word: string, t: number | null): AlignedWord => ({ word, start: t, end: t === null ? null : t + 0.5, matched: t !== null });

describe("question checker", () => {
  const book = ["the", "leopard", "man", "had", "a", "dreamy", "far", "away", "look", "in", "his", "eyes"];

  it("finds a quote's normalised words in the book", () => {
    expect(locateQuote(book, "a dreamy, far-away look")).toEqual({ from: 4, to: 8 });
    expect(locateQuote(book, "a sleepy look")).toBeNull();
  });

  it("a quote's span runs from its first matched word's start to its last matched word's end", () => {
    const aligned = book.map((w, i) => m(w, i === 6 ? null : 10 + i));
    expect(quoteSpan(aligned, { from: 4, to: 8 }, { from: 0, to: 11 })).toEqual({ ok: true, startSec: 14, endSec: 18.5 });
  });

  it("questions validator: a span outside reliable alignment is rejected", () => {
    const aligned = book.map((w, i) => m(w, i < 6 ? 10 + i : null));
    // the quote lies past the scoring region's end
    expect(quoteSpan(aligned, { from: 7, to: 10 }, { from: 0, to: 5 }).ok).toBe(false);
    // inside the region, but under half its words matched
    expect(quoteSpan(aligned, { from: 4, to: 9 }, { from: 0, to: 11 }).ok).toBe(false);
  });
});

describe.skipIf(!existsSync("eval/data/questions.json"))("eval/data/questions.json", () => {
  const qs = existsSync("eval/data/questions.json") ? (JSON.parse(readFileSync("eval/data/questions.json", "utf8")) as Question[]) : [];

  it("questions: 50 answerable (at least 8 per item, aow included), 5 offtopic, 5 nearmiss, ids unique", () => {
    const answerable = qs.filter((q) => q.kind === "answerable");
    expect(answerable).toHaveLength(50);
    for (const item of ["leopard", "warprayer", "packletide", "aow"]) expect(answerable.filter((q) => q.item === item).length).toBeGreaterThanOrEqual(8);
    expect(qs.filter((q) => q.kind === "offtopic")).toHaveLength(5);
    expect(qs.filter((q) => q.kind === "nearmiss")).toHaveLength(5);
    expect(new Set(qs.map((q) => q.id)).size).toBe(qs.length);
  });

  it("every answerable quote occurs in its item's book text and its span comes from the alignment", async () => {
    const { checkQuestions } = await import("../../eval/questions");
    expect(checkQuestions(qs)).toEqual([]);
  });
});
