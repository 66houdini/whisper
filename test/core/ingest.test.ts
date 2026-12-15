import { describe, expect, it } from "vitest";
import { MODELS } from "../../config/limits";
import { onIngestRequest, onQueueMessage, onReset, onRetry, instanceIdFor, type AdmissionDeps } from "../../src/core/admission";
import { declaredAudio, type ChunkManifest } from "../../src/core/chunking";
import { fakeClock, nextUtcResetMs } from "../../src/core/clock";
import { CHUNKER_VERSION, sha256Hex, vectorIdFor } from "../../src/core/ids";
import { DEFAULT_INGEST_CONFIG, objectKeys, parseCleanOutput, reservationIdFor, runIngest, type IngestDeps } from "../../src/core/ingest";
const OBJECT_KEYS = objectKeys(DEFAULT_INGEST_CONFIG);
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";
import { DEFAULT_PRICING } from "../../src/core/pricing";
import { DEFAULT_SCHEDULER_CONFIG } from "../../src/core/scheduler";
import { MemoryJobStore, MemoryObjectStore, MemoryVectorStore } from "../../sim/memory";
import { ScriptedModels, TestRunner } from "./fakes";

const T0 = Date.UTC(2026, 10, 15, 9);

function manifestOf(name: string, chunks: [number, number][]): ChunkManifest {
  const last = chunks[chunks.length - 1]!;
  return {
    contentHash: sha256Hex(name),
    totalSec: last[0] + last[1],
    chunks: chunks.map(([startSec, durationSec], index) => ({ index, startSec, durationSec })),
  };
}
const THREE = (name = "three") => manifestOf(name, [[0, 120], [118, 120], [236, 60]]);

function world(opts: { visibility?: (id: string, writeNo: number) => number | null } = {}) {
  const clock = fakeClock(T0);
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const vectors = new MemoryVectorStore(clock, opts.visibility);
  const ledger = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
  const models = new ScriptedModels();
  const started: { instanceId: string; jobId: string }[] = [];
  const enqueued: string[] = [];
  const admission: AdmissionDeps = {
    jobs,
    ledger,
    clock,
    scheduler: DEFAULT_SCHEDULER_CONFIG,
    instanceStatus: async (ids) => ids.map(() => "running" as const),
    startWorkflows: async (items) => {
      started.push(...items.map(({ instanceId, jobId }) => ({ instanceId, jobId })));
    },
    enqueue: async (jobId) => {
      enqueued.push(jobId);
    },
  };
  const deps: IngestDeps = { models, vectors, objects, jobs, ledger, clock, config: DEFAULT_INGEST_CONFIG };
  const submit = (manifest: ChunkManifest, apiKey = "k1") =>
    onIngestRequest({ apiKey, manifest, chunkAudio: declaredAudio(manifest) }, { ...admission, pricing: DEFAULT_PRICING, models: DEFAULT_INGEST_CONFIG.models });
  return { clock, jobs, objects, vectors, ledger, models, started, enqueued, admission, deps, submit };
}

async function admitted(w: ReturnType<typeof world>, manifest = THREE()) {
  const r = await w.submit(manifest);
  if (!r.ok) throw new Error(r.error);
  expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("started");
  return r.jobId;
}

