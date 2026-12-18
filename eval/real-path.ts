/**
 * pnpm eval real-path: the production check. The 60 frozen questions go through production /v1/ask in
 * retrieve mode (top 10, with and without the reranker), scored like the offline "sentence" variant; then
 * 15 answerable questions are asked for answers, for the faithfulness labels. Refuses to run unless
 * production holds exactly the four corpus jobs, all ready, and stops before M7's production cap.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { chunkTranscript } from "../src/core/chunking";
import { apiTarget } from "./api";
import type { CorpusItem } from "./corpus";
import { chanceMrr, chanceRecallAt, mrr, rankOf, recallAt, relevantChunk } from "./lib/metrics";
import type { Question } from "./questions";
import { corpusChunks } from "./retrieval-run";
import type { GlobalChunk } from "./retrieval";

/** Production spend so far in M7: three ingests (1,425.08 N), the first check run (258.77 N) and the 15 answers (127.42 N). */
export const PRODUCTION_SPENT_N = 1425.08 + 258.77 + 127.42;
/** Upper bounds per call for the cap check: measured ~1.5 N per 20-chunk rerank, ~3–5 N per answer. */
const BOUND_N = { retrieveRerank: 4, retrieve: 0.5, answer: 12 };

export function checkProductionJobs(rows: readonly { id: string; state: string }[], corpusJobIds: readonly string[]): { ok: true } | { ok: false; reason: string } {
  const ids = new Set(rows.map((r) => r.id));
  const extra = rows.filter((r) => !corpusJobIds.includes(r.id)).map((r) => r.id);
  const missing = corpusJobIds.filter((id) => !ids.has(id));
  const notReady = rows.filter((r) => r.state !== "ready").map((r) => `${r.id} (${r.state})`);
  if (extra.length || missing.length || notReady.length) return { ok: false, reason: `production jobs differ from the corpus: extra [${extra.join(", ")}], missing [${missing.join(", ")}], not ready [${notReady.join(", ")}]` };
  return { ok: true };
}

/** The offline sentence chunk a production result is, by job and times (stored times may be rounded). */
export function matchReturned(r: { jobId: string; startSec: number; endSec: number }, chunks: readonly GlobalChunk[], jobOf: Record<string, string>): number | null {
  const hit = chunks.find((c) => jobOf[c.item] === r.jobId && Math.abs(c.chunk.startSec - r.startSec) < 0.01 && Math.abs(c.chunk.endSec - r.endSec) < 0.01);
  return hit ? hit.gid : null;
}

export function faithfulnessPicks<Q extends Pick<Question, "id" | "item" | "kind">>(qs: readonly Q[], largestItem: string): Q[] {
  const answerable = qs.filter((q) => q.kind === "answerable").sort((a, b) => a.id.localeCompare(b.id));
  const items = [...new Set(answerable.map((q) => q.item!))].sort();
  return items.flatMap((item) => answerable.filter((q) => q.item === item).slice(0, item === largestItem ? 6 : 3));
}

interface Returned {
  jobId: string;
  startSec: number;
  endSec: number;
  text: string;
  score?: number;
}

