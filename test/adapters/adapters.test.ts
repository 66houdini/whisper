import { instanceStatuses } from "../../src/adapters/workflow-status";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { D1JobStore } from "../../src/adapters/d1-job-store";
import { R2ObjectStore } from "../../src/adapters/r2-object-store";
import { MAX_METADATA_TEXT_BYTES, VectorizeStore } from "../../src/adapters/vectorize-store";
import { WorkersAiModelClient, mapAiError } from "../../src/adapters/workers-ai";
import { DEFAULT_INGEST_CONFIG } from "../../src/core/ingest";
import { FatalError, ModelError, type VectorRecord } from "../../src/core/ports";
import { MemoryJobStore } from "../../sim/memory";
import { jobStoreContract } from "../core/job-store-contract";
import { fakeAi, fakeD1, fakeR2, fakeVectorize } from "./fakes";

jobStoreContract("memory", async () => new MemoryJobStore());
jobStoreContract("D1 adapter (real SQL on node:sqlite)", async () => new D1JobStore(fakeD1()));

describe("R2ObjectStore", () => {
  it("round-trips text and returns null for a missing key", async () => {
    const s = new R2ObjectStore(fakeR2());
    await s.put("a/b", '{"x":"é"}');
    expect(await s.get("a/b")).toBe('{"x":"é"}');
    expect(await s.get("nope")).toBeNull();
  });
});

const rec = (i: number, text = `chunk ${i}`): VectorRecord => ({
  id: `v${i}`,
  values: [i, 0.5, -1],
  metadata: { apiKey: "k", jobId: "j_1", chunkIndex: i, startSec: i, endSec: i + 1, text },
});

describe("VectorizeStore", () => {
  it("returns the last upsert call's mutation id, and reads processedUpTo as measured (string ids and ISO times; numbers too)", async () => {
    const v = fakeVectorize();
    const s = new VectorizeStore(v);
    const recs = Array.from({ length: 1001 }, (_, i) => ({ id: `v${i}`, values: [1], metadata: { jobId: "j", apiKey: "k", chunkIndex: i, startSec: 0, endSec: 1, text: "t" } }));
    expect(await s.upsert(recs)).toEqual({ mutationId: "m2" }); // two calls of at most 1000
    v.describe = async () => ({ vectorCount: 1, processedUpToMutation: "31d94a7d-0000", processedUpToDatetime: "2026-12-11T23:23:52.902Z" });
    expect(await s.processedUpTo()).toEqual({ mutationId: "31d94a7d-0000", atMs: Date.parse("2026-12-11T23:23:52.902Z") });
    v.describe = async () => ({ vectorCount: 1, processedUpToMutation: 7, processedUpToDatetime: 1_765_000_000_000 });
    expect(await s.processedUpTo()).toEqual({ mutationId: "7", atMs: 1_765_000_000_000 });
    v.describe = async () => ({ vectorCount: 0 });
    expect(await s.processedUpTo()).toEqual({ mutationId: null, atMs: null });
    v.describe = async () => ({ vectorCount: 0, processedUpToMutation: "", processedUpToDatetime: "not a date" });
    expect(await s.processedUpTo()).toEqual({ mutationId: null, atMs: null });
  });

  it("splits upserts into calls of at most 1,000 and lookups into calls of the configured size", async () => {
    const v = fakeVectorize();
    const s = new VectorizeStore(v, { getByIdsBatch: 20 });
    await s.upsert(Array.from({ length: 2500 }, (_, i) => rec(i)));
    await s.getByIds(Array.from({ length: 45 }, (_, i) => `v${i}`));
    expect(v.calls).toEqual([
      { op: "upsert", n: 1000 },
      { op: "upsert", n: 1000 },
      { op: "upsert", n: 500 },
      { op: "getByIds", n: 20 },
      { op: "getByIds", n: 20 },
      { op: "getByIds", n: 5 },
    ]);
  });

  it("reads back records with plain number arrays and the metadata it wrote", async () => {
    const s = new VectorizeStore(fakeVectorize());
    await s.upsert([rec(1), rec(2)]);
    const got = await s.getByIds(["v2", "v9", "v1"]);
    expect(got.map((r) => r.id).sort()).toEqual(["v1", "v2"]);
    const one = got.find((r) => r.id === "v1")!;
    expect(Array.isArray(one.values)).toBe(true);
    expect(one).toEqual(rec(1));
  });

  it("truncates long metadata text on a UTF-8 boundary, leaving id and values untouched", async () => {
    const v = fakeVectorize();
    const s = new VectorizeStore(v);
    const long = "é漢🙂".repeat(3_000);
    await s.upsert([rec(1, long)]);
    const stored = v.store.get("v1")!;
    const text = stored.metadata!["text"] as string;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(MAX_METADATA_TEXT_BYTES);
    expect(long.startsWith(text)).toBe(true);
    expect(text).not.toContain("�");
    expect(stored.values).toEqual([1, 0.5, -1]);
  });
});

