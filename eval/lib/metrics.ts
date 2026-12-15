import type { RetrievalChunk } from "../../src/core/chunking";

/**
 * The one relevant chunk for an answer span: the first chunk containing the span's midpoint, else
 * (the midpoint falls in a gap) the chunk whose start is nearest to it.
 */
export function relevantChunk(chunks: readonly RetrievalChunk[], spanStartSec: number, spanEndSec: number): number {
  const mid = (spanStartSec + spanEndSec) / 2;
  const inside = chunks.find((c) => c.startSec <= mid && mid <= c.endSec);
  if (inside) return inside.index;
  let best = chunks[0]!;
  for (const c of chunks) if (Math.abs(c.startSec - mid) < Math.abs(best.startSec - mid)) best = c;
  return best.index;
}

/** 1-based rank of the relevant chunk in a ranking, or null when it is absent. */
export function rankOf(rankedIds: readonly number[], relevant: number): number | null {
  const i = rankedIds.indexOf(relevant);
  return i < 0 ? null : i + 1;
}

export function recallAt(ranks: readonly (number | null)[], k: number): number {
  return ranks.filter((r) => r !== null && r <= k).length / ranks.length;
}

export function mrr(ranks: readonly (number | null)[]): number {
  return ranks.reduce<number>((s, r) => s + (r === null ? 0 : 1 / r), 0) / ranks.length;
}

/** Recall@k of a random ranking of n chunks with one relevant chunk. */
export function chanceRecallAt(n: number, k: number): number {
  return Math.min(k, n) / n;
}

/** Expected reciprocal rank of a random ranking of n chunks: H_n / n. */
export function chanceMrr(n: number): number {
  let h = 0;
  for (let i = 1; i <= n; i++) h += 1 / i;
  return h / n;
}
