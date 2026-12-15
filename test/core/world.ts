/** A small in-memory world for core admission and ingest tests. */
import { onIngestRequest, onQueueMessage, type AdmissionDeps, type InstanceStatus } from "../../src/core/admission";
import { declaredAudio, type ChunkAudio, type ChunkManifest } from "../../src/core/chunking";
import { fakeClock } from "../../src/core/clock";
import { sha256Hex } from "../../src/core/ids";
import { DEFAULT_INGEST_CONFIG, type IngestDeps } from "../../src/core/ingest";
import { LocalLedger } from "../../src/core/ledger";
import { DEFAULT_LEDGER_CONFIG } from "../../src/core/ledger-math";
import { DEFAULT_PRICING } from "../../src/core/pricing";
import { DEFAULT_SCHEDULER_CONFIG } from "../../src/core/scheduler";
import { MemoryJobStore, MemoryObjectStore, MemoryVectorStore } from "../../sim/memory";
import { ScriptedModels } from "./fakes";

export const T0 = Date.UTC(2026, 10, 15, 9);

export function manifestOf(name: string, chunks: [number, number][]): ChunkManifest {
  const last = chunks[chunks.length - 1]!;
  return { contentHash: sha256Hex(name), totalSec: last[0] + last[1], chunks: chunks.map(([startSec, durationSec], index) => ({ index, startSec, durationSec })) };
}
export const THREE = (name = "three") => manifestOf(name, [[0, 120], [118, 120], [236, 60]]);
export const minutes = (name: string, n: number) => manifestOf(name, Array.from({ length: Math.ceil((n * 60 - 2) / 118) }, (_, i) => [i * 118, 120] as [number, number]));

export function world(opts: { visibility?: (id: string, writeNo: number) => number | null; processingDelayMs?: number } = {}) {
  const clock = fakeClock(T0);
  const jobs = new MemoryJobStore();
  const objects = new MemoryObjectStore();
  const vectors = new MemoryVectorStore(clock, opts.visibility, { processingDelayMs: opts.processingDelayMs ?? 0 });
  const ledger = new LocalLedger(DEFAULT_LEDGER_CONFIG, clock);
  const models = new ScriptedModels();
  /** Every start requested, including re-issued ones (the real createBatch ignores ids that exist). */
  const started: { instanceId: string; jobId: string; runNo: number }[] = [];
  const enqueued: string[] = [];
  /** Instance statuses a test sets; a started instance is otherwise running, any other id unknown. */
  const statuses = new Map<string, InstanceStatus>();
  const admission: AdmissionDeps = {
    jobs,
    ledger,
    clock,
    scheduler: DEFAULT_SCHEDULER_CONFIG,
    startWorkflows: async (items) => {
      started.push(...items);
    },
    instanceStatus: async (ids) => ids.map((id) => statuses.get(id) ?? (started.some((s) => s.instanceId === id) ? "running" : "unknown")),
    enqueue: async (jobId) => {
      enqueued.push(jobId);
    },
  };
  const deps: IngestDeps = { models, vectors, objects, jobs, ledger, clock, config: DEFAULT_INGEST_CONFIG };
  const submit = (manifest: ChunkManifest, apiKey = "k1", chunkAudio: ChunkAudio[] = declaredAudio(manifest)) =>
    onIngestRequest({ apiKey, manifest, chunkAudio }, { ...admission, pricing: DEFAULT_PRICING, models: DEFAULT_INGEST_CONFIG.models });
  const admitted = async (manifest = THREE()) => {
    const r = await submit(manifest);
    if (!r.ok) throw new Error(r.error);
    const out = await onQueueMessage({ jobId: r.jobId }, admission);
    if (out !== "started") throw new Error(`expected started, got ${out}`);
    return r.jobId;
  };
  return { clock, jobs, objects, vectors, ledger, models, started, enqueued, statuses, admission, deps, submit, admitted };
}
