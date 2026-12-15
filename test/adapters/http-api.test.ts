import { describe, expect, it } from "vitest";
import { handleApi, parseApiKeys, type ApiDeps } from "../../src/adapters/http-api";
import { planChunks, type ChunkManifest } from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";
import { world } from "../core/world";
import type { AskParams, AskResult } from "../../src/core/ask";
import { fakeR2, mp3Of, sha256HexOf } from "./fakes";

const TOKEN = "s3cret-token";
const H = sha256Hex("lecture");
type Caller = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;

function api(keys: Record<string, string> = { alice: TOKEN }) {
  const w = world();
  const bucket = fakeR2();
  const asked: { apiKey: string; requestId: string; params: AskParams }[] = [];
  let answer: AskResult = { kind: "answer", answer: "Five kinds [1].", citations: [{ jobId: "j1", startSec: 10, endSec: 20, text: "five kinds" }], spentMn: 21_700, embeddingCached: false };
  const deps: ApiDeps = {
    ask: async (apiKey, requestId, params) => {
      asked.push({ apiKey, requestId, params });
      return answer;
    },
    apiKeys: keys,
    bucket,
    admission: w.admission,
    budget: async () => ({ day: "2026-11-15", committedN: 0, ingestAvailableN: 7_700, ingestHeldN: 0, queryAvailableN: 2_000, openReservations: 0 }),
  };
  const as =
    (token: string): Caller =>
    (method, path, body, headers = {}) =>
      handleApi(
        new Request(`https://x${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, ...headers },
          ...(body === undefined ? {} : { body: (typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit }),
        }),
        deps,
      );
  return { w, bucket, deps, call: as(TOKEN), as, asked, answerWith: (r: AskResult) => (answer = r) };
}

/** Uploads one chunk with a correct checksum and length. */
async function put(call: Caller, hash: string, index: number, bytes: Uint8Array): Promise<Response> {
  return call("PUT", `/v1/audio/${hash}/${index}`, bytes, { "x-chunk-sha256": await sha256HexOf(bytes), "content-length": String(bytes.length) });
}

/** Uploads every chunk of a manifest as MP3s of the declared lengths (plus `drift` seconds). */
async function putAll(call: Caller, m: ChunkManifest, drift = 0): Promise<void> {
  for (const c of m.chunks) expect((await put(call, m.contentHash, c.index, mp3Of(c.durationSec + drift, c.index))).status).toBe(201);
}

const manifest = (totalSec: number, hash = H): ChunkManifest => ({ contentHash: hash, totalSec, chunks: planChunks(totalSec) });

describe("HTTP API", () => {
  it("rejects requests without a valid bearer key", async () => {
    const { deps } = api();
    for (const auth of [undefined, "Bearer wrong", "Basic abc", `Bearer ${TOKEN}x`]) {
      const res = await handleApi(new Request("https://x/v1/budget", auth ? { headers: { authorization: auth } } : {}), deps);
      expect(res.status, String(auth)).toBe(401);
    }
  });

  it("stores a chunk under the caller's key with its measured length and checksum, checked by R2 too", async () => {
    const { bucket, call } = api();
    const bytes = mp3Of(120);
    const res = await put(call, H, 0, bytes);
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ stored: `audio/alice/${H}/0`, measuredSec: 119.988 });
    expect(bucket.data.get(`audio/alice/${H}/0`)).toEqual(bytes);
    expect(bucket.puts.at(-1)).toEqual({ key: `audio/alice/${H}/0`, sha256: await sha256HexOf(bytes) });
    expect(bucket.meta.get(`audio/alice/${H}/0`)).toEqual({ durationSec: "119.988", sha256: await sha256HexOf(bytes) });
  });

  it("refuses a chunk that is not an MP3, with the reason", async () => {
    const { call } = api();
    const res = await put(call, H, 0, new TextEncoder().encode("RIFF....WAVEfmt " + "x".repeat(500)));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/not an MP3/);
  });

  it("refuses a chunk whose bytes do not match x-chunk-sha256", async () => {
    const { call, bucket } = api();
    const bytes = mp3Of(10);
    const res = await call("PUT", `/v1/audio/${H}/0`, bytes, { "x-chunk-sha256": "0".repeat(64), "content-length": String(bytes.length) });
    expect(res.status).toBe(400);
    expect(bucket.data.size).toBe(0);
  });

  it("refuses a chunk with a bad hash, index, length or missing checksum", async () => {
    const { call } = api();
    const bytes = mp3Of(1);
    const ok = { "x-chunk-sha256": await sha256HexOf(bytes), "content-length": String(bytes.length) };
    expect((await call("PUT", `/v1/audio/nothex/0`, bytes, ok)).status).toBe(400);
    expect((await call("PUT", `/v1/audio/${H}/40`, bytes, ok)).status).toBe(400);
    expect((await call("PUT", `/v1/audio/${H}/0`, bytes, { "content-length": String(bytes.length) })).status).toBe(400);
    expect((await call("PUT", `/v1/audio/${H}/0`, bytes, { ...ok, "content-length": "2000000" })).status).toBe(400);
  });

  it("starts ingestion only when every chunk in the manifest has been uploaded", async () => {
    const { call, w } = api();
    const m = manifest(266);
    for (const c of m.chunks.slice(0, 2)) await put(call, H, c.index, mp3Of(c.durationSec, c.index));
    const missing = await call("POST", "/v1/ingest", { manifest: m });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ missing: [2] });
    await put(call, H, 2, mp3Of(m.chunks[2]!.durationSec, 2));
    const res = await call("POST", "/v1/ingest", { manifest: m });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: string; existing: boolean; estimateNeurons: number };
    expect(body).toMatchObject({ existing: false });
    expect(body.estimateNeurons).toBeGreaterThan(0);
    const job = (await w.jobs.get(body.jobId))!;
    expect(job.apiKey).toBe("alice");
    expect(job.chunkAudio.map((a) => a.measuredSec)).toEqual([119.988, 119.988, 29.988]);
    expect(w.enqueued).toEqual([body.jobId]);
  });

  it("refuses ingestion when a declared length is more than 0.25 s off the measured one", async () => {
    const { call } = api();
    const m = manifest(266);
    await putAll(call, m, 0.3);
    const res = await call("POST", "/v1/ingest", { manifest: m });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; measured: number[] };
    expect(body.error).toMatch(/0\.25/);
    expect(body.measured).toEqual([120.312, 120.312, 30.312]);
  });

  it("accepts lengths within 0.25 s, and estimates from the measured ones", async () => {
    const { call, w } = api();
    const m = manifest(266);
    await putAll(call, m, 0.2);
    const res = await call("POST", "/v1/ingest", { manifest: m });
    expect(res.status).toBe(202);
    const { jobId } = (await res.json()) as { jobId: string };
    const job = (await w.jobs.get(jobId))!;
    expect(job.chunkAudio.map((a) => a.measuredSec)).toEqual([120.204, 120.204, 30.204]);
  });

  it("rejects an invalid manifest with the validation error", async () => {
    const { call } = api();
    const res = await call("POST", "/v1/ingest", { manifest: { contentHash: H, totalSec: 999, chunks: planChunks(266) } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/totalSec/);
    expect((await call("POST", "/v1/ingest", "not json")).status).toBe(400);
  });

  it("reports a job, retries a failed one, and shows the budget", async () => {
    const { call, w } = api();
    const m = manifest(60);
    await putAll(call, m);
    const { jobId } = (await (await call("POST", "/v1/ingest", { manifest: m })).json()) as { jobId: string };
    const status = (await (await call("GET", `/v1/jobs/${jobId}`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ id: jobId, state: "queued", runNo: 1, chunks: 1 });
    expect((await call("GET", "/v1/jobs/j_nope")).status).toBe(404);
    expect((await call("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(409);
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "failed", failure: { step: "verify:0", error: "x" } });
    expect((await call("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(202);
    expect(await (await call("GET", "/v1/budget")).json()).toMatchObject({ ingestAvailableN: 7_700 });
  });

  it("unknown routes are 404", async () => {
    expect((await api().call("GET", "/v1/nope")).status).toBe(404);
  });
});

describe("HTTP API: keys and pinned audio", () => {
  const two = () => {
    const t = api({ alice: TOKEN, mallory: "mallory-token" });
    return { ...t, alice: t.as(TOKEN), mallory: t.as("mallory-token") };
  };

  it("a key sees and retries only its own jobs", async () => {
    const { alice, mallory, w } = two();
    await putAll(alice, manifest(60));
    const { jobId } = (await (await alice("POST", "/v1/ingest", { manifest: manifest(60) })).json()) as { jobId: string };
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "failed", failure: { step: "verify:0", error: "x" } });
    expect((await mallory("GET", `/v1/jobs/${jobId}`)).status).toBe(404);
    expect((await mallory("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(404);
    expect((await alice("GET", `/v1/jobs/${jobId}`)).status).toBe(200);
  });

  it("refuses to replace the audio of an existing job in any state, failed included", async () => {
    const { alice, w } = two();
    await putAll(alice, manifest(60));
    const { jobId } = (await (await alice("POST", "/v1/ingest", { manifest: manifest(60) })).json()) as { jobId: string };
    expect((await put(alice, H, 0, mp3Of(60, 99))).status).toBe(409);
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "failed", failure: { step: "transcribe:0", error: "x" } });
    expect((await put(alice, H, 0, mp3Of(60, 99))).status).toBe(409);
  });

  it("another key's upload of the same hash lands in its own namespace, never in the owner's", async () => {
    const { alice, mallory, bucket } = two();
    await putAll(alice, manifest(60));
    const { jobId } = (await (await alice("POST", "/v1/ingest", { manifest: manifest(60) })).json()) as { jobId: string };
    const theirs = mp3Of(60, 7);
    expect((await put(mallory, H, 0, theirs)).status).toBe(201);
    expect(bucket.data.get(`audio/alice/${H}/0`)).toEqual(mp3Of(60, 0));
    expect(bucket.data.get(`audio/mallory/${H}/0`)).toEqual(theirs);
    const m = (await (await mallory("POST", "/v1/ingest", { manifest: manifest(60) })).json()) as { jobId: string; existing: boolean };
    expect(m.existing).toBe(false);
    expect(m.jobId).not.toBe(jobId);
  });

  it("parses API keys and rejects names outside the allowed pattern", () => {
    expect(parseApiKeys('{"owner":"t","Bad":"u","ok-2":"v","n":5}')).toEqual({ keys: { owner: "t", "ok-2": "v" }, rejected: ["Bad", "n"] });
    expect(parseApiKeys("not json")).toEqual({ keys: {}, rejected: [] });
    expect(parseApiKeys("null")).toEqual({ keys: {}, rejected: [] });
  });

  it("answers malformed manifests with 400, not an exception", async () => {
    const { call } = api();
    for (const body of [{}, { manifest: null }, { manifest: { contentHash: H, totalSec: 60, chunks: [null] } }, { manifest: { contentHash: H, totalSec: 60, chunks: "x" } }]) {
      expect((await call("POST", "/v1/ingest", body)).status, JSON.stringify(body)).toBe(400);
    }
  });

  it("does not pass storage error text to the caller", async () => {
    const { call, bucket } = api();
    bucket.put = async () => {
      throw new Error("put: internal detail 10037");
    };
    const res = await put(call, H, 0, mp3Of(5));
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/internal detail/);
  });

  it("treats a malformed key configuration as no keys", async () => {
    const { deps } = api();
    const res = await handleApi(new Request("https://x/v1/budget", { headers: { authorization: `Bearer ${TOKEN}` } }), { ...deps, apiKeys: null as unknown as Record<string, string> });
    expect(res.status).toBe(401);
  });
});

describe("POST /v1/ask (M6)", () => {
  const NOW = Date.UTC(2026, 11, 15, 22, 0, 0);
  it("maps each result to its response", async () => {
    const { call, asked, answerWith } = api();
    let res = await call("POST", "/v1/ask", { question: "What kinds?" }, { "cf-ray": "8f1a2b3c4d5e-LHR" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ answered: true, answer: "Five kinds [1].", citations: [{ jobId: "j1", startSec: 10, endSec: 20, text: "five kinds" }], spentN: 21.7, cached: { embedding: false } });
    expect(asked[0]).toEqual({ apiKey: "alice", requestId: "8f1a2b3c4d5e-LHR", params: { question: "What kinds?", mode: "answer", topK: 5, rerank: true, minScore: null } });

    answerWith({ kind: "not_found", by: "gate", spentMn: 120, embeddingCached: true });
    res = await call("POST", "/v1/ask", { question: "q" });
    expect(await res.json()).toEqual({ answered: false, reason: "not found in your audio", citations: [], spentN: 0.12, cached: { embedding: true } });

    answerWith({ kind: "retrieved", chunks: [{ jobId: "j1", chunkIndex: 3, startSec: 1, endSec: 2, text: "t", score: 0.9 }], spentMn: 2_400, embeddingCached: false });
    res = await call("POST", "/v1/ask", { question: "q", mode: "retrieve" });
    expect(await res.json()).toEqual({ chunks: [{ jobId: "j1", chunkIndex: 3, startSec: 1, endSec: 2, text: "t", score: 0.9 }], spentN: 2.4, cached: { embedding: false } });

    answerWith({ kind: "failed", step: "search", error: "vectorize down", spentMn: 120 });
    res = await call("POST", "/v1/ask", { question: "q" });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "search failed", step: "search" });

    answerWith({ kind: "failed", step: "rerank", error: "x", spentMn: 120 });
    expect(await (await call("POST", "/v1/ask", { question: "q" })).json()).toEqual({ error: "model call failed", step: "rerank" });

    answerWith({ kind: "failed", step: "ledger", error: "x", spentMn: 0 });
    res = await call("POST", "/v1/ask", { question: "q" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "ledger unavailable" });
  });

  it("a budget refusal is a 429 with Retry-After and the reset time", async () => {
    const { call, answerWith, deps } = api();
    deps.nowMs = () => NOW;
    answerWith({ kind: "budget", reason: "insufficient_pool", resetsAtMs: Date.UTC(2026, 11, 16), spentMn: 0 });
    const res = await call("POST", "/v1/ask", { question: "q" });
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(2 * 3600));
    expect(await res.json()).toEqual({ error: "budget exhausted", reason: "insufficient_pool", resetsAt: "2026-12-16T00:00:00.000Z" });
    // never less than a second, even at the reset itself
    deps.nowMs = () => Date.UTC(2026, 11, 16);
    expect((await call("POST", "/v1/ask", { question: "q" })).headers.get("retry-after")).toBe("1");
  });

  it("a malformed body is a 400 and never reaches the question path; no key is a 401", async () => {
    const { call, asked, deps } = api();
    for (const body of ["not json", { question: "" }, { question: "q", topK: 99 }, [1]]) {
      const res = await call("POST", "/v1/ask", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toHaveProperty("error");
    }
    expect(asked).toEqual([]);
    const res = await handleApi(new Request("https://x/v1/ask", { method: "POST", body: JSON.stringify({ question: "q" }) }), deps);
    expect(res.status).toBe(401);
  });

  it("without a ray id the request id is random, and never contains a colon", async () => {
    const { call, asked } = api();
    await call("POST", "/v1/ask", { question: "q" });
    await call("POST", "/v1/ask", { question: "q" }, { "cf-ray": "a:b:c" });
    expect(asked[0]!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(asked[1]!.requestId).toBe("abc");
  });
});

describe("POST /v1/ask when the question path throws (M6 final review)", () => {
  it("is a 503 in JSON with a short Retry-After, never a raw error", async () => {
    const { call, deps } = api();
    deps.ask = async () => Promise.reject(new Error("Durable Object is overloaded"));
    const res = await call("POST", "/v1/ask", { question: "q" });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
    expect(await res.json()).toEqual({ error: "ledger unavailable" });
  });
});
