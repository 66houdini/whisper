/**
 * pnpm eval retrieval: the chunking comparison. Each variant runs in its own test-environment session
 * (the run guard admits reranks at a byte bound, so one session cannot hold all three), each capped at
 * what is left of M7's test-environment allowance.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { chunkTranscript, type RetrievalChunk, type Word } from "../src/core/chunking";
import type { CorpusItem } from "./corpus";
import { startItSession } from "./it-session";
import { chunkFixedTokens, chunkTimeWindows } from "./lib/chunkers";
import type { Question } from "./questions";
import { scoreVariant, thresholdTable, type GlobalChunk } from "./retrieval";

/** 850 N approved for the test environment, less 4.46 N (Task 3) and 526.62 N (whisper vs turbo). */
const TEST_ENV_LEFT_N = 850 - 4.46 - 526.62;
const EMBED_BATCH = 50;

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

export async function runRetrieval(): Promise<void> {
  const questions = JSON.parse(readFileSync("eval/data/questions.json", "utf8")) as Question[];
  let left = TEST_ENV_LEFT_N;
  const offline: Record<string, unknown> = {};
  const thresholds: Record<string, unknown> = {};
  for (const [name, variant] of Object.entries(VARIANTS)) {
    const chunks = corpusChunks(variant);
    const session = await startItSession(left, { budgetN: 600, label: `retrieval ${name}` });
    try {
      const r = await scoreVariant(chunks, questions, {
        async embed(texts) {
          const out: number[][] = [];
          for (let i = 0; i < texts.length; i += EMBED_BATCH) out.push(...(await session.call<{ vectors: number[][] }>("/model/embed-vectors", { texts: texts.slice(i, i + EMBED_BATCH) })).vectors);
          return out;
        },
        async rerank(query, texts) {
          return (await session.call<{ scores: number[] }>("/model/rerank", { query, texts })).scores;
        },
      });
      const spend = await session.spend();
      left -= spend.reportedN;
      offline[name] = { ...r, spentN: spend.reportedN };
      thresholds[name] = { vector: thresholdTable(r.vector.best), rerank: thresholdTable(r.rerank.best) };
      const f = (x: number) => x.toFixed(3);
      console.log(`${name}: ${chunks.length} chunks; vector R@1 ${f(r.vector.metrics.recall1)} R@3 ${f(r.vector.metrics.recall3)} MRR ${f(r.vector.metrics.mrr)}; rerank R@1 ${f(r.rerank.metrics.recall1)} R@3 ${f(r.rerank.metrics.recall3)} MRR ${f(r.rerank.metrics.mrr)}; ${spend.reportedN.toFixed(2)} N`);
    } finally {
      await session.stop();
    }
  }
  writeFileSync("eval/results/retrieval-offline.json", JSON.stringify({ questions: "eval/data/questions.json (frozen at d03b862)", rerankDepth: 20, variants: offline }, null, 2) + "\n");
  writeFileSync("eval/results/thresholds.json", JSON.stringify({ note: "Fitted on the same 60 questions the retrieval scores are reported on; not an out-of-sample measurement.", variants: thresholds }, null, 2) + "\n");
  console.log(`test env left: ${left.toFixed(2)} N`);
}
