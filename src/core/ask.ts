/**
 * Questions over a key's own audio (M6): the pure pieces. A question first holds its embedding's
 * cost; after the search it grows the hold to a byte bound for the chunks actually returned, so
 * every hold is a true upper bound on what the question can be charged.
 */
import { nextUtcResetMs, type Clock } from "./clock";
import { sha256Hex } from "./ids";
import type { Refusal } from "./ledger-math";
import { ModelError, type EmbeddingCache, type JobStore, type Ledger, type ModelClient, type VectorMatch, type VectorStore } from "./ports";
import { costMn, toMilliNeurons, tokenBound, type PricingTable } from "./pricing";

export interface AskConfig {
  /** Candidates searched when reranking; without rerank, topK are searched. */
  candidatesWithRerank: number;
  /** Matches asked of the vector store before chunks of other keys and unready jobs are dropped (Vectorize's maximum with metadata). */
  searchTopK: number;
  /** Cached question embeddings older than this are pruned by the sweep. */
  cacheTtlMs: number;
  defaultTopK: number;
  maxTopK: number;
  maxQuestionChars: number;
  /** The answer's longest allowed length. */
  answerMaxTokens: number;
  /** Relevance gate on the reranker's [0, 1] score. Placeholder, unmeasured until M7. */
  minRerankScore: number;
  /** Relevance gate on Vectorize's cosine score. Placeholder, unmeasured until M7. */
  minVectorScore: number;
  /** A question's hold older than this is abandoned: the ledger's 15-minute attempt timeout plus 5 minutes. */
  staleAfterMs: number;
  models: { embed: string; llm: string; rerank: string };
}

export const DEFAULT_ASK_CONFIG: AskConfig = {
  candidatesWithRerank: 20,
  searchTopK: 50,
  cacheTtlMs: 2 * 86_400_000,
  defaultTopK: 5,
  maxTopK: 10,
  maxQuestionChars: 1000,
  answerMaxTokens: 400,
  // Off until M7 measures a threshold: real reranker scores are small (0.000088 for a relevant pair, 2026-12-15).
  minRerankScore: 0,
  minVectorScore: 0.5,
  staleAfterMs: 20 * 60_000,
  models: { embed: "@cf/baai/bge-base-en-v1.5", llm: "@cf/meta/llama-3.1-8b-instruct-fp8-fast", rerank: "@cf/baai/bge-reranker-base" },
};

export type AskMode = "answer" | "retrieve";

