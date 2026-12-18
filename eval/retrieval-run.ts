/**
 * pnpm eval retrieval: the chunking comparison. Each variant runs in its own test-environment session
 * (the run guard admits reranks at a byte bound, so one session cannot hold all three), each capped at
 * what is left of M7's test-environment allowance.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chunkTranscript, type RetrievalChunk, type Word } from "../src/core/chunking";
import type { CorpusItem } from "./corpus";
import { startItSession } from "./it-session";
import { chunkFixedTokens, chunkTimeWindows } from "./lib/chunkers";
import type { Question } from "./questions";
import { scoreVariant, thresholdTable, type GlobalChunk } from "./retrieval";

/** The test environment's M7 cap, raised twice by the owner. What is left is worked out from docs/integration-spend.md (eval/spend.ts). */
export const TEST_ENV_CAP_N = 870;
/** The first M7 run in docs/integration-spend.md (Task 3, 14339b03, 23:40) is after this time; the M6 runs are before it. */
export const M7_TEST_ENV_SINCE = "2026-12-15 23:30";
/** Small batches: the run guard admits each call at a byte bound about 4× its real cost. */
const EMBED_BATCH = 2;

export const VARIANTS: Record<string, (w: Word[]) => RetrievalChunk[]> = {
  sentence: (w) => chunkTranscript(w),
  tokens: (w) => chunkFixedTokens(w),
  time: (w) => chunkTimeWindows(w),
};

export function corpusChunks(variant: (w: Word[]) => RetrievalChunk[]): GlobalChunk[] {
  const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];
  let gid = 0;
  return corpus.flatMap((c) => variant(JSON.parse(readFileSync(`eval/data/words/${c.id}.json`, "utf8")) as Word[]).map((chunk) => ({ gid: gid++, item: c.id, chunk })));
}

const OFFLINE = "eval/results/retrieval-offline.json";
const THRESHOLDS = "eval/results/thresholds.json";

/**
 * Runs the named variants (all by default), skipping any already in the results file, and writes the files
 * after each variant so a stopped run keeps what it paid for. `vectorOnly` skips the reranker (rerankDepth 0).
 */
export async function runRetrieval(opts: { variants?: string[]; vectorOnly?: boolean; capN: number }): Promise<void> {
  const questions = JSON.parse(readFileSync("eval/data/questions.json", "utf8")) as Question[];
  let left = opts.capN;
  // Question vectors do not depend on the chunking: embed them once and reuse them across variants.
  const cache = new Map<string, number[]>();
  const saved = existsSync(OFFLINE) ? (JSON.parse(readFileSync(OFFLINE, "utf8")) as { variants: Record<string, unknown> }) : { variants: {} };
  const offline: Record<string, unknown> = saved.variants;
  const thresholds: Record<string, unknown> = existsSync(THRESHOLDS) ? (JSON.parse(readFileSync(THRESHOLDS, "utf8")) as { variants: Record<string, unknown> }).variants : {};
  const write = () => {
    writeFileSync(OFFLINE, JSON.stringify({ questions: "eval/data/questions.json (frozen at d03b862)", variants: offline }, null, 2) + "\n");
    writeFileSync(THRESHOLDS, JSON.stringify({ note: "Fitted on the same 60 questions the retrieval scores are reported on; not an out-of-sample measurement.", variants: thresholds }, null, 2) + "\n");
  };
  for (const [name, variant] of Object.entries(VARIANTS)) {
    const key = opts.vectorOnly ? `${name}-vector-only` : name;
    if ((opts.variants && !opts.variants.includes(name)) || key in offline) continue;
    const chunks = corpusChunks(variant);
    const session = await startItSession(left, { budgetN: 600, label: `retrieval ${name}` });
    try {
      const r = await scoreVariant(chunks, questions, {
        async embed(texts) {
          const todo = [...new Set(texts.filter((t) => !cache.has(t)))];
          for (let i = 0; i < todo.length; i += EMBED_BATCH) {
            const batch = todo.slice(i, i + EMBED_BATCH);
            const { vectors } = await session.call<{ vectors: number[][] }>("/model/embed-vectors", { texts: batch });
            batch.forEach((t, j) => cache.set(t, vectors[j]!));
          }
          return texts.map((t) => cache.get(t)!);
        },
        async rerank(query, texts) {
          return (await session.call<{ scores: number[] }>("/model/rerank", { query, texts })).scores;
        },
      }, opts.vectorOnly ? 0 : 20);
      const spend = await session.spend();
      left -= spend.reportedN;
      offline[key] = opts.vectorOnly ? { vector: r.vector, rerankDepth: 0, spentN: spend.reportedN } : { ...r, rerankDepth: 20, spentN: spend.reportedN };
      thresholds[key] = opts.vectorOnly ? { vector: thresholdTable(r.vector.best) } : { vector: thresholdTable(r.vector.best), rerank: thresholdTable(r.rerank.best) };
      write();
      const f = (x: number) => x.toFixed(3);
      console.log(`${name}: ${chunks.length} chunks; vector R@1 ${f(r.vector.metrics.recall1)} R@3 ${f(r.vector.metrics.recall3)} MRR ${f(r.vector.metrics.mrr)}; rerank R@1 ${f(r.rerank.metrics.recall1)} R@3 ${f(r.rerank.metrics.recall3)} MRR ${f(r.rerank.metrics.mrr)}; ${spend.reportedN.toFixed(2)} N`);
    } finally {
      await session.stop();
    }
  }
  console.log(`test env left: ${left.toFixed(2)} N`);
}