const models = DEFAULT_INGEST_CONFIG.models;
const pricing = DEFAULT_INGEST_CONFIG.pricing;
const chunk = { index: 0, startSec: 120, durationSec: 60 };
const AUDIO = new Uint8Array([0, 1, 2, 250, 251, 255]);
const PIN = createHash("sha256").update(AUDIO).digest("hex");

async function clientWith(answer: (model: string, input: unknown) => unknown) {
  const r2 = fakeR2();
  await r2.put("audio/h/0", AUDIO.slice().buffer, { sha256: PIN, customMetadata: { sha256: PIN, durationSec: "60" } });
  const ai = fakeAi(answer);
  return { ai, client: new WorkersAiModelClient(ai, r2, models, pricing) };
}

describe("WorkersAiModelClient", () => {
  it("transcribes from R2 audio sent as base64, mapping segments to trimmed words relative to the chunk", async () => {
    const { ai, client } = await clientWith(() => ({
      transcription_info: { duration: 60 },
      text: "It is",
      segments: [{ start: 0, end: 2, text: " It is", words: [{ word: " It", start: 0, end: 1.28 }, { word: " is", start: 1.28, end: 1.42 }] }],
      usage: { neurons: 46.63 },
    }));
    const r = await client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: PIN, measuredSec: 60 });
    expect(r).toEqual({ words: [{ word: "It", start: 0, end: 1.28 }, { word: "is", start: 1.28, end: 1.42 }], neurons: 46.63 });
    expect(ai.calls[0]).toEqual({ model: models.transcribe, input: { audio: "AAEC+vv/" } });
  });

  it("prices the measured audio length when the response carries no usage", async () => {
    const { client } = await clientWith(() => ({ segments: [{ words: [{ word: "a", start: 0, end: 1 }] }] }));
    const r = await client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: PIN, measuredSec: 59 });
    expect(r.neurons).toBeCloseTo((59 * 46.63) / 60, 3); // priced in whole milli-Neurons
  });

  it("audio that no longer matches the job's pinned checksum is fatal, and Whisper is never called", async () => {
    const { ai, client } = await clientWith(() => ({ segments: [] }));
    await expect(client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: "f".repeat(64), measuredSec: 60 })).rejects.toBeInstanceOf(FatalError);
    await expect(client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: "", measuredSec: 60 })).rejects.toBeInstanceOf(FatalError);
    expect(ai.calls).toEqual([]);
  });

  it("audio stored without a checksum (before M5) is fatal", async () => {
    const { ai, client } = await clientWith(() => ({ segments: [] }));
    const r2 = fakeR2();
    await r2.put("audio/old/0", AUDIO.slice().buffer);
    const old = new WorkersAiModelClient(ai, r2, models, pricing);
    await expect(old.transcribe({ jobId: "j", audioKey: "audio/old/0", chunk, audioSha256: PIN, measuredSec: 60 })).rejects.toBeInstanceOf(FatalError);
    void client;
    expect(ai.calls).toEqual([]);
  });

  it("missing audio is a fatal error, not a model error", async () => {
    const { client } = await clientWith(() => ({}));
    await expect(client.transcribe({ jobId: "j", audioKey: "audio/none/0", chunk, audioSha256: PIN, measuredSec: 60 })).rejects.toBeInstanceOf(FatalError);
  });

  it("an unexpected transcription shape is a transient error with billing unknown, never a TypeError", async () => {
    for (const shape of [{}, { segments: "nope" }, { segments: [{ words: [{ word: 3 }] }] }, null, "text"]) {
      const { client } = await clientWith(() => shape);
      const e = await client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: PIN, measuredSec: 60 }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ModelError);
      expect(e).toMatchObject({ kind: "transient", billed: "unknown" });
    }
  });

  it("completes from choices, or from an already-parsed response object, with usage", async () => {
    const a = await clientWith(() => ({ choices: [{ message: { content: '{"title":"t"}' } }], usage: { prompt_tokens: 56, completion_tokens: 13, neurons: 0.684 } }));
    expect(await a.client.complete({ jobId: "j", system: "s", user: "u", maxTokens: 24 })).toEqual({ text: '{"title":"t"}', inputTokens: 56, outputTokens: 13, neurons: 0.684 });
    expect(a.ai.calls[0]).toEqual({ model: models.llm, input: { messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }], max_tokens: 24 } });
    const b = await clientWith(() => ({ response: { title: "t", summary: "s" } }));
    const r = await b.client.complete({ jobId: "j", system: "sys", user: "hello", maxTokens: 24 });
    expect(JSON.parse(r.text)).toEqual({ title: "t", summary: "s" });
    expect(r.outputTokens).toBe(24); // no usage: the conservative bound
    expect(r.inputTokens).toBe(3 + 5 + 64);
  });

  it("embeds a batch and reports tokens from usage, or a byte bound without it", async () => {
    const a = await clientWith(() => ({ shape: [2, 3], data: [[1, 2, 3], [4, 5, 6]], usage: { prompt_tokens: 7 } }));
    expect(await a.client.embed({ jobId: "j", texts: ["ab", "c"] })).toEqual({ vectors: [[1, 2, 3], [4, 5, 6]], inputTokens: 7 });
    expect(a.ai.calls[0]).toEqual({ model: models.embed, input: { text: ["ab", "c"] } });
    const b = await clientWith(() => ({ data: [[1], [2]] }));
    expect((await b.client.embed({ jobId: "j", texts: ["ab", "é"] })).inputTokens).toBe(2 + 2 + 2 + 2);
  });

  it("maps provider errors conservatively", () => {
    expect(mapAiError(new Error("AiError: 5006: Error: oneOf at '/' not met"))).toMatchObject({ kind: "invalid_input", billed: "no" });
    expect(mapAiError(new Error("AiError: 4006: you have used up your daily free allocation of 10,000 neurons"))).toMatchObject({ kind: "budget_exhausted", billed: "no" });
    // seen in the M3 integration run for audio that is not audio
    expect(mapAiError(new Error("3030: Failed to decode audio file. Ensure it is a valid audio format."))).toMatchObject({ kind: "invalid_input", billed: "unknown" });
    expect(mapAiError(new Error("network connection lost"))).toMatchObject({ kind: "transient", billed: "unknown" });
    expect(mapAiError("weird")).toMatchObject({ kind: "transient", billed: "unknown" });
    // a code that merely appears inside an unrelated message is not that error
    expect(mapAiError(new Error("upstream timeout after 5006 ms"))).toMatchObject({ kind: "transient", billed: "unknown" });
  });

  it("a thrown provider error reaches the caller as a ModelError", async () => {
    const { client } = await clientWith(() => new Error("AiError: 5006: bad input"));
    await expect(client.transcribe({ jobId: "j", audioKey: "audio/h/0", chunk, audioSha256: PIN, measuredSec: 60 })).rejects.toMatchObject({ kind: "invalid_input" });
  });
});

