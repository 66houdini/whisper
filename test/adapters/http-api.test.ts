import { describe, expect, it } from "vitest";
import { handleApi, parseApiKeys, type ApiDeps } from "../../src/adapters/http-api";
import { planChunks } from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";
import { reservationIdFor } from "../../src/core/ingest";
import { world } from "../core/world";
import { fakeR2 } from "./fakes";

const TOKEN = "s3cret-token";
const H = sha256Hex("lecture");

function api() {
  const w = world();
  const bucket = fakeR2();
  const deps: ApiDeps = {
    apiKeys: { alice: TOKEN },
    bucket,
    admission: w.admission,
    budget: async () => ({ day: "2026-11-15", committedN: 0, ingestAvailableN: 7_700, ingestHeldN: 0, queryAvailableN: 2_000, openReservations: 0 }),
  };
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    handleApi(
      new Request(`https://x${path}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, ...headers },
        ...(body === undefined ? {} : { body: (typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit }),
      }),
      deps,
    );
  return { w, bucket, deps, call };
}

describe("HTTP API", () => {
  it("rejects requests without a valid bearer key", async () => {
    const { deps } = api();
    for (const auth of [undefined, "Bearer wrong", "Basic abc", `Bearer ${TOKEN}x`]) {
      const res = await handleApi(new Request("https://x/v1/budget", auth ? { headers: { authorization: auth } } : {}), deps);
      expect(res.status, String(auth)).toBe(401);
    }
  });

  it("stores a chunk at its deterministic key, passing the client's SHA-256 to R2 for its integrity check", async () => {
    const { bucket, call } = api();
    const res = await call("PUT", `/v1/audio/${H}/0`, new Uint8Array([1, 2, 3]), { "x-chunk-sha256": "a".repeat(64), "content-length": "3" });
    expect(res.status).toBe(201);
    expect(bucket.data.get(`audio/alice/${H}/0`)).toEqual(new Uint8Array([1, 2, 3]));
    expect(bucket.puts.at(-1)).toEqual({ key: `audio/alice/${H}/0`, sha256: "a".repeat(64) });
  });

  it("refuses a chunk with a bad hash, index or missing checksum", async () => {
    const { call } = api();
    const ok = { "x-chunk-sha256": "a".repeat(64), "content-length": "3" };
    expect((await call("PUT", `/v1/audio/nothex/0`, new Uint8Array([1, 2, 3]), ok)).status).toBe(400);
    expect((await call("PUT", `/v1/audio/${H}/40`, new Uint8Array([1, 2, 3]), ok)).status).toBe(400);
    expect((await call("PUT", `/v1/audio/${H}/0`, new Uint8Array([1, 2, 3]), { "content-length": "3" })).status).toBe(400);
  });

  it("starts ingestion only when every chunk in the manifest has been uploaded", async () => {
    const { call, w } = api();
    const manifest = { contentHash: H, totalSec: 266, chunks: planChunks(266) };
    for (const i of [0, 1]) await call("PUT", `/v1/audio/${H}/${i}`, new Uint8Array([i]), { "x-chunk-sha256": "a".repeat(64), "content-length": "1" });
    const missing = await call("POST", "/v1/ingest", { manifest });
    expect(missing.status).toBe(409);
    expect(await missing.json()).toMatchObject({ missing: [2] });
    await call("PUT", `/v1/audio/${H}/2`, new Uint8Array([2]), { "x-chunk-sha256": "a".repeat(64), "content-length": "1" });
    const res = await call("POST", "/v1/ingest", { manifest });
    expect(res.status).toBe(202);
    const body = (await res.json()) as { jobId: string; existing: boolean; estimateNeurons: number };
    expect(body).toMatchObject({ existing: false });
    expect(body.estimateNeurons).toBeGreaterThan(0);
    expect((await w.jobs.get(body.jobId))!.apiKey).toBe("alice");
    expect(w.enqueued).toEqual([body.jobId]);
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
    const manifest = { contentHash: H, totalSec: 60, chunks: planChunks(60) };
    await call("PUT", `/v1/audio/${H}/0`, new Uint8Array([0]), { "x-chunk-sha256": "a".repeat(64), "content-length": "1" });
    const { jobId } = (await (await call("POST", "/v1/ingest", { manifest })).json()) as { jobId: string };
    const status = (await (await call("GET", `/v1/jobs/${jobId}`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({ id: jobId, state: "queued", runNo: 1, chunks: 1 });
    expect((await call("GET", "/v1/jobs/j_nope")).status).toBe(404);
    expect((await call("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(409);
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "failed", failure: { step: "verify:0", error: "x" } });
    expect((await call("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(202);
    expect(await (await call("GET", "/v1/budget")).json()).toMatchObject({ ingestAvailableN: 7_700 });
    void reservationIdFor;
  });

  it("unknown routes are 404", async () => {
    expect((await api().call("GET", "/v1/nope")).status).toBe(404);
  });
});

describe("HTTP API: review fixes", () => {
  const up = { "x-chunk-sha256": "a".repeat(64), "content-length": "1" };
  function twoTenants() {
    const t = api();
    t.deps.apiKeys = { alice: TOKEN, mallory: "mallory-token" };
    const as = (token: string) => (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
      handleApi(
        new Request(`https://x${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, ...headers },
          ...(body === undefined ? {} : { body: (body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit }),
        }),
        t.deps,
      );
    return { ...t, alice: as(TOKEN), mallory: as("mallory-token") };
  }

  it("a key sees and retries only its own jobs", async () => {
    const { alice, mallory, w } = twoTenants();
    await alice("PUT", `/v1/audio/${H}/0`, new Uint8Array([0]), up);
    const { jobId } = (await (await alice("POST", "/v1/ingest", { manifest: { contentHash: H, totalSec: 60, chunks: planChunks(60) } })).json()) as { jobId: string };
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "failed", failure: { step: "verify:0", error: "x" } });
    expect((await mallory("GET", `/v1/jobs/${jobId}`)).status).toBe(404);
    expect((await mallory("POST", `/v1/jobs/${jobId}/retry`)).status).toBe(404);
    expect((await alice("GET", `/v1/jobs/${jobId}`)).status).toBe(200);
  });

  it("refuses to overwrite the audio of a job that exists and has not failed", async () => {
    const { alice } = twoTenants();
    await alice("PUT", `/v1/audio/${H}/0`, new Uint8Array([0]), up);
    await alice("POST", "/v1/ingest", { manifest: { contentHash: H, totalSec: 60, chunks: planChunks(60) } });
    expect((await alice("PUT", `/v1/audio/${H}/0`, new Uint8Array([9]), up)).status).toBe(409);
  });

  it("another key's upload of the same hash lands in its own namespace, never in the owner's", async () => {
    const { alice, mallory, bucket } = twoTenants();
    await alice("PUT", `/v1/audio/${H}/0`, new Uint8Array([0]), up);
    const r = await alice("POST", "/v1/ingest", { manifest: { contentHash: H, totalSec: 60, chunks: planChunks(60) } });
    const { jobId } = (await r.json()) as { jobId: string };
    expect((await mallory("PUT", `/v1/audio/${H}/0`, new Uint8Array([9]), up)).status).toBe(201);
    expect(bucket.data.get(`audio/alice/${H}/0`)).toEqual(new Uint8Array([0]));
    expect(bucket.data.get(`audio/mallory/${H}/0`)).toEqual(new Uint8Array([9]));
    const m = (await (await mallory("POST", "/v1/ingest", { manifest: { contentHash: H, totalSec: 60, chunks: planChunks(60) } })).json()) as { jobId: string; existing: boolean };
    expect(m.existing).toBe(false);
    expect(m.jobId).not.toBe(jobId);
  });

  it("parses API keys and rejects names outside the allowed pattern", () => {
    expect(parseApiKeys('{"owner":"t","Bad":"u","ok-2":"v","n":5}')).toEqual({ keys: { owner: "t", "ok-2": "v" }, rejected: ["Bad", "n"] });
    expect(parseApiKeys("not json")).toEqual({ keys: {}, rejected: [] });
    expect(parseApiKeys("null")).toEqual({ keys: {}, rejected: [] });
  });

  it("rejects chunks larger than the transcriber accepts", async () => {
    const { call } = api();
    const res = await call("PUT", `/v1/audio/${H}/0`, new Uint8Array([1]), { "x-chunk-sha256": "a".repeat(64), "content-length": "2000000" });
    expect(res.status).toBe(400);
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
    const res = await call("PUT", `/v1/audio/${H}/0`, new Uint8Array([1]), up);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toMatch(/internal detail/);
  });

  it("treats a malformed key configuration as no keys", async () => {
    const { deps } = api();
    const res = await handleApi(new Request("https://x/v1/budget", { headers: { authorization: `Bearer ${TOKEN}` } }), { ...deps, apiKeys: null as unknown as Record<string, string> });
    expect(res.status).toBe(401);
  });
});
