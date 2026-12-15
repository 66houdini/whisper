/** The behaviour every JobStore must have. Run against the in-memory store and the D1 adapter. */
import { describe, expect, it } from "vitest";
import type { ChunkManifest } from "../../src/core/chunking";
import { jobIdFor, sha256Hex } from "../../src/core/ids";
import type { Job, JobState } from "../../src/core/job-state";
import type { JobStore } from "../../src/core/ports";

export function makeJob(name: string, over: Partial<Job> = {}): Job {
  const contentHash = sha256Hex(name);
  const manifest: ChunkManifest = { contentHash, totalSec: 60, chunks: [{ index: 0, startSec: 0, durationSec: 60 }] };
  return {
    id: jobIdFor(over.apiKey ?? "k1", contentHash),
    contentHash,
    apiKey: "k1",
    manifest,
    chunkAudio: [{ sha256: "a".repeat(64), measuredSec: 59.9 }],
    state: "queued",
    runNo: 1,
    estimateMn: 12_345,
    enqueuedAtMs: 1_000,
    updatedAtMs: 1_000,
    eligibleAfterMs: null,
    failure: null,
    ...over,
  };
}

/**
 * `salt` makes every job id unique to this run, so the contract can run against a real, shared database;
 * listings are filtered to the run's own jobs for the same reason.
 */
export function jobStoreContract(name: string, make: () => Promise<JobStore>, salt = ""): void {
  const job = (n: string, over: Partial<Job> = {}) => makeJob(salt + n, over);
  describe(`JobStore contract: ${name}`, () => {
    it("inserts once and reads back the same job, including JSON fields", async () => {
      const s = await make();
      const j = job("a", { failure: { step: "embed:0", error: "boom" }, eligibleAfterMs: 99 });
      expect(await s.insert(j)).toBe(true);
      expect(await s.insert({ ...j, apiKey: "other" })).toBe(false);
      expect(await s.get(j.id)).toEqual(j);
      expect(await s.byContentHash("k1", j.contentHash)).toEqual(j);
      expect(await s.byContentHash("k2", j.contentHash)).toBeNull();
      expect(await s.get("j_missing")).toBeNull();
      expect(await s.byContentHash("k1", sha256Hex("missing"))).toBeNull();
    });

    it("the same file under two keys is two jobs", async () => {
      const s = await make();
      const a = job("same", { apiKey: "k1" });
      const b = job("same", { apiKey: "k2" });
      expect(a.contentHash).toBe(b.contentHash);
      expect(a.id).not.toBe(b.id);
      expect(await s.insert(a)).toBe(true);
      expect(await s.insert(b)).toBe(true);
      expect(await s.byContentHash("k1", a.contentHash)).toEqual(a);
      expect(await s.byContentHash("k2", a.contentHash)).toEqual(b);
    });

    it("put overwrites; putIf writes only when state and run still match", async () => {
      const s = await make();
      const j = job("b");
      await s.insert(j);
      await s.put({ ...j, estimateMn: 1 });
      expect((await s.get(j.id))!.estimateMn).toBe(1);
      expect(await s.putIf({ ...j, state: "running" }, { state: "deferred", runNo: 1 })).toBe(false);
      expect(await s.putIf({ ...j, state: "running" }, { state: "queued", runNo: 2 })).toBe(false);
      expect(await s.putIf({ ...j, state: "running" }, { state: "queued", runNo: 1 })).toBe(true);
      expect((await s.get(j.id))!.state).toBe("running");
      expect(await s.putIf({ ...j, state: "running", runNo: 7 }, { state: "running", runNo: 1 })).toBe(true);
      expect(await s.putIf({ ...j, state: "ready" }, { state: "running", runNo: 1 })).toBe(false);
    });

    it("putIfMany applies each compare-and-set independently and reports results in order", async () => {
      const s = await make();
      const a = job("c1");
      const b = job("c2");
      await s.insert(a);
      await s.insert(b);
      const r = await s.putIfMany([
        { job: { ...a, state: "running" }, expected: { state: "queued", runNo: 1 } },
        { job: { ...b, state: "running" }, expected: { state: "deferred", runNo: 1 } },
        { job: job("c3", { state: "running" }), expected: { state: "queued", runNo: 1 } },
      ]);
      expect(r).toEqual([true, false, false]);
      expect((await s.get(a.id))!.state).toBe("running");
      expect((await s.get(b.id))!.state).toBe("queued");
      expect(await s.putIfMany([])).toEqual([]);
    });

    it("getMany returns the jobs that exist", async () => {
      const s = await make();
      const a = job("d1");
      const b = job("d2");
      await s.insert(a);
      await s.insert(b);
      const got = await s.getMany([b.id, "j_" + "0".repeat(32), a.id]);
      expect(got.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
      expect(await s.getMany([])).toEqual([]);
    });

    it("listByState filters, orders by enqueue time then id, and honours a limit", async () => {
      const s = await make();
      const rows: [string, JobState, number][] = [
        ["e1", "queued", 30],
        ["e2", "deferred", 10],
        ["e3", "queued", 10],
        ["e4", "ready", 5],
        ["e5", "queued", 20],
      ];
      const mine = new Set(rows.map(([n]) => job(n).id));
      for (const [n, state, t] of rows) await s.insert(job(n, { state, enqueuedAtMs: t }));
      const own = (js: Job[]) => js.filter((j) => mine.has(j.id));
      const ids = (js: Job[]) => own(js).map((j) => j.enqueuedAtMs);
      expect(ids(await s.listByState(["queued"]))).toEqual([10, 20, 30]);
      expect(ids(await s.listByState(["queued", "deferred"]))).toEqual([10, 10, 20, 30]);
      // Enqueue times 10 and 10 are the earliest of any job here, so the first two of a limited list are ours.
      const tie = own(await s.listByState(["queued", "deferred"], 2));
      expect(tie.length).toBe(2);
      expect(tie[0]!.id < tie[1]!.id).toBe(true);
      expect(own(await s.listByState(["failed"]))).toEqual([]);
    });

    it("with perKey, a listing also includes each key's oldest jobs beyond the overall limit", async () => {
      const s = await make();
      const rows: [string, string, number][] = [
        ["f1", "ka", 1],
        ["f2", "ka", 2],
        ["f3", "ka", 3],
        ["f4", "kb", 4],
        ["f5", "kb", 5],
      ];
      const mine = new Set(rows.map(([n, apiKey]) => job(n, { apiKey: salt + apiKey }).id));
      for (const [n, apiKey, t] of rows) await s.insert(job(n, { apiKey: salt + apiKey, state: "deferred", enqueuedAtMs: t }));
      const got = (await s.listByState(["deferred"], 2, 1)).filter((j) => mine.has(j.id)).map((j) => j.enqueuedAtMs);
      // overall oldest two (1, 2), plus kb's oldest (4)
      expect(got).toEqual([1, 2, 4]);
    });

    it("attempt numbers count from 1 per job and step, and concurrent calls never repeat or skip", async () => {
      const s = await make();
      expect(await s.nextAttemptNo(salt + "j1", "transcribe:0")).toBe(1);
      expect(await s.nextAttemptNo(salt + "j1", "transcribe:0")).toBe(2);
      expect(await s.nextAttemptNo(salt + "j1", "transcribe:1")).toBe(1);
      expect(await s.nextAttemptNo(salt + "j2", "transcribe:0")).toBe(1);
      const got = await Promise.all(Array.from({ length: 20 }, () => s.nextAttemptNo(salt + "j3", "clean")));
      expect(got.slice().sort((x, y) => x - y)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    });
  });
}