describe("instanceStatuses (Workflows binding)", () => {
  it("reads each instance's status, index-aligned", async () => {
    const binding = { get: async (id: string) => ({ status: async () => ({ status: id === "a" ? "errored" : "complete" }) }) };
    expect(await instanceStatuses(binding, ["a", "b"])).toEqual(["errored", "complete"]);
  });

  it("a get that throws is unknown (only an idempotent start follows); an unreadable or unfamiliar status is running", async () => {
    const binding = {
      get: async (id: string) => {
        if (id === "gone") throw new Error("instance.not_found");
        return { status: async () => (id === "broken" ? Promise.reject(new Error("internal")) : { status: "somethingNew" }) };
      },
    };
    expect(await instanceStatuses(binding, ["gone", "broken", "odd"])).toEqual(["unknown", "running", "running"]);
  });
});

describe("VectorizeStore.query (M6)", () => {
  const meta = (key: string, i: number) => ({ jobId: `j-${key}`, apiKey: key, chunkIndex: i, startSec: i * 10, endSec: i * 10 + 10, text: `text ${i}` });
  it("searches one key's vectors with all metadata, best first, as VectorMatch", async () => {
    const index = fakeVectorize();
    const store = new VectorizeStore(index);
    await store.upsert([
      { id: "a1", values: [1, 0, 0], metadata: meta("a", 1) },
      { id: "a2", values: [0.6, 0.8, 0], metadata: meta("a", 2) },
      { id: "b1", values: [1, 0, 0], metadata: meta("b", 1) },
    ]);
    const got = await store.query({ vector: [1, 0, 0], topK: 5, apiKey: "a" });
    expect(got.map((m) => m.id)).toEqual(["a1", "a2"]);
    expect(got[0]).toEqual({ id: "a1", score: 1, metadata: meta("a", 1) });
    expect((index as unknown as { queries: { opts: unknown }[] }).queries[0]!.opts).toEqual({ topK: 5, filter: { apiKey: "a" }, returnMetadata: "all" });
  });
  it("drops a match whose metadata is missing or malformed, or belongs to another key", async () => {
    const index = fakeVectorize();
    index.query = async () => ({
      count: 4,
      matches: [
        { id: "ok", score: 0.9, metadata: meta("a", 1) },
        { id: "none", score: 0.8 },
        { id: "bad", score: 0.7, metadata: { ...meta("a", 2), startSec: "x" } },
        { id: "other", score: 0.6, metadata: meta("b", 3) },
      ],
    });
    const got = await new VectorizeStore(index).query({ vector: [1], topK: 5, apiKey: "a" });
    expect(got.map((m) => m.id)).toEqual(["ok"]);
  });
});

