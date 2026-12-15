import { describe, expect, it } from "vitest";
import type { ChunkManifest } from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";
import { TRANSITIONS, transition, type Job, type JobState } from "../../src/core/job-state";

const STATES: JobState[] = ["queued", "deferred", "running", "ready", "failed", "rejected"];
const manifest: ChunkManifest = { contentHash: sha256Hex("a"), totalSec: 60, chunks: [{ index: 0, startSec: 0, durationSec: 60 }] };
const job = (state: JobState): Job => ({
  id: "j_1",
  contentHash: manifest.contentHash,
  apiKey: "k",
  manifest,
  chunkAudio: [{ sha256: "a".repeat(64), measuredSec: 60 }],
  state,
  runNo: 1,
  estimateMn: 100,
  enqueuedAtMs: 0,
  updatedAtMs: 0,
  eligibleAfterMs: null,
  failure: null,
});

describe("job state machine", () => {
  it("allows exactly the documented transitions", () => {
    expect(TRANSITIONS).toEqual({
      queued: ["running", "deferred", "rejected"],
      deferred: ["running", "deferred", "rejected"],
      running: ["ready", "failed", "deferred"],
      ready: [],
      failed: ["queued"],
      rejected: [],
    });
    for (const from of STATES) {
      for (const to of STATES) {
        const r = transition(job(from), to, { nowMs: 5 });
        expect(r.ok, `${from} -> ${to}`).toBe(TRANSITIONS[from].includes(to));
      }
    }
  });

  it("records time, eligibility and failure, and clears them when they no longer apply", () => {
    const d = transition(job("queued"), "deferred", { nowMs: 5, eligibleAfterMs: 99 });
    expect(d).toMatchObject({ ok: true, job: { state: "deferred", updatedAtMs: 5, eligibleAfterMs: 99 } });
    const f = transition(job("running"), "failed", { nowMs: 6, failure: { step: "embed:0", error: "boom" } });
    expect(f).toMatchObject({ ok: true, job: { state: "failed", failure: { step: "embed:0", error: "boom" } } });
    if (!f.ok) throw new Error("unreachable");
    const r = transition(f.job, "queued", { nowMs: 7 });
    expect(r).toMatchObject({ ok: true, job: { state: "queued", runNo: 2, failure: null, eligibleAfterMs: null } });
    const run = transition(d.ok ? d.job : job("deferred"), "running", { nowMs: 8 });
    expect(run).toMatchObject({ ok: true, job: { eligibleAfterMs: null } });
  });

  it("does not mutate its input", () => {
    const j = Object.freeze(job("queued"));
    expect(() => transition(j, "running", { nowMs: 1 })).not.toThrow();
    expect(j.state).toBe("queued");
  });
});
