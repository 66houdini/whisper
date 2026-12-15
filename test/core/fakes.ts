/** Test doubles for core ingest tests: a scripted model client and a simple, fault-free step runner. */
import type { AudioChunk, Word } from "../../src/core/chunking";
import type { FakeClock } from "../../src/core/clock";
import { FatalError, ModelError, StepFailedError, type ModelClient, type ModelErrorKind, type StepRunner } from "../../src/core/ports";

/** The instance died (eviction). TestRunner never converts it; the test resumes with the same runner. */
export class Crash extends Error {}

type Call = "transcribe" | "complete" | "embed" | "rerank";

/** Deterministic fake transcript: words every 0.5 s across the chunk, named by chunk and position. */
export function fakeWords(chunk: AudioChunk): Word[] {
  const out: Word[] = [];
  for (let t = 0, k = 0; t + 0.4 <= chunk.durationSec; t += 0.5, k++) {
    // Name by absolute half-second, so the same word heard in two overlapping chunks has the same text.
    const abs = Math.round((chunk.startSec + t) * 2);
    out.push({ word: abs % 23 === 22 ? `w${abs}.` : `w${abs}`, start: t, end: t + 0.4 });
  }
  return out;
}

/** Share of the query's words found in the text, in [0, 1]: a deterministic stand-in for a reranker. */
export function overlapScore(query: string, text: string): number {
  const q = new Set(query.toLowerCase().split(/\W+/).filter(Boolean));
  if (!q.size) return 0;
  const t = new Set(text.toLowerCase().split(/\W+/));
  let hit = 0;
  for (const w of q) if (t.has(w)) hit++;
  return hit / q.size;
}

export class ScriptedModels implements ModelClient {
  readonly calls: { kind: Call; jobId: string; detail: string }[] = [];
  private readonly failures: { kind: Call; error: ModelError; when?: (detail: string) => boolean }[] = [];
  cleanText = '{"title": "A title", "summary": "A summary."}';

  failNext(kind: Call, errorKind: ModelErrorKind, billed: "no" | "unknown", when?: (detail: string) => boolean): void {
    this.failures.push(when ? { kind, error: new ModelError(errorKind, billed, `${errorKind}`), when } : { kind, error: new ModelError(errorKind, billed, `${errorKind}`) });
  }

  private maybeFail(kind: Call, detail: string): void {
    const i = this.failures.findIndex((f) => f.kind === kind && (!f.when || f.when(detail)));
    if (i >= 0) {
      const [f] = this.failures.splice(i, 1);
      throw f!.error;
    }
  }

  readonly transcribeRequests: { audioKey: string; audioSha256: string; measuredSec: number }[] = [];

  async transcribe(req: { jobId: string; audioKey: string; audioSha256: string; chunk: AudioChunk; measuredSec: number }) {
    this.calls.push({ kind: "transcribe", jobId: req.jobId, detail: `chunk ${req.chunk.index}` });
    this.transcribeRequests.push({ audioKey: req.audioKey, audioSha256: req.audioSha256, measuredSec: req.measuredSec });
    this.maybeFail("transcribe", `chunk ${req.chunk.index}`);
    return { words: fakeWords(req.chunk), neurons: (req.measuredSec * 46.63) / 60 };
  }

  async complete(req: { jobId: string; system: string; user: string; maxTokens: number }) {
    this.calls.push({ kind: "complete", jobId: req.jobId, detail: "" });
    this.maybeFail("complete", "");
    const inputTokens = Math.ceil((req.system.length + req.user.length) / 4);
    const outputTokens = Math.min(req.maxTokens, 40);
    return { text: this.cleanText, inputTokens, outputTokens, neurons: (inputTokens * 4119 + outputTokens * 34_868) / 1e6 };
  }

  /** Rerank scores: overrides by text, else word overlap with the query. */
  rerankScores = new Map<string, number>();
  async rerank(req: { query: string; texts: string[] }) {
    this.calls.push({ kind: "rerank", jobId: "", detail: `${req.texts.length}` });
    this.maybeFail("rerank", "");
    return { scores: req.texts.map((t) => this.rerankScores.get(t) ?? overlapScore(req.query, t)), inputTokens: null };
  }

  async embed(req: { jobId: string; texts: string[] }) {
    this.calls.push({ kind: "embed", jobId: req.jobId, detail: `${req.texts.length}` });
    this.maybeFail("embed", "");
    return { vectors: req.texts.map((t) => [t.length, 1, 0]), inputTokens: Math.ceil(req.texts.join("").length / 4) };
  }
}

/** Checkpoints in a map; retries anything but FatalError after advancing the clock; crashes once at the named steps. */
export class TestRunner implements StepRunner {
  readonly checkpoints = new Map<string, string>();
  readonly ran: string[] = [];

  constructor(
    private readonly clock: FakeClock,
    private readonly opts = { retries: 6, retryDelayMs: 300_000 },
    private readonly crashOnce: Set<string> = new Set(),
  ) {}

  async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const saved = this.checkpoints.get(name);
    if (saved !== undefined) return JSON.parse(saved) as T;
    if (this.crashOnce.delete(name)) throw new Crash(`crashed at ${name}`);
    for (let attempt = 0; ; attempt++) {
      try {
        this.ran.push(name);
        const r = await fn();
        this.checkpoints.set(name, JSON.stringify(r ?? null));
        return JSON.parse(JSON.stringify(r ?? null)) as T;
      } catch (e) {
        if (!(e instanceof FatalError) && attempt < this.opts.retries) {
          this.clock.advance(this.opts.retryDelayMs);
          continue;
        }
        throw new StepFailedError(name, e instanceof Error ? e.message : String(e));
      }
    }
  }

  async sleepUntil(name: string, atMs: number): Promise<void> {
    if (this.checkpoints.has(name)) return;
    this.ran.push(name);
    if (this.clock.nowMs() < atMs) this.clock.set(atMs);
    this.checkpoints.set(name, "null");
  }
}