export interface AskParams {
  question: string;
  mode: AskMode;
  topK: number;
  rerank: boolean;
  /** Overrides the gate threshold for this request (M7 measures with it). */
  minScore: number | null;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseAskBody(body: unknown, cfg: AskConfig): { ok: true; value: AskParams } | { ok: false; error: string } {
  if (!isObj(body)) return { ok: false, error: "body must be a JSON object" };
  if (typeof body["question"] !== "string") return { ok: false, error: "question must be a string" };
  const question = body["question"].trim();
  const chars = [...question].length;
  if (chars === 0 || chars > cfg.maxQuestionChars) return { ok: false, error: `question must be 1 to ${cfg.maxQuestionChars} characters` };
  const mode = body["mode"] ?? "answer";
  if (mode !== "answer" && mode !== "retrieve") return { ok: false, error: 'mode must be "answer" or "retrieve"' };
  const topK = body["topK"] ?? cfg.defaultTopK;
  if (typeof topK !== "number" || !Number.isInteger(topK) || topK < 1 || topK > cfg.maxTopK) return { ok: false, error: `topK must be an integer from 1 to ${cfg.maxTopK}` };
  const rerank = body["rerank"] ?? true;
  if (typeof rerank !== "boolean") return { ok: false, error: "rerank must be true or false" };
  const minScore = body["minScore"] ?? null;
  if (minScore !== null && (typeof minScore !== "number" || !Number.isFinite(minScore) || minScore < 0 || minScore > 1)) return { ok: false, error: "minScore must be a number from 0 to 1" };
  return { ok: true, value: { question, mode, topK, rerank, minScore } };
}

export function normaliseQuestion(q: string): string {
  return q.trim().replace(/\s+/g, " ").toLowerCase();
}

/** Per key, so one key's cache can never tell it what another key asked. */
export function cacheKeyFor(apiKey: string, model: string, question: string): string {
  return sha256Hex(`${apiKey}|${model}|${normaliseQuestion(question)}`);
}

/** The start time lets the sweep tell an abandoned question from one in flight. */
export function askReservationId(apiKey: string, startedAtMs: number, requestId: string): string {
  return `q:${apiKey}:${startedAtMs}:${requestId}`;
}

export function parseAskReservationId(rid: string): { apiKey: string; startedAtMs: number } | null {
  const parts = rid.split(":");
  if (parts.length < 4 || parts[0] !== "q" || !parts[1]) return null;
  const startedAtMs = Number(parts[2]);
  if (!/^\d+$/.test(parts[2]!) || !Number.isSafeInteger(startedAtMs)) return null;
  return { apiKey: parts[1], startedAtMs };
}

export function embedHoldMn(pricing: PricingTable, cfg: AskConfig, question: string): number {
  return costMn(pricing, cfg.models.embed, { kind: "tokens", inputTokens: tokenBound(question, 2), outputTokens: 0 });
}

export function rerankEstimateMn(pricing: PricingTable, cfg: AskConfig, question: string, texts: string[]): number {
  const inputTokens = texts.reduce((n, t) => n + tokenBound(question + t, 4), 0);
  return costMn(pricing, cfg.models.rerank, { kind: "tokens", inputTokens, outputTokens: 0 });
}

export function answerEstimateMn(pricing: PricingTable, cfg: AskConfig, question: string, texts: string[]): number {
  const p = buildPrompt(question, texts);
  return costMn(pricing, cfg.models.llm, { kind: "tokens", inputTokens: tokenBound(p.system + p.user, 64), outputTokens: cfg.answerMaxTokens });
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/** Rerank (when on) over every candidate, plus (answer mode) the answer over the topK longest candidates. */
export function growHoldMn(pricing: PricingTable, cfg: AskConfig, p: AskParams, candidates: string[]): number {
  const rerank = p.rerank ? rerankEstimateMn(pricing, cfg, p.question, candidates) : 0;
  if (p.mode !== "answer") return rerank;
  const longest = [...candidates].sort((a, b) => byteLength(b) - byteLength(a)).slice(0, p.topK);
  return rerank + answerEstimateMn(pricing, cfg, p.question, longest);
}

export const NOT_FOUND_REPLY = "I cannot find this in your audio.";

const SYSTEM = [
  "You answer questions using only the numbered transcript excerpts you are given.",
  "Cite every claim with the number of the excerpt that supports it, in square brackets, like [1] or [2].",
  "Do not use outside knowledge.",
  `If the excerpts do not contain the answer, reply with exactly: ${NOT_FOUND_REPLY}`,
].join(" ");

export function buildPrompt(question: string, chunks: string[]): { system: string; user: string } {
  const excerpts = chunks.map((c, i) => `[${i + 1}] ${c}`).join("\n\n");
  return { system: SYSTEM, user: `Excerpts:\n\n${excerpts}\n\nQuestion: ${question}` };
}

/** Chunk numbers cited, 1-based: only those in range, in order of first use, without duplicates. */
export function parseCitations(answer: string, sent: number): number[] {
  const out: number[] = [];
  for (const m of answer.matchAll(/\[\s*(\d+(?:\s*,\s*\d+)*)\s*\]/g)) {
    for (const part of m[1]!.split(",")) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n >= 1 && n <= sent && !out.includes(n)) out.push(n);
    }
  }
  return out;
}

const bare = (s: string) => s.trim().toLowerCase().replace(/[.!\s]+$/, "");

export function saysNotFound(answer: string): boolean {
  return bare(answer) === bare(NOT_FOUND_REPLY);
}

// ---------- one question under the ledger ----------

export interface AskDeps {
  ledger: Ledger;
  models: ModelClient;
  vectors: VectorStore;
  jobs: JobStore;
  cache: EmbeddingCache;
  clock: Clock;
  pricing: PricingTable;
  config: AskConfig;
}

export interface Citation {
  jobId: string;
  startSec: number;
  endSec: number;
  text: string;
}

export interface RankedChunk extends Citation {
  chunkIndex: number;
  score: number;
}

export type AskStep = "ledger" | "embed" | "search" | "rerank" | "answer";

export type AskResult =
  | { kind: "answer"; answer: string; citations: Citation[]; spentMn: number; embeddingCached: boolean }
  | { kind: "not_found"; by: "gate" | "model"; spentMn: number; embeddingCached: boolean }
  | { kind: "retrieved"; chunks: RankedChunk[]; spentMn: number; embeddingCached: boolean }
  | { kind: "budget"; reason: Refusal; resetsAtMs: number; spentMn: number }
  | { kind: "failed"; step: AskStep; error: string; spentMn: number };