/** Retrieval check then answers; `answersOnly` skips the retrieval check. Answers already saved are not asked again. */
export async function runRealPath(opts: { answersOnly: boolean; leftN: number }): Promise<void> {
  const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];
  const questions = JSON.parse(readFileSync("eval/data/questions.json", "utf8")) as Question[];
  const out = execFileSync("pnpm", ["exec", "wrangler", "d1", "execute", "whisper-rag", "--remote", "--json", "--command", '"SELECT id, state FROM jobs"'], { encoding: "utf8", shell: true });
  const rows = (JSON.parse(out.slice(out.indexOf("["))) as { results: { id: string; state: string }[] }[])[0]!.results;
  const check = checkProductionJobs(rows, corpus.map((c) => c.jobId!));
  if (!check.ok) throw new Error(check.reason);

  const api = apiTarget();
  let spent = 0;
  const ask = async (body: Record<string, unknown>, bound: number) => {
    if (spent + bound > opts.leftN) throw new Error(`stopping: ${spent.toFixed(2)} N spent plus up to ${bound} N would pass the ${opts.leftN.toFixed(2)} N left in production`);
    const res = await fetch(`${api.url}/v1/ask`, { method: "POST", headers: { authorization: `Bearer ${api.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const b = (await res.json()) as { spentN?: number; chunks?: Returned[]; answered?: boolean; answer?: string; citations?: Returned[]; reason?: string; error?: string };
    if (!res.ok) throw new Error(`POST /v1/ask: HTTP ${res.status} ${JSON.stringify(b)}`);
    spent += b.spentN ?? 0;
    return b;
  };

  const chunks = corpusChunks((w) => chunkTranscript(w));
  const jobOf = Object.fromEntries(corpus.map((c) => [c.id, c.jobId!]));
  const deployed: Record<string, unknown> = {};
  for (const [mode, extra] of opts.answersOnly ? [] : ([["rerank", {}], ["vector", { rerank: false }]] as const)) {
    const ranks: (number | null)[] = [];
    const perQuestion = [];
    for (const q of questions) {
      const b = await ask({ question: q.question, mode: "retrieve", topK: 10, ...extra }, mode === "rerank" ? BOUND_N.retrieveRerank : BOUND_N.retrieve);
      const returned = b.chunks ?? [];
      const gids = returned.map((r) => matchReturned(r, chunks, jobOf));
      let rank: number | null = null;
      if (q.kind === "answerable") {
        const own = chunks.filter((c) => c.item === q.item).map((c) => ({ ...c.chunk, index: c.gid }));
        rank = rankOf(gids.map((g) => g ?? -1), relevantChunk(own, q.spanStartSec!, q.spanEndSec!));
        ranks.push(rank);
      }
      perQuestion.push({ id: q.id, kind: q.kind, returned: returned.length, unmatched: gids.filter((g) => g === null).length, topScore: returned[0]?.score ?? null, gated: b.chunks === undefined, rank, spentN: b.spentN ?? 0 });
    }
    const n = chunks.length;
    deployed[mode] = { metrics: { chunks: n, recall1: recallAt(ranks, 1), recall3: recallAt(ranks, 3), recall5: recallAt(ranks, 5), mrr: mrr(ranks), chanceRecall1: chanceRecallAt(n, 1), chanceRecall3: chanceRecallAt(n, 3), chanceRecall5: chanceRecallAt(n, 5), chanceMrr: chanceMrr(n) }, ranks, perQuestion };
    console.log(`production ${mode}: R@1 ${recallAt(ranks, 1).toFixed(3)} R@3 ${recallAt(ranks, 3).toFixed(3)} MRR ${mrr(ranks).toFixed(3)}; spent so far ${spent.toFixed(2)} N`);
  }
  if (!opts.answersOnly) writeFileSync("eval/results/retrieval-deployed.json", JSON.stringify({ questions: "eval/data/questions.json (frozen at d03b862)", topK: 10, productionJobs: rows, variants: { sentence: deployed }, spentN: spent }, null, 2) + "\n");

  const largest = corpus.map((c) => ({ id: c.id, words: readFileSync(`eval/texts/${c.id}.txt`, "utf8").split(/\s+/).length })).sort((a, b) => b.words - a.words)[0]!.id;
  const FAITH = "eval/results/faithfulness.json";
  const answers: ({ id: string } & Record<string, unknown>)[] = existsSync(FAITH) ? (JSON.parse(readFileSync(FAITH, "utf8")) as { answers: ({ id: string } & Record<string, unknown>)[] }).answers : [];
  const save = () => writeFileSync(FAITH, JSON.stringify({ labelsBy: "pending: Claude labels each citation, the owner reviews", answers }, null, 2) + "\n");
  for (const q of faithfulnessPicks(questions, largest)) {
    if (answers.some((a) => a.id === q.id)) continue;
    const b = await ask({ question: q.question }, BOUND_N.answer);
    answers.push({ id: q.id, question: q.question, referenceAnswer: q.answer, answered: b.answered ?? false, answer: b.answer ?? null, reason: b.reason ?? null, spentN: b.spentN ?? 0, citations: (b.citations ?? []).map((c) => ({ ...c, label: null as null | "supported" | "partial" | "unsupported", note: null as null | string })) });
    save();
    console.log(`${q.id}: ${b.answered ? "answered" : "not answered"}, ${(b.citations ?? []).length} citation(s), ${(b.spentN ?? 0).toFixed(2)} N`);
  }
  console.log(`production spend for the check: ${spent.toFixed(2)} N`);
}