describe("runIngest", () => {
  it("happy path: a 3-chunk job ends ready with exactly one vector per retrieval chunk, at deterministic ids", async () => {
    const w = world();
    const jobId = await admitted(w);
    const out = await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    expect(out.kind).toBe("ready");
    const job = (await w.jobs.get(jobId))!;
    expect(job.state).toBe("ready");
    const stored = w.vectors.all();
    expect(out).toEqual({ kind: "ready", vectorCount: stored.length });
    expect(stored.length).toBeGreaterThan(0);
    expect(stored.map((v) => v.id).sort()).toEqual(stored.map((v) => vectorIdFor(job.id, CHUNKER_VERSION, v.metadata.chunkIndex)).sort());
    expect(stored.every((v) => v.metadata.apiKey === job.apiKey)).toBe(true);
    expect(new Set(stored.map((v) => v.metadata.chunkIndex)).size).toBe(stored.length);
    expect(stored.every((v) => v.metadata.jobId === jobId)).toBe(true);
    // one committed attempt per model call, and the reservation released
    const snap = await w.ledger.snapshot();
    const attempts = Object.values(snap.attempts);
    expect(attempts.length).toBe(w.models.calls.length);
    expect(attempts.every((a) => a.status === "committed")).toBe(true);
    expect(snap.reservations[reservationIdFor(job)]!.status).toBe("released");
    expect(w.models.calls.filter((c) => c.kind === "transcribe").length).toBe(3);
  });

  it("re-running a finished job with a fresh runner makes no model calls and leaves the store identical", async () => {
    const w = world();
    const jobId = await admitted(w);
    await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    const before = JSON.stringify(w.vectors.all());
    const calls = w.models.calls.length;
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, state: "running" }); // as if the instance were replayed from scratch
    const out = await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    expect(out.kind).toBe("ready");
    expect(w.models.calls.length).toBe(calls);
    expect(JSON.stringify(w.vectors.all())).toBe(before);
  });

  it("a lost response is paid for twice: the attempt stays open, the retry is a new attempt, release presumes the first", async () => {
    const w = world();
    const jobId = await admitted(w);
    w.models.failNext("transcribe", "transient", "unknown", (d) => d === "chunk 1");
    const out = await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    expect(out.kind).toBe("ready");
    const snap = await w.ledger.snapshot();
    expect(snap.attempts[`${jobId}:transcribe:1:1`]).toMatchObject({ status: "presumed" });
    expect(snap.attempts[`${jobId}:transcribe:1:2`]).toMatchObject({ status: "committed" });
    const chunk1Mn = snap.attempts[`${jobId}:transcribe:1:1`]!.chargedMn;
    const job = (await w.jobs.get(jobId))!;
    const res = snap.reservations[reservationIdFor(job)]!;
    const committedOnce = Object.values(snap.attempts).filter((a) => a.id !== `${jobId}:transcribe:1:1`).reduce((n, a) => n + a.chargedMn, 0);
    expect(res.committedMn).toBe(committedOnce + chunk1Mn);
    expect(res.status).toBe("released");
  });

  it("a refusal known to be unbilled commits zero and retries", async () => {
    const w = world();
    const jobId = await admitted(w);
    w.models.failNext("embed", "transient", "no");
    expect((await runIngest(jobId, 1, new TestRunner(w.clock), w.deps)).kind).toBe("ready");
    const zero = Object.values((await w.ledger.snapshot()).attempts).filter((a) => a.step === "embed:0" && a.chargedMn === 0);
    expect(zero.length).toBe(1);
  });

  it("a mid-job budget shortfall sleeps until the next reset, then finishes", async () => {
    const w = world();
    const jobId = await admitted(w);
    // Another tenant spends the rest of today's ingestion budget.
    const rest = await w.ledger.ingestAvailableMn();
    await w.ledger.reserve({ id: "filler", pool: "ingest", apiKey: "k2", amountMn: Math.min(rest, DEFAULT_LEDGER_CONFIG.keyQuotaMn) });
    await w.ledger.beginAttempt({ attemptId: "f1", reservationId: "filler", model: "m", step: "s", attemptNo: 1, estimateMn: Math.min(rest, DEFAULT_LEDGER_CONFIG.keyQuotaMn) });
    await w.ledger.commitAttempt({ attemptId: "f1", actualMn: Math.min(rest, DEFAULT_LEDGER_CONFIG.keyQuotaMn) });
    const k1Rest = await w.ledger.ingestAvailableMn();
    if (k1Rest > 0) await w.ledger.reserve({ id: "filler2", pool: "ingest", apiKey: "k3", amountMn: k1Rest });
    // Two lost responses on one chunk use up the reservation's slack, so the job must extend and cannot.
    w.models.failNext("transcribe", "transient", "unknown", (d) => d === "chunk 0");
    w.models.failNext("transcribe", "transient", "unknown", (d) => d === "chunk 0");
    w.models.failNext("transcribe", "transient", "unknown", (d) => d === "chunk 0");
    const runner = new TestRunner(w.clock);
    const out = await runIngest(jobId, 1, runner, w.deps);
    expect(out.kind).toBe("ready");
    expect(runner.ran.some((n) => n.startsWith("wait:"))).toBe(true);
    expect(w.clock.nowMs()).toBeGreaterThanOrEqual(nextUtcResetMs(T0));
  });

  it("a corrupt stored segment is recomputed", async () => {
    const w = world();
    const jobId = await admitted(w);
    await w.objects.put(OBJECT_KEYS.segment(jobId, 0), "{not json");
    expect((await runIngest(jobId, 1, new TestRunner(w.clock), w.deps)).kind).toBe("ready");
    expect(w.models.calls.filter((c) => c.detail === "chunk 0").length).toBe(1);
  });

  it("a job whose vectors never become visible fails at verify, not ready", async () => {
    const w = world({ visibility: () => null });
    const jobId = await admitted(w);
    const out = await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    expect(out).toMatchObject({ kind: "failed", step: "verify:0" });
    expect((await w.jobs.get(jobId))!).toMatchObject({ state: "failed", failure: { step: "verify:0" } });
  });

  it("an invalid-input model error fails the job at that step", async () => {
    const w = world();
    const jobId = await admitted(w);
    w.models.failNext("complete", "invalid_input", "no");
    expect(await runIngest(jobId, 1, new TestRunner(w.clock), w.deps)).toMatchObject({ kind: "failed", step: "clean" });
  });
});

