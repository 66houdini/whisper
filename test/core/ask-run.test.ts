import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASK_CONFIG,
  embedHoldMn,
  growHoldMn,
  runAsk,
  type AskDeps,
  type AskParams,
  type AskResult,
} from "../../src/core/ask";
import { fakeClock, nextUtcResetMs, type FakeClock } from "../../src/core/clock";
import type { Job, JobState } from "../../src/core/job-state";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG, type LedgerConfig } from "../../src/core/ledger-math";
import { ModelError, type ModelClient } from "../../src/core/ports";
import { DEFAULT_PRICING, costMn, tokenBound } from "../../src/core/pricing";
import { MemoryEmbeddingCache, MemoryJobStore, MemoryVectorStore } from "../../sim/memory";
import { ScriptedModels } from "./fakes";

const T0 = Date.UTC(2026, 11, 15, 10);
const SPIES = ["Sun Tzu names five kinds of spies.", "Local spies are people of the district.", "Inward spies are officials of the enemy.", "The army marches at dawn."];

function askWorld(opts: { ledger?: Partial<LedgerConfig>; clock?: FakeClock; models?: ModelClient } = {}) {
  const clock = opts.clock ?? fakeClock(T0);
  const ledger = new LocalLedger({ ...DEFAULT_LEDGER_CONFIG, ...opts.ledger }, clock);
  const scripted = new ScriptedModels();
  scripted.cleanText = "There are five kinds of spies [1], including local ones [2].";
  const models = opts.models ?? scripted;
  const jobs = new MemoryJobStore();
  const vectors = new MemoryVectorStore(clock);
  const cache = new MemoryEmbeddingCache();
  const deps: AskDeps = { ledger, models, vectors, jobs, cache, clock, pricing: DEFAULT_PRICING, config: DEFAULT_ASK_CONFIG };
  /** A job with one vector per text; the vector is what ScriptedModels.embed would give the text. */
  const addJob = async (apiKey: string, id: string, texts: string[], state: JobState = "ready") => {
    const job: Job = { id, contentHash: id, apiKey, manifest: { contentHash: id, totalSec: texts.length * 10, chunks: [] }, chunkAudio: [], state, runNo: 1, estimateMn: 1, enqueuedAtMs: T0, updatedAtMs: T0, eligibleAfterMs: null, failure: null };
    await jobs.put(job);
    await vectors.upsert(texts.map((text, i) => ({ id: `${id}-${i}`, values: [text.length, 1, 0], metadata: { jobId: id, apiKey, chunkIndex: i, startSec: i * 10, endSec: i * 10 + 10, text } })));
  };
  const ask = (p: Partial<AskParams> = {}, apiKey = "k1", requestId = "r1") =>
    runAsk({ apiKey, requestId, params: { question: "What kinds of spies are there?", mode: "answer", topK: 5, rerank: true, minScore: null, ...p } }, deps);
  const open = () => ledger.openReservations();
  return { clock, ledger, scripted, jobs, vectors, cache, deps, addJob, ask, open };
}

