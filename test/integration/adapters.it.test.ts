/** Adapters against the real services. Spends about 50 Neurons (one 62 s transcription and two small calls). */
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { jobStoreContract, makeJob } from "../core/job-store-contract";
import { call, fact, putAudio, remoteJobStore, runId } from "./client";

describe("R2ObjectStore on real R2", () => {
  it("round-trips UTF-8 text and returns null for a missing key", async () => {
    const r = await call<{ back: string; missing: null }>("/objects/roundtrip");
    expect(r.body).toEqual({ back: '{"é":"漢"}', missing: null });
  });
});

describe("D1JobStore on real D1", () => {
  const salt = `it-${runId()}-`;
  jobStoreContract("D1 (real)", async () => remoteJobStore(), salt);

  it("20 concurrent attempt counters inside one Worker request are exactly 1..20", async () => {
    const r = await call<{ got: number[] }>("/jobs/counter", { jobId: `${salt}conc`, n: 20 });
    expect(r.body.got.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
  });

  afterAll(async () => {
    const names = ["a", "b", "c1", "c2", "c3", "d1", "d2", "e1", "e2", "e3", "e4", "e5", "f1", "f2", "f3", "f4", "f5"];
    const ids = [...names.map((n) => makeJob(salt + n).id), `${salt}j1`, `${salt}j2`, `${salt}j3`, `${salt}conc`];
    await call("/jobs/delete", { ids });
  });
});

describe("VectorizeStore on real Vectorize", () => {
  const ids = Array.from({ length: 100 }, (_, i) => `it-${runId()}-${i}`);
  const records = ids.map((id, i) => ({
    id,
    values: Array.from({ length: 768 }, (_, k) => Math.sin(i + k) / 10),
    metadata: { jobId: `it-${runId()}`, chunkIndex: i, startSec: i, endSec: i + 1, text: `probe ${i}` },
  }));

  it("upserts are readable by id after a delay; re-upserting the same ids adds nothing; lookups have a batch limit", { timeout: 900_000 }, async () => {
    const before = (await call<{ vectorCount: number }>("/vectors/describe", undefined, "GET")).body.vectorCount;
    expect((await call("/vectors/upsert", { records })).status).toBe(200);

    const t0 = Date.now();
    let visible = 0;
    while (Date.now() - t0 < 600_000) {
      visible = (await call<{ found: string[] }>("/vectors/get", { ids: ids.slice(0, 20), raw: true })).body.found.length;
      if (visible === 20) break;
      await new Promise((r) => setTimeout(r, 5_000));
    }
    expect(visible).toBe(20);
    fact("vectorize.visibilitySeconds", Math.round((Date.now() - t0) / 1000));

    // Upserting the same ids again must not create duplicates: each id still reads back as one record.
    // (The index's total vectorCount cannot show this: earlier runs' deletions are applied asynchronously
    // and change it at the same time, so it is only logged.)
    fact("vectorize.vectorCountBefore", before);
    await call("/vectors/upsert", { records });
    await new Promise((r) => setTimeout(r, 15_000));
    const again = (await call<{ found: string[] }>("/vectors/get", { ids: ids.slice(0, 20), raw: true })).body.found;
    expect(again.slice().sort()).toEqual(ids.slice(0, 20).sort());
    fact("vectorize.vectorCountAfterReupsert", (await call<{ vectorCount: number }>("/vectors/describe", undefined, "GET")).body.vectorCount);

    // The largest getByIds batch that returns every id.
    let largest = 0;
    for (const n of [20, 50, 100]) {
      const r = await call<{ found?: string[]; error?: string }>("/vectors/get", { ids: ids.slice(0, n), raw: true });
      fact(`vectorize.getByIds.${n}`, r.status === 200 ? `${r.body.found!.length} found` : `error ${r.body.error}`);
      if (r.status === 200 && r.body.found!.length === n) largest = n;
    }
    fact("vectorize.getByIdsLargestVerified", largest);
    expect(largest).toBeGreaterThanOrEqual(20);

    // Read back through the adapter: values and metadata survive.
    const back = (await call<{ records: { id: string; values: number[]; metadata: { chunkIndex: number; text: string } }[] }>("/vectors/get", { ids: ids.slice(0, 3) })).body.records;
    expect(back.map((r) => r.id).sort()).toEqual(ids.slice(0, 3).sort());
    for (const r of back) {
      expect(r.values.length).toBe(768);
      expect(r.metadata.text).toBe(`probe ${r.metadata.chunkIndex}`);
    }
  });

  afterAll(async () => {
    await call("/vectors/delete", { ids });
  });
});

describe("VectorizeStore.query on real Vectorize (M6, 0 Neurons)", () => {
  it("a query filtered to another key returns none of this key's vectors", { timeout: 600_000 }, async () => {
    const id = `it-q-${runId()}`;
    const values = Array.from({ length: 768 }, (_, i) => Math.cos(i * 0.37));
    const metadata = { jobId: `job-${id}`, apiKey: `owner-${runId()}`, chunkIndex: 0, startSec: 0, endSec: 10, text: "a test chunk" };
    await call("/vectors/upsert", { records: [{ id, values, metadata }] });
    try {
      // Wait until the owner's own query sees it, so the other key's empty answer means the filter, not lag.
      let own: { id: string }[] = [];
      const t0 = Date.now();
      while (!own.some((m) => m.id === id) && Date.now() - t0 < 300_000) {
        own = (await call<{ matches: { id: string }[] }>("/vectors/query", { vector: values, topK: 5, apiKey: metadata.apiKey })).body.matches;
        if (!own.some((m) => m.id === id)) await new Promise((r) => setTimeout(r, 10_000));
      }
      fact("vectorize.querySecondsUntilVisible", Math.round((Date.now() - t0) / 1000));
      expect(own.map((m) => m.id)).toContain(id);
      const other = (await call<{ matches: { id: string }[] }>("/vectors/query", { vector: values, topK: 5, apiKey: `intruder-${runId()}` })).body.matches;
      expect(other.map((m) => m.id)).not.toContain(id);
    } finally {
      await call("/vectors/delete", { ids: [id] });
    }
  });
});

describe("Vectorize mutation ids (M5, 0 Neurons)", () => {
  const ids = Array.from({ length: 5 }, (_, i) => `mut-${runId()}-${i}`);

  // Measurement only: are mutation ids ordered in write order, and how does processedUpToMutation advance?
  it("vectorize mutation ids: ordered?", { timeout: 900_000 }, async () => {
    const written: { mutationId: string; returnedAt: string }[] = [];
    for (const [i, id] of ids.entries()) {
      const values = Array.from({ length: 768 }, () => Math.random() - 0.5);
      const r = await call<{ mutationId: string; returnedAt: string }>("/vectors/upsert", { records: [{ id, values, metadata: { jobId: `mut-${runId()}`, apiKey: "it", chunkIndex: i, startSec: i, endSec: i + 1, text: `mutation probe ${i}` } }] });
      written.push(r.body);
    }
    const last = written[written.length - 1]!.mutationId;
    // Every describe() read, deduplicated on consecutive repeats; polling continues 90 s past the last write's arrival.
    const seen: string[] = [];
    const t0 = Date.now();
    let reachedAt = 0;
    let regressedAfterReach = false;
    while (Date.now() - t0 < 600_000 && (!reachedAt || Date.now() - reachedAt < 90_000)) {
      const d = (await call<{ processedUpToMutation?: string; processedUpToDatetime?: string }>("/vectors/describe", undefined, "GET")).body;
      const entry = `${String(d.processedUpToMutation ?? "").slice(0, 8)}@${d.processedUpToDatetime ?? "?"}`;
      if (seen[seen.length - 1] !== entry) seen.push(entry);
      if (d.processedUpToMutation === last && !reachedAt) reachedAt = Date.now();
      else if (reachedAt && d.processedUpToMutation !== last) regressedAfterReach = true;
      await new Promise((r) => setTimeout(r, 2_000));
    }
    fact("vectorize.mutationIds", written.map((w) => `${w.mutationId.slice(0, 8)}@${w.returnedAt}`).join(","));
    fact("vectorize.mutationIdsSortInWriteOrder", String(written.every((m, i) => i === 0 || m.mutationId > written[i - 1]!.mutationId)));
    fact("vectorize.processedUpToSequence", seen.join(","));
    fact("vectorize.processedUpToReachedLastSeconds", reachedAt ? Math.round((reachedAt - t0) / 1000) : null);
    fact("vectorize.processedUpToRegressedAfterReachingLast", String(regressedAfterReach));
  });

  afterAll(async () => {
    await call("/vectors/delete", { ids });
  });
});

describe("WorkersAiModelClient on real Workers AI", () => {
  it("transcribes a 62 s clip from R2 into timestamped words", async () => {
    await putAudio(`it/${runId()}/clip0`, readFileSync("spike/audio/it-0.mp3"));
    const r = await call<{ words: { word: string; start: number; end: number }[]; neurons: number }>("/model/transcribe", { audioKey: `it/${runId()}/clip0`, durationSec: 62 });
    expect(r.status).toBe(200);
    const w = r.body.words;
    expect(w.length).toBeGreaterThan(50);
    for (let i = 1; i < w.length; i++) expect(w[i]!.start).toBeGreaterThanOrEqual(w[i - 1]!.start);
    expect(w[0]!.start).toBeGreaterThanOrEqual(0);
    expect(w[w.length - 1]!.end).toBeLessThanOrEqual(63);
    expect(w.every((x) => x.word === x.word.trim() && x.word.length > 0)).toBe(true);
    fact("turbo.62s.neurons", r.body.neurons);
    expect(r.body.neurons).toBeCloseTo((62 * 46.63) / 60, 1);
  });

  it("reranks with scores in [0, 1], relevant first, and reports its input tokens (M6)", async () => {
    const r = await call<{ scores: number[]; inputTokens: number | null }>("/model/rerank", { query: "Who wrote The Art of War?", texts: ["The weather was cold.", "Sun Tzu wrote The Art of War."] });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    fact("rerank.adapter", r.body);
    for (const s of r.body.scores) expect(s >= 0 && s <= 1).toBe(true);
    expect(r.body.scores[1]!).toBeGreaterThan(r.body.scores[0]!);
    expect(r.body.inputTokens).toBeGreaterThan(0);
  });

  it("completes a short prompt with usage", async () => {
    const r = await call<{ text: string; inputTokens: number; outputTokens: number; neurons: number }>("/model/complete");
    expect(r.status).toBe(200);
    expect(r.body.text.length).toBeGreaterThan(0);
    expect(r.body.outputTokens).toBeLessThanOrEqual(32);
    fact("llm.shortCall", r.body);
  });

  it("embeds a batch of five texts into 768-dimensional vectors", async () => {
    const r = await call<{ dims: number[]; inputTokens: number }>("/model/embed", { texts: ["one", "two words", "three more words", "é漢🙂", "the art of war"] });
    expect(r.status).toBe(200);
    expect(r.body.dims).toEqual([768, 768, 768, 768, 768]);
    fact("bge.fiveTexts.inputTokens", r.body.inputTokens);
  });

  it("invalid audio fails as a model error, and how it is classified is recorded", async () => {
    await putAudio(`it/${runId()}/garbage`, new TextEncoder().encode("this is not audio at all ".repeat(20)));
    const before = (await call<{ reportedN: number }>("/spend", undefined, "GET")).body.reportedN;
    const r = await call<{ modelError?: { kind: string; billed: string; message: string } }>("/model/transcribe", { audioKey: `it/${runId()}/garbage`, durationSec: 1 });
    expect(r.status).toBe(502);
    expect(r.body.modelError).toMatchObject({ kind: "invalid_input" });
    fact("turbo.invalidAudio.error", r.body.modelError);
    fact("turbo.invalidAudio.reportedDeltaN", (await call<{ reportedN: number }>("/spend", undefined, "GET")).body.reportedN - before);
  });
});

describe("M7 evaluation routes", () => {
  it("embed-vectors returns 768-dimension vectors for two texts", async () => {
    const r = await call<{ vectors: number[][]; inputTokens: number }>("/model/embed-vectors", { texts: ["the art of war", "a tiger hunt"] });
    expect(r.status).toBe(200);
    expect(r.body.vectors.map((v) => v.length)).toEqual([768, 768]);
    expect(r.body.inputTokens).toBeGreaterThan(0);
  });

  it("transcribe-as runs the named model on a stored 3 s cut and refuses any other model id", { timeout: 300_000 }, async () => {
    const { execFileSync } = await import("node:child_process");
    const cut = `${process.env["TEMP"] ?? "/tmp"}/it-m7-3s.mp3`;
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-t", "3", "-i", "spike/audio/it-0.mp3", "-ac", "1", "-ar", "16000", "-b:a", "32k", cut]);
    const key = `it/${runId()}/m7-cut.mp3`;
    await putAudio(key, readFileSync(cut));
    for (const model of ["@cf/openai/whisper", "@cf/openai/whisper-large-v3-turbo"]) {
      const r = await call<{ words: { word: string; start: number; end: number }[]; neurons: number; neuronsReported: boolean }>("/model/transcribe-as", { audioKey: key, model, durationSec: 3 });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body.words.length).toBeGreaterThan(0);
      expect(r.body.words.every((w) => w.end >= w.start)).toBe(true);
      expect(r.body.neurons).toBeGreaterThan(0);
      fact(`transcribeAs.${model}.neuronsReported`, r.body.neuronsReported);
    }
    const bad = await call("/model/transcribe-as", { audioKey: key, model: "@cf/meta/llama-3.1-8b-instruct-fp8-fast", durationSec: 3 });
    expect(bad.status).toBe(400);
  });
});
