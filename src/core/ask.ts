/**
 * Questions over a key's own audio (M6): the pure pieces. A question first holds its embedding's
 * cost; after the search it grows the hold to a byte bound for the chunks actually returned, so
 * every hold is a true upper bound on what the question can be charged.
 */
import { sha256Hex } from "./ids";
import { costMn, tokenBound, type PricingTable } from "./pricing";

export interface AskConfig {
  /** Candidates searched when reranking; without rerank, topK are searched. */
  candidatesWithRerank: number;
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
  defaultTopK: 5,
  maxTopK: 10,
  maxQuestionChars: 1000,
  answerMaxTokens: 400,
  minRerankScore: 0.2,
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