describe("runAsk (M6)", () => {
  it("runAsk: answers with only the citations it used", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    w.scripted.cleanText = "Local spies are one kind [2].";
    const r = await w.ask();
    expect(r.kind).toBe("answer");
    if (r.kind !== "answer") return;
    expect(r.citations).toHaveLength(1);
    // [2] is the second chunk sent: the reranker put the spies chunks first, by word overlap
    expect(r.citations[0]!.jobId).toBe("j1");
    expect(SPIES).toContain(r.citations[0]!.text);
    expect(r.citations[0]).toEqual({ jobId: "j1", startSec: SPIES.indexOf(r.citations[0]!.text) * 10, endSec: SPIES.indexOf(r.citations[0]!.text) * 10 + 10, text: r.citations[0]!.text });
    expect(r.spentMn).toBeGreaterThan(0);
    expect(r.embeddingCached).toBe(false);
    expect(await w.open()).toEqual([]);
  });

  it("runAsk: every path releases its reservation", async () => {
    const cases: [string, (w: ReturnType<typeof askWorld>) => void, Partial<AskParams>?][] = [
      ["answer", () => {}],
      ["retrieve", () => {}, { mode: "retrieve" }],
      ["gate", () => {}, { minScore: 1 }],
      ["model not found", (w) => (w.scripted.cleanText = "I cannot find this in your audio.")],
      ["no citations", (w) => (w.scripted.cleanText = "Spies exist.")],
      ["embed billed no", (w) => w.scripted.failNext("embed", "transient", "no")],
      ["embed billed unknown", (w) => w.scripted.failNext("embed", "transient", "unknown")],
      ["rerank billed unknown", (w) => w.scripted.failNext("rerank", "transient", "unknown")],
      ["answer billed unknown", (w) => w.scripted.failNext("complete", "transient", "unknown")],
      ["answer billed no", (w) => w.scripted.failNext("complete", "invalid_input", "no")],
      ["provider allocation exhausted", (w) => w.scripted.failNext("complete", "budget_exhausted", "no")],
      ["search throws", (w) => (w.vectors.query = async () => Promise.reject(new Error("vectorize down")))],
      ["job store throws", (w) => (w.jobs.getMany = async () => Promise.reject(new Error("d1 down")))],
    ];
    for (const [name, setup, params] of cases) {
      const w = askWorld();
      await w.addJob("k1", "j1", SPIES);
      setup(w);
      const r = await w.ask(params);
      expect(await w.open(), `${name}: ${r.kind}`).toEqual([]);
      const s = await w.ledger.snapshot();
      expect(Object.values(s.attempts).every((a) => a.status !== "open"), name).toBe(true);
    }
  });

  it("runAsk: failures say which step, and charge what may have been billed", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    w.scripted.failNext("complete", "transient", "unknown");
    const r = await w.ask();
    expect(r).toMatchObject({ kind: "failed", step: "answer" });
    const s = await w.ledger.snapshot();
    const answer = Object.values(s.attempts).find((a) => a.step === "answer")!;
    expect(answer.chargedMn).toBe(answer.estimateMn); // a lost answer is presumed billed

    const v = askWorld();
    await v.addJob("k1", "j1", SPIES);
    v.vectors.query = async () => Promise.reject(new Error("vectorize down"));
    expect(await v.ask()).toMatchObject({ kind: "failed", step: "search" });
  });

  it("runAsk: charges stay within the hold", async () => {
    // A model that reports the most each call could cost: the providers' own byte fallbacks.
    const greedy: ModelClient = {
      transcribe: async () => Promise.reject(new Error("unused")),
      embed: async (req) => ({ vectors: req.texts.map((t) => [t.length, 1, 0]), inputTokens: req.texts.reduce((n, t) => n + tokenBound(t, 2), 0) }),
      rerank: async (req) => ({ scores: req.texts.map((_, i) => 1 - i / 100), inputTokens: req.texts.reduce((n, t) => n + tokenBound(req.query + t, 4), 0) }),
      complete: async (req) => {
        const inputTokens = tokenBound(req.system + req.user, 64);
        const neurons = costMn(DEFAULT_PRICING, DEFAULT_ASK_CONFIG.models.llm, { kind: "tokens", inputTokens, outputTokens: req.maxTokens }) / 1000;
        return { text: "Yes [1].", inputTokens, outputTokens: req.maxTokens, neurons };
      },
    };
    const text = fc.oneof(fc.string({ minLength: 1, maxLength: 400 }), fc.constantFrom("日本語の文字起こしです。", "Привет мир, шпионы.", "🙂 spies 🙂"));
    await fc.assert(
      fc.asyncProperty(fc.array(text, { minLength: 1, maxLength: 25 }), fc.integer({ min: 1, max: 10 }), fc.boolean(), fc.constantFrom<"answer" | "retrieve">("answer", "retrieve"), async (texts, topK, rerank, mode) => {
        const w = askWorld({ models: greedy });
        await w.addJob("k1", "j1", texts);
        const p = { question: "Which spies? 間者", topK, rerank, mode, minScore: 0 };
        const r = await w.ask(p);
        const s = await w.ledger.snapshot();
        const res = Object.values(s.reservations)[0]!;
        expect(res.beyondHoldMn, r.kind).toBe(0);
        // whichever candidates the search returned, they are among these texts: their bound covers any of them
        expect(res.committedMn).toBeLessThanOrEqual(embedHoldMn(DEFAULT_PRICING, DEFAULT_ASK_CONFIG, p.question) + growHoldMn(DEFAULT_PRICING, DEFAULT_ASK_CONFIG, p, texts));
        expect(res.status).toBe("released");
      }),
      { numRuns: 60 },
    );
  });

  it("runAsk: another key's chunks never reach the prompt", async () => {
    const w = askWorld();
    await w.addJob("k2", "other", ["Spies of every kind are listed here, all five kinds of spies."]);
    await w.addJob("k1", "j1", ["The army marches at dawn."]);
    const leaky = w.vectors.query.bind(w.vectors);
    w.vectors.query = async (req) => [...(await leaky({ ...req, apiKey: "k2" })), ...(await leaky(req))]; // a store that ignores the filter
    const r = await w.ask({ mode: "retrieve", minScore: 0 });
    expect(r.kind).toBe("retrieved");
    if (r.kind === "retrieved") expect(r.chunks.map((c) => c.jobId)).toEqual(["j1"]);
    const prompts = w.scripted.calls.filter((c) => c.kind === "complete");
    expect(prompts).toEqual([]);
  });

  it("runAsk: chunks of jobs that are not ready never reach the prompt", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES, "running");
    const r = await w.ask();
    expect(r).toMatchObject({ kind: "not_found", by: "gate" });
    expect(w.scripted.calls.filter((c) => c.kind === "rerank" || c.kind === "complete")).toEqual([]);
    const s = await w.ledger.snapshot();
    expect(Object.values(s.reservations)[0]!.extensions).toEqual([]); // the hold never grew
  });

  it("runAsk: the gate stops the answer", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    for (const t of SPIES) w.scripted.rerankScores.set(t, 0.05);
    const r = await w.ask({ minScore: 0.1 });
    expect(r).toMatchObject({ kind: "not_found", by: "gate" });
    expect(w.scripted.calls.filter((c) => c.kind === "complete")).toEqual([]);
    expect(await w.open()).toEqual([]);
  });

  it("runAsk: budget refusal", async () => {
    const pool = askWorld({ ledger: { queryReserveMn: 1_000_000 } });
    await pool.addJob("k1", "j1", SPIES);
    await pool.ledger.reserve({ id: "someone-else", pool: "query", apiKey: "k9", amountMn: 1_000_000 }); // the pool is all held
    const a = await pool.ask();
    expect(a).toEqual({ kind: "budget", reason: "insufficient_pool", resetsAtMs: nextUtcResetMs(T0), spentMn: 0 });

    const none = askWorld({ ledger: { queryReserveMn: 0 } });
    await none.addJob("k1", "j1", SPIES);
    expect(await none.ask()).toMatchObject({ kind: "budget", reason: "exceeds_daily_budget", spentMn: 0 });

    const quota = askWorld({ ledger: { keyQuotaMn: 1_000_000 } });
    await quota.addJob("k1", "j1", SPIES);
    await quota.ledger.reserve({ id: "earlier", pool: "query", apiKey: "k1", amountMn: 1_000_000 }); // the key's quota is all held
    expect(await quota.ask()).toMatchObject({ kind: "budget", reason: "key_quota", spentMn: 0 });

    // room for the embedding only: refused when the hold grows, having spent the embedding alone
    const q = "What kinds of spies are there?";
    const tight = askWorld({ ledger: { queryReserveMn: embedHoldMn(DEFAULT_PRICING, DEFAULT_ASK_CONFIG, q) } });
    await tight.addJob("k1", "j1", SPIES);
    const g = await tight.ask({ question: q });
    expect(g.kind).toBe("budget");
    const s = await tight.ledger.snapshot();
    const embed = Object.values(s.attempts).find((x) => x.step === "embed")!;
    expect(g.kind === "budget" && g.spentMn).toBe(embed.chargedMn);
    expect(tight.scripted.calls.filter((c) => c.kind === "rerank" || c.kind === "complete")).toEqual([]);
    expect(await tight.open()).toEqual([]);
  });

  it("runAsk: a cached embedding costs nothing", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    const first = await w.ask({}, "k1", "r1");
    const second = await w.ask({ question: "  what KINDS of spies are there? " }, "k1", "r2");
    expect(first).toMatchObject({ embeddingCached: false });
    expect(second).toMatchObject({ embeddingCached: true });
    expect(w.scripted.calls.filter((c) => c.kind === "embed")).toHaveLength(1);
    // another key asking the same question pays for its own embedding
    await w.addJob("k2", "j2", SPIES);
    expect(await w.ask({}, "k2", "r3")).toMatchObject({ embeddingCached: false });
  });

  it("runAsk: retrieve mode never calls the answer model", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    const r = await w.ask({ mode: "retrieve", topK: 2 });
    expect(r.kind).toBe("retrieved");
    if (r.kind !== "retrieved") return;
    expect(r.chunks).toHaveLength(2);
    expect(r.chunks[0]!.score).toBeGreaterThanOrEqual(r.chunks[1]!.score);
    expect(r.chunks[0]).toMatchObject({ jobId: "j1", chunkIndex: expect.any(Number), startSec: expect.any(Number), endSec: expect.any(Number), text: expect.any(String) });
    expect(w.scripted.calls.filter((c) => c.kind === "complete")).toEqual([]);
  });

  it("runAsk: a question across the daily reset releases its hold", async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 15, 23, 59, 59));
    const scripted = new ScriptedModels();
    scripted.cleanText = "Five kinds [1].";
    const slow: ModelClient = {
      transcribe: (r) => scripted.transcribe(r),
      embed: (r) => scripted.embed(r),
      rerank: (r) => scripted.rerank(r),
      complete: async (r) => {
        clock.advance(5_000); // the answer comes back after midnight
        return scripted.complete(r);
      },
    };
    const w = askWorld({ clock, models: slow });
    await w.addJob("k1", "j1", SPIES);
    const r = await w.ask();
    expect(r.kind).toBe("answer");
    expect(await w.open()).toEqual([]);
    const s = await w.ledger.snapshot();
    expect(s.day).toBe("2026-12-16");
    expect(Object.values(s.reservations)[0]!.status).toBe("released");
  });

  it("runAsk: two identical questions in parallel both finish and release", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    const [a, b] = await Promise.all([w.ask({}, "k1", "r1"), w.ask({}, "k1", "r2")]);
    expect(a.kind).toBe("answer");
    expect(b.kind).toBe("answer");
    const s = await w.ledger.snapshot();
    expect(Object.keys(s.reservations)).toHaveLength(2);
    expect(await w.open()).toEqual([]);
    expect(w.cache.entries.size).toBe(1);
  });

  it("runAsk: a provider out of daily allocation is a budget answer, not a failure", async () => {
    const w = askWorld();
    await w.addJob("k1", "j1", SPIES);
    w.scripted.failNext("complete", "budget_exhausted", "no");
    const r: AskResult = await w.ask();
    expect(r).toMatchObject({ kind: "budget", resetsAtMs: nextUtcResetMs(T0) });
  });
});

