import { describe, expect, it } from "vitest";
import { onQueueMessage } from "../../src/core/admission";
import { DURATION_TOLERANCE_SEC, checkMeasured, declaredAudio } from "../../src/core/chunking";
import { runIngest } from "../../src/core/ingest";
import { DEFAULT_PRICING, costMn, estimateJobMn } from "../../src/core/pricing";
import { DEFAULT_INGEST_CONFIG } from "../../src/core/ingest";
import { THREE, world } from "./world";
import { TestRunner } from "./fakes";

describe("measured durations", () => {
  it("checkMeasured refuses a chunk 0.3 s off and accepts 0.2 s", () => {
    const m = THREE();
    const audio = (drift: number) => m.chunks.map((c, i) => ({ sha256: String(i).repeat(64).slice(0, 64), measuredSec: c.durationSec + (i === 1 ? drift : 0) }));
    expect(DURATION_TOLERANCE_SEC).toBe(0.25);
    expect(checkMeasured(m, audio(0.2))).toEqual({ ok: true });
    const bad = checkMeasured(m, audio(0.3));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.measured).toEqual([120, 120.3, 60]);
    expect(checkMeasured(m, audio(-0.3)).ok).toBe(false);
    expect(checkMeasured(m, audio(0).slice(0, 2)).ok).toBe(false); // one entry per chunk
  });

  it("the job's estimate is the cost of the measured seconds, not the declared ones", async () => {
    const w = world();
    const m = THREE();
    const audio = declaredAudio(m).map((a) => ({ ...a, measuredSec: a.measuredSec - 0.2 }));
    const r = await w.submit(m, "k1", audio);
    if (!r.ok) throw new Error(r.error);
    const job = (await w.jobs.get(r.jobId))!;
    const { models } = DEFAULT_INGEST_CONFIG;
    const est = (secs: number[]) => estimateJobMn(DEFAULT_PRICING, { chunkSeconds: secs, transcribeModel: models.transcribe, llmModel: models.llm, embedModel: models.embed }).totalMn;
    expect(job.estimateMn).toBe(est(audio.map((a) => a.measuredSec)));
    expect(job.estimateMn).not.toBe(est(m.chunks.map((c) => c.durationSec)));
    expect(job.chunkAudio).toEqual(audio);
  });

  it("refuses ingestion when declared and measured lengths disagree", async () => {
    const w = world();
    const m = THREE();
    const audio = declaredAudio(m).map((a, i) => (i === 2 ? { ...a, measuredSec: a.measuredSec + 5 } : a));
    const r = await w.submit(m, "k1", audio);
    expect(r).toMatchObject({ ok: false });
    expect(w.jobs.all()).toEqual([]);
  });

  it("each transcribe attempt is estimated from measuredSec and passes the pinned checksum to the model client", async () => {
    const w = world();
    const m = THREE();
    const audio = declaredAudio(m).map((a) => ({ ...a, measuredSec: a.measuredSec - 0.2 }));
    const r = await w.submit(m, "k1", audio);
    if (!r.ok) throw new Error(r.error);
    expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("started");
    await runIngest(r.jobId, 1, new TestRunner(w.clock), w.deps);
    const snap = await w.ledger.snapshot();
    const transcribes = Object.values(snap.attempts).filter((a) => a.step.startsWith("transcribe:")).sort((a, b) => a.step.localeCompare(b.step));
    expect(transcribes.map((a) => a.estimateMn)).toEqual(audio.map((a) => costMn(DEFAULT_PRICING, DEFAULT_INGEST_CONFIG.models.transcribe, { kind: "audio", seconds: a.measuredSec })));
    expect(w.models.transcribeRequests.map((q) => [q.audioSha256, q.measuredSec])).toEqual(audio.map((a) => [a.sha256, a.measuredSec]));
  });
});