describe("WorkersAiModelClient.rerank (M6)", () => {
  it("returns the scores as given, in input order, whatever order the response uses; no usage means null tokens", async () => {
    // Measured 2026-12-15: the service's scores are already in [0, 1] (0.000088 for a relevant pair).
    const { ai, client } = await clientWith(() => ({ response: [{ id: 2, score: 0.5 }, { id: 0, score: 0.000088 }, { id: 1, score: 0.97 }] }));
    const r = await client.rerank({ query: "q", texts: ["x", "y", "z"] });
    expect(r.inputTokens).toBeNull();
    expect(r.scores).toEqual([0.000088, 0.97, 0.5]);
    expect(ai.calls[0]).toEqual({ model: "@cf/baai/bge-reranker-base", input: { query: "q", contexts: [{ text: "x" }, { text: "y" }, { text: "z" }], top_k: 3 } });
  });
  it("reads input tokens from the measured meta field; a score outside [0, 1] is unreadable", async () => {
    const real = { meta: { cost_metric_name_1: "input_tokens", cost_metric_value_1: 34, cost_metric_name_2: null, cost_metric_value_2: null, neurons: 0.00960938 }, response: [{ id: 0, score: 0.000088 }, { id: 1, score: 0.000037 }] };
    const a = await clientWith(() => real);
    expect(await a.client.rerank({ query: "q", texts: ["x", "y"] })).toEqual({ scores: [0.000088, 0.000037], inputTokens: 34 });
    const other = await clientWith(() => ({ ...real, meta: { cost_metric_name_1: "output_tokens", cost_metric_value_1: 34 } }));
    expect((await other.client.rerank({ query: "q", texts: ["x", "y"] })).inputTokens).toBeNull();
    for (const score of [-0.1, 1.5]) {
      const bad = await clientWith(() => ({ response: [{ id: 0, score }] }));
      await expect(bad.client.rerank({ query: "q", texts: ["x"] })).rejects.toMatchObject({ kind: "transient", billed: "unknown" });
    }
  });
  it("reports usage when present; a response missing an index is a transient error with billing unknown", async () => {
    const a = await clientWith(() => ({ response: [{ id: 0, score: 1 }], usage: { prompt_tokens: 12 } }));
    expect((await a.client.rerank({ query: "q", texts: ["x"] })).inputTokens).toBe(12);
    const b = await clientWith(() => ({ response: [{ id: 0, score: 1 }] }));
    await expect(b.client.rerank({ query: "q", texts: ["x", "y"] })).rejects.toMatchObject({ kind: "transient", billed: "unknown" });
    const c = await clientWith(() => new Error("AiError: 5006: bad input"));
    await expect(c.client.rerank({ query: "q", texts: ["x"] })).rejects.toBeInstanceOf(ModelError);
  });
});
