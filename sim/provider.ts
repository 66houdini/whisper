/**
 * A mock Workers AI. Its meter is the ground truth for spend: it counts everything billed,
 * including calls whose response was lost, and like the real Free plan it refuses any call that
 * would pass the day's allocation.
 */
import type { AudioChunk, Word } from "../src/core/chunking";
import { NOT_FOUND_REPLY, parseAskReservationId } from "../src/core/ask";
import { utcDay } from "../src/core/clock";
import type { IngestConfig } from "../src/core/ingest";
import { ModelError, type ModelClient } from "../src/core/ports";
import { costMn, type PricingTable } from "../src/core/pricing";
import type { Rng } from "../src/core/prng";
import type { Faults } from "./faults";
import type { SimLoop } from "./loop";

/** Words every 0.5 s, named by absolute half-second, so a word heard in two overlapping chunks matches. */
export function syntheticWords(chunk: AudioChunk): Word[] {
  const out: Word[] = [];
  for (let t = 0; t + 0.4 <= chunk.durationSec; t += 0.5) {
    const abs = Math.round((chunk.startSec + t) * 2);
    out.push({ word: abs % 23 === 22 ? `w${abs}.` : `w${abs}`, start: t, end: t + 0.4 });
  }
  return out;
}

/** The mock embedding of a text: a pure function of the text, so the simulator can check each vector matches its chunk. */
export function syntheticEmbedding(text: string): number[] {
  return [text.length, text.charCodeAt(0) || 0, text.charCodeAt(text.length - 1) || 0, 1];
}

export class MockProvider implements ModelClient {
  readonly meterMn = new Map<string, number>();
  readonly billedByJob = new Map<string, number>();
  private readonly billedByDayJob = new Map<string, Map<string, number>>();
  readonly callsByJob = new Map<string, number>();
  refusals = 0;
  /** Called before every model call; the simulator checks admission here. */
  onCall?: (jobId: string) => Promise<void>;

  constructor(
    private readonly loop: SimLoop,
    private readonly rng: Rng,
    private readonly faults: Faults,
    private readonly opts: { capMn: number; pricing: PricingTable; models: IngestConfig["models"]; rerankModel?: string },
  ) {}

  /** Runs a call: latency, transient failure, the allocation check, billing, then maybe a lost response. */
  private async bill<T>(jobId: string, latencyMs: number, costOfCall: number, result: () => T): Promise<T> {
    this.callsByJob.set(jobId, (this.callsByJob.get(jobId) ?? 0) + 1);
    await this.onCall?.(jobId);
    await this.loop.sleep(latencyMs);
    if (this.faults.roll("modelTransient")) throw new ModelError("transient", "no", "upstream 503");
    const day = utcDay(this.loop.nowMs());
    const used = this.meterMn.get(day) ?? 0;
    if (used + costOfCall > this.opts.capMn) {
      this.refusals++;
      throw new ModelError("budget_exhausted", "no", "daily free allocation exceeded");
    }
    this.meterMn.set(day, used + costOfCall);
    this.billedByJob.set(jobId, (this.billedByJob.get(jobId) ?? 0) + costOfCall);
    const dj = this.billedByDayJob.get(day) ?? new Map<string, number>();
    dj.set(jobId, (dj.get(jobId) ?? 0) + costOfCall);
    this.billedByDayJob.set(day, dj);
    if (this.faults.roll("modelLostResponse")) throw new ModelError("transient", "unknown", "connection reset after request was sent");
    return result();
  }

  /** Milli-Neurons billed per UTC day to the job ids that match. */
  billedPerDay(match: (jobId: string) => boolean): Map<string, number> {
    const out = new Map<string, number>();
    for (const [day, byJob] of this.billedByDayJob) {
      let mn = 0;
      for (const [job, v] of byJob) if (match(job)) mn += v;
      out.set(day, mn);
    }
    return out;
  }