describe("runAsk review fixes (M6 final review)", () => {
  it("runAsk: the search looks past chunks of jobs that are not ready, so they cannot crowd out ready audio", async () => {
    const w = askWorld();
    const q = "What kinds of spies are there?";
    // Six chunks of a still-ingesting job sit exactly on the question's embedding and outrank everything.
    await w.addJob("k1", "busy", Array.from({ length: 6 }, (_, i) => `${"x".repeat(q.length - 1)}${i}`), "running");
    await w.addJob("k1", "j1", SPIES);
    const r = await w.ask({ question: q, mode: "retrieve", rerank: false, topK: 2, minScore: 0 });
    expect(r.kind).toBe("retrieved");
    if (r.kind === "retrieved") expect(r.chunks.map((c) => c.jobId)).toEqual(["j1", "j1"]);
  });

  it("runAsk: a ledger call that throws is a ledger failure, never an exception; a paid answer survives a failed commit or release", async () => {
    const boom = () => Promise.reject(new Error("Durable Object reset"));
    const a = askWorld();
    await a.addJob("k1", "j1", SPIES);
    a.deps.ledger = Object.assign(Object.create(a.ledger), { reserve: boom });
    expect(await a.ask()).toMatchObject({ kind: "failed", step: "ledger", spentMn: 0 });

    for (const method of ["release", "commitAttempt"] as const) {
      const w = askWorld();
      await w.addJob("k1", "j1", SPIES);
      const real = w.ledger;
      w.deps.ledger = Object.assign(Object.create(real), {
        [method]: (x: never) => (method === "commitAttempt" && !String((x as { attemptId: string }).attemptId).endsWith(":answer") ? real.commitAttempt(x) : boom()),
      });
      const r = await w.ask();
      expect(r.kind, method).toBe("answer");
    }

    const g = askWorld();
    await g.addJob("k1", "j1", SPIES);
    g.deps.ledger = Object.assign(Object.create(g.ledger), { extend: boom });
    const r = await g.ask();
    expect(r).toMatchObject({ kind: "failed", step: "ledger" });
    expect(await g.open()).toEqual([]); // the release still ran
  });
});

void ModelError;
