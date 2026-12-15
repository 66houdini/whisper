/**
 * ModelClient over Workers AI. Translates shapes and errors only; billing policy lives in core.
 *
 * Shapes follow what the M0 spike recorded: turbo returns segments[].words[] and usage.neurons; the
 * Llama model returns an OpenAI-style completion with usage, and sometimes `response` as an
 * already-parsed object; bge returns data[] vectors. A response the adapter cannot read was still
 * billed, so it becomes a transient error with billing unknown, and the ledger presumes it spent.
 */
import type { AudioChunk, Word } from "../core/chunking";
import type { IngestConfig } from "../core/ingest";
import { FatalError, ModelError, type ModelClient } from "../core/ports";
import { costMn, type PricingTable } from "../core/pricing";
import type { AiLike, R2Like } from "./bindings";

const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s).length;

function toBase64(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * Maps a Workers AI failure to what core needs to know: may it have been billed, and is retrying useful.
 * 5006 (input validation) was observed in M0, and 3030 ("Failed to decode audio file") in the M3
 * integration run: retrying cannot fix either. Whether a 3030 is billed is unknown (the error carries no
 * usage), so it stays "unknown" and the ledger presumes it spent. The daily-allocation error (4006)
 * cannot be triggered for free, so its mapping is UNVERIFIED; anything unrecognised is treated as
 * possibly billed and retryable.
 */
export function mapAiError(e: unknown): ModelError {
  if (e instanceof ModelError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  // Codes are matched only where Workers AI puts them: at the start, or after "AiError:".
  if (/(?:^|AiError:\s*)5006\b/.test(msg)) return new ModelError("invalid_input", "no", msg);
  if (/(?:^|AiError:\s*)3030\b/.test(msg) || /failed to decode audio/i.test(msg)) return new ModelError("invalid_input", "unknown", msg);
  if (/(?:^|AiError:\s*)4006\b/.test(msg) || /daily free allocation/i.test(msg)) return new ModelError("budget_exhausted", "no", msg);
  return new ModelError("transient", "unknown", msg);
}

const unreadable = (what: string) => new ModelError("transient", "unknown", `unexpected ${what} response shape`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

function readWords(raw: unknown): Word[] {
  if (!isObj(raw)) throw unreadable("transcription");
  const lists: unknown[] = Array.isArray(raw["segments"])
    ? (raw["segments"] as unknown[]).map((s) => (isObj(s) ? s["words"] : undefined))
    : raw["segments"] === undefined && Array.isArray(raw["words"])
      ? [raw["words"]]
      : [undefined];
  const out: Word[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) throw unreadable("transcription");
    for (const w of list) {
      if (!isObj(w) || typeof w["word"] !== "string" || num(w["start"]) === undefined || num(w["end"]) === undefined) throw unreadable("transcription");
      out.push({ word: w["word"].trim(), start: w["start"] as number, end: w["end"] as number });
    }
  }
  return out;
}

export class WorkersAiModelClient implements ModelClient {
  constructor(
    private readonly ai: AiLike,
    private readonly audio: R2Like,
    private readonly models: IngestConfig["models"],
    private readonly pricing: PricingTable,
    private readonly rerankModel = "@cf/baai/bge-reranker-base",
  ) {}

  private async call(model: string, input: unknown): Promise<unknown> {
    try {
      return await this.ai.run(model, input);
    } catch (e) {
      throw mapAiError(e);
    }
  }

  async transcribe(req: { jobId: string; audioKey: string; audioSha256: string; chunk: AudioChunk; measuredSec: number }): Promise<{ words: Word[]; neurons: number }> {
    const obj = await this.audio.get(req.audioKey);
    if (!obj) throw new FatalError(`audio chunk missing at ${req.audioKey}`);
    // The audio must still be what the job was admitted and budgeted for (M5): refuse before spending.
    const stored = obj.customMetadata?.["sha256"] ?? "";
    if (!req.audioSha256 || stored !== req.audioSha256) throw new FatalError(`audio at ${req.audioKey} does not match the checksum pinned to the job`);
    const raw = await this.call(this.models.transcribe, { audio: toBase64(await obj.arrayBuffer()) });
    const words = readWords(raw);
    const reported = isObj(raw) && isObj(raw["usage"]) ? num(raw["usage"]["neurons"]) : undefined;
    const neurons = reported ?? costMn(this.pricing, this.models.transcribe, { kind: "audio", seconds: req.measuredSec }) / 1000;
    return { words, neurons };
  }

  async complete(req: { jobId: string; system: string; user: string; maxTokens: number }) {
    const raw = await this.call(this.models.llm, {
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.user },
      ],
      max_tokens: req.maxTokens,
    });
    if (!isObj(raw)) throw unreadable("completion");
    const choices = raw["choices"];
    const fromChoices = Array.isArray(choices) && isObj(choices[0]) && isObj(choices[0]["message"]) ? choices[0]["message"]["content"] : undefined;
    const response = raw["response"];
    const text = typeof fromChoices === "string" ? fromChoices : typeof response === "string" ? response : isObj(response) ? JSON.stringify(response) : undefined;
    if (text === undefined) throw unreadable("completion");
    const usage = isObj(raw["usage"]) ? raw["usage"] : {};
    // Without usage, fall back to the same conservative bounds core estimated with.
    const inputTokens = num(usage["prompt_tokens"]) ?? bytes(req.system) + bytes(req.user) + 64;
    const outputTokens = num(usage["completion_tokens"]) ?? req.maxTokens;
    const neurons = num(usage["neurons"]) ?? costMn(this.pricing, this.models.llm, { kind: "tokens", inputTokens, outputTokens }) / 1000;
    return { text, inputTokens, outputTokens, neurons };
  }

  async embed(req: { jobId: string; texts: string[] }) {
    const raw = await this.call(this.models.embed, { text: req.texts });
    if (!isObj(raw) || !Array.isArray(raw["data"]) || raw["data"].length !== req.texts.length) throw unreadable("embedding");
    const vectors = (raw["data"] as unknown[]).map((v) => {
      if (!Array.isArray(v) || !v.every((x) => typeof x === "number")) throw unreadable("embedding");
      return v as number[];
    });
    const usage = isObj(raw["usage"]) ? raw["usage"] : {};
    const inputTokens = num(usage["prompt_tokens"]) ?? req.texts.reduce((n, t) => n + bytes(t) + 2, 0);
    return { vectors, inputTokens };
  }

  /**
   * bge-reranker-base (docs read 2026-12-15): response [{ id, score }], id indexing contexts; raw
   * scores, mapped to [0, 1] by sigmoid as the model page suggests. The output schema has no usage.
   */
  async rerank(req: { query: string; texts: string[] }): Promise<{ scores: number[]; inputTokens: number | null }> {
    const raw = await this.call(this.rerankModel, { query: req.query, contexts: req.texts.map((text) => ({ text })), top_k: req.texts.length });
    if (!isObj(raw) || !Array.isArray(raw["response"])) throw unreadable("rerank");
    const scores: (number | undefined)[] = new Array(req.texts.length).fill(undefined);
    for (const r of raw["response"] as unknown[]) {
      const id = isObj(r) ? num(r["id"]) : undefined;
      const score = isObj(r) ? num(r["score"]) : undefined;
      if (id === undefined || score === undefined || !Number.isInteger(id) || id < 0 || id >= req.texts.length) throw unreadable("rerank");
      // Measured 2026-12-15: the service returns scores already in [0, 1], not the raw logits the docs describe.
      if (score < 0 || score > 1) throw unreadable("rerank");
      scores[id] = score;
    }
    if (scores.some((s) => s === undefined)) throw unreadable("rerank");
    // Measured 2026-12-15: cost is reported in meta (cost_metric_name_1 "input_tokens"), not in usage.
    const meta = isObj(raw["meta"]) ? raw["meta"] : {};
    const metaTokens = meta["cost_metric_name_1"] === "input_tokens" ? num(meta["cost_metric_value_1"]) : undefined;
    const usage = isObj(raw["usage"]) ? raw["usage"] : {};
    return { scores: scores as number[], inputTokens: metaTokens ?? num(usage["prompt_tokens"]) ?? null };
  }
}