  /** The most milli-Neurons one tenant was billed in any one UTC day. */
  maxKeyBilledInDay(keyOf: (jobId: string) => string): number {
    let best = 0;
    for (const byJob of this.billedByDayJob.values()) {
      const byKey = new Map<string, number>();
      for (const [job, mn] of byJob) byKey.set(keyOf(job), (byKey.get(keyOf(job)) ?? 0) + mn);
      best = Math.max(best, ...byKey.values());
    }
    return best;
  }

  /** Bills the audio's real length: measuredSec, the length the server measured when the chunk was uploaded. */
  async transcribe(req: { jobId: string; audioKey: string; audioSha256: string; chunk: AudioChunk; measuredSec: number }): Promise<{ words: Word[]; neurons: number }> {
    const cost = costMn(this.opts.pricing, this.opts.models.transcribe, { kind: "audio", seconds: req.measuredSec });
    return this.bill(req.jobId, this.rng.int(3_000, 15_000), cost, () => ({ words: syntheticWords(req.chunk), neurons: cost / 1000 }));
  }

  async complete(req: { jobId: string; system: string; user: string; maxTokens: number }) {
    // Actual tokens stay inside the bounds the ingest step estimated with (chars / 3, maxTokens).
    const inputTokens = Math.ceil((req.system.length + req.user.length) / 4);
    const outputTokens = this.rng.int(Math.min(20, req.maxTokens), Math.min(req.maxTokens, 120));
    const cost = costMn(this.opts.pricing, this.opts.models.llm, { kind: "tokens", inputTokens, outputTokens });
    const garbage = this.rng.chance(0.05);
    if (parseAskReservationId(req.jobId)) {
      // An answer to a question: cites the excerpts it was given, sometimes out of range, sometimes none.
      const sent = (req.user.match(/^\[\d+\] /gm) ?? []).length;
      const u = this.rng.next();
      const cite = this.rng.int(1, Math.max(1, sent));
      const text =
        u < 0.1 ? NOT_FOUND_REPLY : u < 0.15 ? "The excerpts say several things." : u < 0.2 ? `See [${sent + 3}] and [${cite}].` : `It is said in [1]${sent > 1 ? ` and [${cite}]` : ""}.`;
      return this.bill(req.jobId, this.rng.int(200, 2_000), cost, () => ({ text, inputTokens, outputTokens, neurons: cost / 1000 }));
    }
    return this.bill(req.jobId, this.rng.int(200, 2_000), cost, () => ({
      text: garbage ? "Sorry, I can't help with that." : JSON.stringify({ title: `Recording ${req.jobId.slice(2, 10)}`, summary: req.user.slice(0, 200) }),
      inputTokens,
      outputTokens,
      neurons: cost / 1000,
    }));
  }

  /** Word overlap as the score; billed by input bytes, as the real reranker reports no usage. */
  async rerank(req: { jobId?: string; query: string; texts: string[] }) {
    const inputTokens = req.texts.reduce((n, t) => n + new TextEncoder().encode(req.query + t).length + 4, 0);
    const cost = costMn(this.opts.pricing, this.opts.rerankModel ?? "@cf/baai/bge-reranker-base", { kind: "tokens", inputTokens, outputTokens: 0 });
    const q = new Set(req.query.toLowerCase().split(/\W+/).filter(Boolean));
    const score = (t: string) => {
      if (!q.size) return 0;
      const words = new Set(t.toLowerCase().split(/\W+/));
      let hit = 0;
      for (const w of q) if (words.has(w)) hit++;
      return hit / q.size;
    };
    return this.bill(req.jobId ?? `ask:${req.query.slice(0, 16)}`, this.rng.int(100, 800), cost, () => ({ scores: req.texts.map(score), inputTokens: null }));
  }

  async embed(req: { jobId: string; texts: string[] }) {
    const inputTokens = Math.ceil(req.texts.join("").length / 4);
    const cost = costMn(this.opts.pricing, this.opts.models.embed, { kind: "tokens", inputTokens, outputTokens: 0 });
    return this.bill(req.jobId, this.rng.int(200, 2_000), cost, () => ({
      vectors: req.texts.map(syntheticEmbedding),
      inputTokens,
    }));
  }
}
