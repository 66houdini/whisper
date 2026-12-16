/**
 * M7 offline retrieval: each chunking variant over the whole corpus, ranked by cosine similarity of bge
 * embeddings (vector mode) and by the bge reranker over the top `rerankDepth` (rerank mode), as
 * production's /v1/ask does. The scoring is separate from the session I/O so it can be tested.
 */
import type { RetrievalChunk } from "../src/core/chunking";
import { chanceMrr, chanceRecallAt, mrr, rankOf, recallAt, relevantChunk } from "./lib/metrics";
import type { Question } from "./questions";

export interface GlobalChunk {
  gid: number;
  item: string;
  chunk: RetrievalChunk;
}

export interface Metrics {
  chunks: number;
  meanChunkSec: number;
  recall1: number;
  recall3: number;
  recall5: number;
  mrr: number;
  chanceRecall1: number;
  chanceRecall3: number;
  chanceRecall5: number;
  chanceMrr: number;
}

export interface ModeResult {
  /** 1-based rank of each answerable question's relevant chunk, in question order; null when absent. */
  ranks: (number | null)[];
  metrics: Metrics;
  /** Each question's top-1 score: what a relevance gate would compare. */
  best: { id: string; kind: Question["kind"]; score: number }[];
}

export interface RetrievalOps {
  embed(texts: string[]): Promise<number[][]>;
  rerank(query: string, texts: string[]): Promise<number[]>;
}

const cosine = (a: readonly number[], b: readonly number[]) => {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / Math.sqrt(na * nb);
};

function metricsOf(ranks: (number | null)[], chunks: readonly GlobalChunk[]): Metrics {
  const n = chunks.length;
  return {
    chunks: n,
    meanChunkSec: chunks.reduce((s, c) => s + c.chunk.endSec - c.chunk.startSec, 0) / n,
    recall1: recallAt(ranks, 1),
    recall3: recallAt(ranks, 3),
    recall5: recallAt(ranks, 5),
    mrr: mrr(ranks),
    chanceRecall1: chanceRecallAt(n, 1),
    chanceRecall3: chanceRecallAt(n, 3),
    chanceRecall5: chanceRecallAt(n, 5),
    chanceMrr: chanceMrr(n),
  };
}

export async function scoreVariant(chunks: readonly GlobalChunk[], questions: readonly Question[], ops: RetrievalOps, rerankDepth = 20): Promise<{ vector: ModeResult; rerank: ModeResult }> {
  const chunkVectors = await ops.embed(chunks.map((c) => c.chunk.text));
  const questionVectors = await ops.embed(questions.map((q) => q.question));
  const vector: ModeResult = { ranks: [], metrics: undefined as never, best: [] };
  const reranked: ModeResult = { ranks: [], metrics: undefined as never, best: [] };
  for (const [qi, q] of questions.entries()) {
    const byCosine = chunks.map((c, i) => ({ gid: c.gid, score: cosine(questionVectors[qi]!, chunkVectors[i]!) })).sort((a, b) => b.score - a.score || a.gid - b.gid);
    const top = byCosine.slice(0, rerankDepth);
    const scores = await ops.rerank(q.question, top.map((t) => chunks.find((c) => c.gid === t.gid)!.chunk.text));
    const byRerank = top.map((t, i) => ({ gid: t.gid, score: scores[i]! })).sort((a, b) => b.score - a.score || a.gid - b.gid);
    vector.best.push({ id: q.id, kind: q.kind, score: byCosine[0]!.score });
    reranked.best.push({ id: q.id, kind: q.kind, score: byRerank[0]!.score });
    if (q.kind !== "answerable") continue;
    const own = chunks.filter((c) => c.item === q.item).map((c) => ({ ...c.chunk, index: c.gid }));
    const relevant = relevantChunk(own, q.spanStartSec!, q.spanEndSec!);
    vector.ranks.push(rankOf(byCosine.map((r) => r.gid), relevant));
    reranked.ranks.push(rankOf(byRerank.map((r) => r.gid), relevant));
  }
  vector.metrics = metricsOf(vector.ranks, chunks);
  reranked.metrics = metricsOf(reranked.ranks, chunks);
  return { vector, rerank: reranked };
}