const BUDGET_REFUSALS: readonly Refusal[] = ["insufficient_pool", "key_quota", "exceeds_daily_budget"];
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
const citationOf = (m: VectorMatch): Citation => ({ jobId: m.metadata.jobId, startSec: m.metadata.startSec, endSec: m.metadata.endSec, text: m.metadata.text });

type Step<T> = { ok: true; value: T } | { ok: false; result: AskResult };

/**
 * Answers one question from the asking key's ready audio. Holds the embedding's cost, searches, grows
 * the hold to the byte bound of what the search returned, then reranks and answers. Every path ends
 * with the reservation released; a model call that may have been billed is charged at its estimate.
 */
export async function runAsk(req: { apiKey: string; requestId: string; params: AskParams }, deps: AskDeps): Promise<AskResult> {
  const { ledger, models, vectors, jobs, cache, clock, pricing, config: cfg } = deps;
  const p = req.params;
  const rid = askReservationId(req.apiKey, clock.nowMs(), req.requestId);
  let spentMn = 0;
  const budget = (reason: Refusal): AskResult => ({ kind: "budget", reason, resetsAtMs: nextUtcResetMs(clock.nowMs()), spentMn });
  const failed = (step: AskStep, error: string): AskResult => ({ kind: "failed", step, error, spentMn });
  const refused = (reason: Refusal): AskResult => (BUDGET_REFUSALS.includes(reason) ? budget(reason) : failed("ledger", `ledger refused: ${reason}`));

  const embedHold = embedHoldMn(pricing, cfg, p.question);
  let reserved: Awaited<ReturnType<Ledger["reserve"]>>;
  try {
    reserved = await ledger.reserve({ id: rid, pool: "query", apiKey: req.apiKey, amountMn: embedHold });
  } catch (e) {
    return failed("ledger", message(e)); // a hold that was written anyway is the sweep's to release
  }
  if (!reserved.ok) return refused(reserved.reason);
  /** A commit that throws leaves its attempt open; the ledger presumes it spent at its estimate when it expires. */
  const commit = async (attemptId: string, actualMn: number) => {
    try {
      await ledger.commitAttempt({ attemptId, actualMn });
    } catch {
      // the spend already happened; the caller still gets what it paid for
    }
  };

  /** One billed model call as a ledger attempt, committed with its cost or, if it may have run, its estimate. */
  const attempt = async <T>(step: "embed" | "rerank" | "answer", model: string, estimateMn: number, call: () => Promise<{ value: T; actualMn: number }>): Promise<Step<T>> => {
    const attemptId = `${rid}:${step}`;
    const begun = await ledger.beginAttempt({ attemptId, reservationId: rid, model, step, attemptNo: 1, estimateMn });
    if (!begun.ok) return { ok: false, result: refused(begun.reason) };
    let out: { value: T; actualMn: number };
    try {
      out = await call();
    } catch (e) {
      const charge = e instanceof ModelError && e.billed === "no" ? 0 : estimateMn;
      await commit(attemptId, charge);
      spentMn += charge;
      // The provider's own daily allocation ran out: the caller should come back after the reset.
      if (e instanceof ModelError && e.kind === "budget_exhausted") return { ok: false, result: budget("insufficient_pool") };
      return { ok: false, result: failed(step, message(e)) };
    }
    await commit(attemptId, out.actualMn);
    spentMn += out.actualMn;
    return { ok: true, value: out.value };
  };

  try {
    // 1. The question's embedding, from the key's cache when it has one.
    const key = cacheKeyFor(req.apiKey, cfg.models.embed, p.question);
    let vector: number[] | null = null;
    try {
      vector = await cache.get(key);
    } catch {
      vector = null; // an unreadable cache is a miss
    }
    const embeddingCached = vector !== null;
    if (!vector) {
      const e = await attempt("embed", cfg.models.embed, embedHold, async () => {
        const r = await models.embed({ jobId: rid, texts: [p.question] });
        const v = r.vectors[0];
        if (r.vectors.length !== 1 || !v) throw new ModelError("transient", "unknown", `expected one vector, got ${r.vectors.length}`);
        return { value: v, actualMn: costMn(pricing, cfg.models.embed, { kind: "tokens", inputTokens: r.inputTokens, outputTokens: 0 }) };
      });
      if (!e.ok) return e.result;
      vector = e.value;
      try {
        await cache.put(key, vector);
      } catch {
        // a cache that cannot be written only costs the next asker an embedding
      }
    }

    // 2. Search the key's vectors; keep only its own chunks of ready jobs.
    let matches: VectorMatch[];
    try {
      // Ask for the store's maximum, then drop what is not the key's ready audio, then cut to the
      // candidates: unready or failed jobs' vectors stay in the index and must not crowd out ready ones.
      const found = await vectors.query({ vector, topK: cfg.searchTopK, apiKey: req.apiKey });
      const own = found.filter((m) => m.metadata.apiKey === req.apiKey);
      const jobIds = [...new Set(own.map((m) => m.metadata.jobId))];
      const ready = new Set((jobIds.length ? await jobs.getMany(jobIds) : []).filter((j) => j.state === "ready" && j.apiKey === req.apiKey).map((j) => j.id));
      matches = own.filter((m) => ready.has(m.metadata.jobId)).slice(0, p.rerank ? Math.max(cfg.candidatesWithRerank, p.topK) : p.topK);
    } catch (e) {
      return failed("search", message(e));
    }
    if (!matches.length) return { kind: "not_found", by: "gate", spentMn, embeddingCached };

    // 3. Grow the hold to the byte bound of what was found, before any further spend.
    const texts = matches.map((m) => m.metadata.text);
    const grow = growHoldMn(pricing, cfg, p, texts);
    if (grow > 0) {
      const x = await ledger.extend({ id: rid, extensionId: `${rid}:grow`, extraMn: grow });
      if (!x.ok) return refused(x.reason);
    }

    // 4. Rerank, or keep the search's order.
    let ranked: { m: VectorMatch; score: number }[];
    if (p.rerank) {
      const est = rerankEstimateMn(pricing, cfg, p.question, texts);
      const r = await attempt("rerank", cfg.models.rerank, est, async () => {
        const out = await models.rerank({ jobId: rid, query: p.question, texts });
        if (out.scores.length !== texts.length) throw new ModelError("transient", "unknown", `expected ${texts.length} scores, got ${out.scores.length}`);
        return { value: out.scores, actualMn: out.inputTokens === null ? est : costMn(pricing, cfg.models.rerank, { kind: "tokens", inputTokens: out.inputTokens, outputTokens: 0 }) };
      });
      if (!r.ok) return r.result;
      ranked = matches.map((m, i) => ({ m, score: r.value[i]! })).sort((a, b) => b.score - a.score);
    } else {
      ranked = matches.map((m) => ({ m, score: m.score }));
    }
    const kept = ranked.slice(0, p.topK);

    // 5. Relevance gate: nothing relevant means no answer is paid for.
    const threshold = p.minScore ?? (p.rerank ? cfg.minRerankScore : cfg.minVectorScore);
    if (!kept.length || kept[0]!.score < threshold) return { kind: "not_found", by: "gate", spentMn, embeddingCached };

    if (p.mode === "retrieve") {
      return { kind: "retrieved", chunks: kept.map(({ m, score }) => ({ ...citationOf(m), chunkIndex: m.metadata.chunkIndex, score })), spentMn, embeddingCached };
    }

    // 6. Answer from the kept chunks, numbered; keep only citations of chunks actually sent.
    const chunkTexts = kept.map((k) => k.m.metadata.text);
    const prompt = buildPrompt(p.question, chunkTexts);
    const a = await attempt("answer", cfg.models.llm, answerEstimateMn(pricing, cfg, p.question, chunkTexts), async () => {
      const r = await models.complete({ jobId: rid, system: prompt.system, user: prompt.user, maxTokens: cfg.answerMaxTokens });
      return { value: r.text, actualMn: toMilliNeurons(r.neurons) };
    });
    if (!a.ok) return a.result;
    const cited = parseCitations(a.value, kept.length);
    if (saysNotFound(a.value) || !cited.length) return { kind: "not_found", by: "model", spentMn, embeddingCached };
    return { kind: "answer", answer: a.value.trim(), citations: cited.map((n) => citationOf(kept[n - 1]!.m)), spentMn, embeddingCached };
  } catch (e) {
    // Only ledger calls can throw this far (model, cache and search errors are handled where they happen).
    return failed("ledger", message(e));
  } finally {
    try {
      await ledger.release({ id: rid });
    } catch {
      // the sweep releases a question's hold once it is stale
    }
  }
}