describe("parseCleanOutput", () => {
  const fallback = "x".repeat(500);
  it("parses strict and wrapped JSON", () => {
    expect(parseCleanOutput('{"title":"T","summary":"S"}', fallback)).toEqual({ title: "T", summary: "S" });
    expect(parseCleanOutput('Sure! {"title":"T","summary":"S"} hope that helps', fallback)).toEqual({ title: "T", summary: "S" });
  });
  it("falls back on anything else", () => {
    for (const bad of ["", "not json", "{", '{"title": 3, "summary": []}', '{"summary": ""}', "[1,2]", "null"]) {
      expect(parseCleanOutput(bad, fallback), bad).toEqual({ title: null, summary: fallback.slice(0, 300) });
    }
    expect(parseCleanOutput('{"title": 3, "summary": "ok"}', fallback)).toEqual({ title: null, summary: "ok" });
  });
});

describe("admission", () => {
  it("rejects an invalid manifest without creating a job", async () => {
    const w = world();
    const bad = { ...THREE(), totalSec: 999 };
    expect(await w.submit(bad)).toMatchObject({ ok: false });
    expect(w.jobs.all()).toEqual([]);
  });

  it("dedups the same content from the same key and enqueues once; another key gets its own job (M5)", async () => {
    const w = world();
    const a = await w.submit(THREE(), "k1");
    const again = await w.submit(THREE(), "k1");
    const b = await w.submit(THREE(), "k2");
    expect(a).toMatchObject({ ok: true, existing: false });
    expect(again).toMatchObject({ ok: true, existing: true });
    expect(b).toMatchObject({ ok: true, existing: false });
    if (a.ok && again.ok && b.ok) {
      expect(again.jobId).toBe(a.jobId);
      expect(b.jobId).not.toBe(a.jobId);
    }
    expect(w.enqueued.length).toBe(2);
    expect(w.jobs.all().length).toBe(2);
  });

  it("a duplicate queue message re-issues the same idempotent start and admits nothing new", async () => {
    const w = world();
    const jobId = await admitted(w);
    const before = await w.ledger.snapshot();
    expect(await onQueueMessage({ jobId }, w.admission)).toBe("started");
    const id = instanceIdFor((await w.jobs.get(jobId))!);
    expect(w.started.map((x) => x.instanceId)).toEqual([id, id]);
    expect(await w.ledger.snapshot()).toEqual(before);
  });

  it("starting a job reserves its whole estimate", async () => {
    const w = world();
    const jobId = await admitted(w);
    const job = (await w.jobs.get(jobId))!;
    expect((await w.ledger.snapshot()).reservations[reservationIdFor(job)]).toMatchObject({ grantedMn: job.estimateMn, status: "open" });
  });

  it("defers a job that does not fit to the next reset, then starts it at the reset", async () => {
    const w = world();
    const rest = await w.ledger.ingestAvailableMn();
    await w.ledger.reserve({ id: "hog", pool: "ingest", apiKey: "k2", amountMn: Math.min(rest, DEFAULT_LEDGER_CONFIG.keyQuotaMn) });
    const r2 = await w.ledger.ingestAvailableMn();
    await w.ledger.reserve({ id: "hog2", pool: "ingest", apiKey: "k3", amountMn: r2 });
    await w.ledger.release({ id: "hog" });
    await w.ledger.release({ id: "hog2" });
    // Spend it instead, so it stays used until midnight.
    const spend = async (id: string, key: string) => {
      const amt = Math.min(await w.ledger.ingestAvailableMn(), DEFAULT_LEDGER_CONFIG.keyQuotaMn);
      await w.ledger.reserve({ id, pool: "ingest", apiKey: key, amountMn: amt });
      await w.ledger.beginAttempt({ attemptId: `${id}a`, reservationId: id, model: "m", step: "s", attemptNo: 1, estimateMn: amt });
      await w.ledger.commitAttempt({ attemptId: `${id}a`, actualMn: amt });
    };
    await spend("s1", "k2");
    await spend("s2", "k3");
    const r = await w.submit(THREE());
    if (!r.ok) throw new Error(r.error);
    expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("deferred");
    expect((await w.jobs.get(r.jobId))!).toMatchObject({ state: "deferred", eligibleAfterMs: nextUtcResetMs(T0) });
    w.clock.set(nextUtcResetMs(T0));
    expect(await onReset(w.admission)).toMatchObject({ started: [r.jobId] });
    expect((await w.jobs.get(r.jobId))!.state).toBe("running");
  });

  it("at a reset, starts deferred jobs in scheduler order: shortest first", async () => {
    const w = world();
    const big = manifestOf("big", Array.from({ length: 10 }, (_, i) => [i * 118, 120] as [number, number]));
    const small = THREE("small");
    const a = await w.submit(big);
    const b = await w.submit(small);
    if (!a.ok || !b.ok) throw new Error("submit");
    const out = await onReset(w.admission);
    expect(out.started).toEqual([b.jobId, a.jobId]);
  });

  it("rejects a job that could never fit one key's daily quota", async () => {
    const w = world();
    const hour = manifestOf("hour", Array.from({ length: 31 }, (_, i) => [i * 118, 120] as [number, number]));
    const r = await w.submit(hour);
    if (!r.ok) throw new Error(r.error);
    expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("rejected");
  });

  it("manual retry re-queues a failed job as a new run", async () => {
    const w = world({ visibility: () => null });
    const jobId = await admitted(w);
    await runIngest(jobId, 1, new TestRunner(w.clock), w.deps);
    expect(await onRetry({ jobId }, w.admission)).toEqual({ ok: true });
    expect((await w.jobs.get(jobId))!).toMatchObject({ state: "queued", runNo: 2 });
    expect(w.enqueued.filter((x) => x === jobId).length).toBe(2);
    expect(await onRetry({ jobId: "nope" }, w.admission)).toMatchObject({ ok: false });
  });
});

void MODELS;
