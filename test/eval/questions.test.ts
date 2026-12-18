import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import type { AlignedWord } from "../../eval/lib/align";
import { locateQuote, QUESTION_EXEMPTIONS, quoteSpan, type Question } from "../../eval/questions";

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

  it("questions validator: a quote whose first or last matched word is outside every reliable span is rejected", () => {
    // runs of matched words: 0-4 (five, reliable), 6 (alone), 8-11 (four, not reliable)
    const aligned = book.map((w, i) => m(w, i === 5 || i === 7 ? null : 10 + i));
    // the quote ends on word 8, in the four-word run
    expect(quoteSpan(aligned, { from: 4, to: 8 }, { from: 0, to: 11 }).ok).toBe(false);
    // the quote starts and ends inside the reliable run
    expect(quoteSpan(aligned, { from: 1, to: 4 }, { from: 0, to: 11 }).ok).toBe(true);
  });

  it("an owner exemption lifts only the reliable-run rule, for the one question it names", () => {
    const aligned = book.map((w, i) => m(w, i === 5 || i === 7 ? null : 10 + i));
    expect(quoteSpan(aligned, { from: 4, to: 8 }, { from: 0, to: 11 }, { exemptFromReliableRuns: true })).toEqual({ ok: true, startSec: 14, endSec: 18.5 });
    // still refused when under half the words aligned
    const sparse = book.map((w, i) => m(w, i < 6 ? 10 + i : null));
    expect(quoteSpan(sparse, { from: 4, to: 9 }, { from: 0, to: 11 }, { exemptFromReliableRuns: true }).ok).toBe(false);
    expect(Object.keys(QUESTION_EXEMPTIONS)).toEqual(["packletide-14"]);
  });

  it("questions validator: a quote found more than once in the book is refused", () => {
    expect(locateQuote([...book, "a", "dreamy", "far", "away", "look"], "a dreamy, far-away look")).toBeNull();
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
