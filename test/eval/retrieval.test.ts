import { describe, expect, it } from "vitest";
import type { Question } from "../../eval/questions";
import { scoreVariant, type GlobalChunk } from "../../eval/retrieval";

const chunk = (gid: number, item: string, text: string, startSec: number, endSec: number): GlobalChunk => ({ gid, item, chunk: { index: gid, text, startSec, endSec, tokenCount: 1 } });
const q = (id: string, kind: Question["kind"], item: string | null, question: string, span: [number, number] | null): Question => ({ id, item, kind, question, answer: null, quote: null, spanStartSec: span?.[0] ?? null, spanEndSec: span?.[1] ?? null });

describe("retrieval scoring", () => {
  it("retrieval scoring: a fixture of 3 chunks and 2 questions gives the hand-computed ranks", async () => {
    const chunks = [chunk(0, "a", "alpha", 0, 10), chunk(1, "a", "beta", 10, 20), chunk(2, "b", "gamma", 0, 10)];
    const questions = [q("q1", "answerable", "a", "Q1", [12, 14]), q("q2", "answerable", "b", "Q2", [2, 3]), q("q3", "offtopic", null, "Q3", null)];
    const vectors: Record<string, number[]> = { alpha: [1, 0, 0], beta: [0, 1, 0], gamma: [0, 0, 1], Q1: [0.9, 0.5, 0], Q2: [0, 0.2, 1], Q3: [0.1, 0.1, 0.1] };
    const rerankScores: Record<string, Record<string, number>> = { Q1: { alpha: 0.2, beta: 0.8, gamma: 0.1 }, Q2: { alpha: 0.1, beta: 0.1, gamma: 0.9 }, Q3: { alpha: 0.01, beta: 0.02, gamma: 0.03 } };
    const r = await scoreVariant(chunks, questions, {
      embed: async (texts) => texts.map((t) => vectors[t]!),
      rerank: async (query, texts) => texts.map((t) => rerankScores[query]![t]!),
    });
    // q1: alpha (cos .87) beats beta (cos .49): relevant beta at rank 2; q2: gamma first.
    expect(r.vector.ranks).toEqual([2, 1]);
    expect(r.rerank.ranks).toEqual([1, 1]);
    expect(r.vector.metrics.recall1).toBe(0.5);
    expect(r.vector.metrics.mrr).toBe(0.75);
    expect(r.rerank.metrics.mrr).toBe(1);
    expect(r.vector.metrics.chunks).toBe(3);
    expect(r.vector.metrics.meanChunkSec).toBe(10);
    expect(r.vector.metrics.chanceRecall1).toBeCloseTo(1 / 3, 12);
    expect(r.rerank.best.find((b) => b.id === "q3")).toEqual({ id: "q3", kind: "offtopic", score: 0.03 });
    expect(r.vector.best.find((b) => b.id === "q3")!.score).toBeCloseTo(1 / Math.sqrt(3), 12);
  });
});

describe("threshold table", () => {
  it("counts answerable questions lost and unanswerable ones caught at each threshold, and recommends the best net, lowest on ties", async () => {
    const { thresholdTable } = await import("../../eval/retrieval");
    const best = [
      { id: "a1", kind: "answerable" as const, score: 0.9 },
      { id: "a2", kind: "answerable" as const, score: 0.8 },
      { id: "o1", kind: "offtopic" as const, score: 0.3 },
      { id: "n1", kind: "nearmiss" as const, score: 0.85 },
    ];
    const t = thresholdTable(best);
    expect(t.rows.find((r) => r.threshold === 0.8)).toEqual({ threshold: 0.8, answerableLost: 0, offtopicCaught: 1, nearmissCaught: 0 });
    expect(t.rows.find((r) => r.threshold === 0.9)).toEqual({ threshold: 0.9, answerableLost: 1, offtopicCaught: 1, nearmissCaught: 1 });
    expect(t.recommended).toBe(0.8);
    expect(t.byKind.answerable.min).toBe(0.8);
    expect(t.byKind.answerable.median).toBeCloseTo(0.85, 12);
    expect(t.byKind.answerable.max).toBe(0.9);
  });
});
