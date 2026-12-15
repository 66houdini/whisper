/** Crash and replay windows found by the M2 review (C1, C2) and the safety nets added for them. */
import { describe, expect, it } from "vitest";
import { instanceIdFor, onQueueMessage, onReset, onRetry, onSweep, type InstanceStatus } from "../../src/core/admission";
import { reservationIdFor, runIngest } from "../../src/core/ingest";
import { askReservationId } from "../../src/core/ask";
import type { Job } from "../../src/core/job-state";
import { Crash, TestRunner } from "./fakes";
import { THREE, minutes, world } from "./world";

const once = <A extends unknown[], R>(f: (...a: A) => Promise<R>, failOn: () => boolean) => {
  let fired = false;
  return async (...a: A): Promise<R> => {
    if (!fired && failOn()) {
      fired = true;
      throw new Error("consumer crashed");
    }
    return f(...a);
  };
};

describe("admission crash windows (review C1)", () => {
  it("a crash after reserving but before marking the job running: redelivery resumes it instead of deferring it behind its own hold", async () => {
    const w = world();
    const r = await w.submit(minutes("big", 45)); // estimate above half the key quota
    if (!r.ok) throw new Error(r.error);
    const j = w.jobs;
    w.admission.jobs = { get: j.get.bind(j), getMany: j.getMany.bind(j), listByState: j.listByState.bind(j), insert: j.insert.bind(j), byContentHash: j.byContentHash.bind(j), nextAttemptNo: j.nextAttemptNo.bind(j), put: j.put.bind(j), putIf: j.putIf.bind(j), putIfMany: once(j.putIfMany.bind(j), () => true) };
    await expect(onQueueMessage({ jobId: r.jobId }, w.admission)).rejects.toThrow("consumer crashed");
    const job = (await w.jobs.get(r.jobId))!;
    expect(job.state).toBe("queued");
    expect(await w.ledger.reservationStatus(reservationIdFor(job))).toBe("open");
    expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("started");
    expect((await w.jobs.get(r.jobId))!.state).toBe("running");
    expect(w.started.map((s) => s.jobId)).toEqual([r.jobId]);
  });

  it("a crash after marking running but before starting the workflow: redelivery and the sweep both re-issue the start", async () => {
    const w = world();
    const r = await w.submit(THREE());
    if (!r.ok) throw new Error(r.error);
    const realStart = w.admission.startWorkflows;
    w.admission.startWorkflows = once(realStart, () => true);
    await expect(onQueueMessage({ jobId: r.jobId }, w.admission)).rejects.toThrow("consumer crashed");
    expect((await w.jobs.get(r.jobId))!.state).toBe("running");
    expect(w.started).toEqual([]);
    // Even with no redelivery, the sweep finds no such instance and re-issues the start (idempotent).
    expect((await onSweep(w.admission)).restarted).toEqual([r.jobId]);
    expect(w.started.length).toBe(1);
    expect(await onQueueMessage({ jobId: r.jobId }, w.admission)).toBe("started");
    expect(w.started.map((s) => s.instanceId)).toEqual([instanceIdFor((await w.jobs.get(r.jobId))!), instanceIdFor((await w.jobs.get(r.jobId))!)]);
    // Once the instance exists, the sweep leaves it alone.
    expect(await onSweep(w.admission)).toEqual({ restarted: [], released: [], ended: [] });
  });

  it("a stale pass cannot overwrite a newer state: writes are compare-and-set on state and run", async () => {
    const w = world();
    const jobId = await w.admitted();
    const job = (await w.jobs.get(jobId))!;
    const stale: Job = { ...job, state: "deferred" };
    expect(await w.jobs.putIf(stale, { state: "queued", runNo: 1 })).toBe(false);
    expect((await w.jobs.get(jobId))!.state).toBe("running");
  });
});

describe("run identity is fixed per instance (review C2)", () => {
  it("a replayed run-1 instance after a manual retry releases run 1's hold, not run 2's, and does not finish the job", async () => {
    // Run 1's vectors never become visible on first write, so run 1 fails at verify.
    const w = world({ visibility: (_id, writeNo) => (writeNo === 1 ? null : 0) });
    const jobId = await w.admitted();
    const run1 = new TestRunner(w.clock, { retries: 2, retryDelayMs: 60_000 }, new Set(["release"]));
    await expect(runIngest(jobId, 1, run1, w.deps)).rejects.toBeInstanceOf(Crash); // evicted before release
    expect((await w.jobs.get(jobId))!.state).toBe("failed");

    expect(await onRetry({ jobId }, w.admission)).toEqual({ ok: true });
    expect(await onQueueMessage({ jobId }, w.admission)).toBe("started");
    const job2 = (await w.jobs.get(jobId))!;
    expect(job2.runNo).toBe(2);
    expect(await w.ledger.reservationStatus(reservationIdFor(job2))).toBe("open");

    // Instance 1 comes back and replays from its checkpoints.
    const out1 = await runIngest(jobId, 1, run1, w.deps);
    expect(out1.kind).toBe("failed");
    expect(await w.ledger.reservationStatus(reservationIdFor({ id: jobId, runNo: 1 }))).toBe("released");
    expect(await w.ledger.reservationStatus(reservationIdFor(job2))).toBe("open");
    expect((await w.jobs.get(jobId))!).toMatchObject({ state: "running", runNo: 2 });

    // Run 2 then finishes on its own reservation, reusing stored outputs.
    const calls = w.models.calls.length;
    expect((await runIngest(jobId, 2, new TestRunner(w.clock), w.deps)).kind).toBe("ready");
    expect(w.models.calls.length).toBe(calls);
    expect(await w.ledger.reservationStatus(reservationIdFor(job2))).toBe("released");
  });

  it("an old instance that reaches finalize after the job moved to a new run does not mark it ready", async () => {
    const w = world();
    const jobId = await w.admitted();
    const run1 = new TestRunner(w.clock, undefined, new Set(["finalize"]));
    await expect(runIngest(jobId, 1, run1, w.deps)).rejects.toBeInstanceOf(Crash);
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, runNo: 2 }); // meanwhile the job moved on to run 2
    await runIngest(jobId, 1, run1, w.deps);
    expect((await w.jobs.get(jobId))!).toMatchObject({ state: "running", runNo: 2 });
  });

  it("an instance for an older run does nothing when the job has moved on", async () => {
    const w = world();
    const jobId = await w.admitted();
    const job = (await w.jobs.get(jobId))!;
    await w.jobs.put({ ...job, runNo: 2 });
    expect(await runIngest(jobId, 1, new TestRunner(w.clock), w.deps)).toEqual({ kind: "skipped", state: "running" });
    expect(w.models.calls).toEqual([]);
  });
});

describe("holds are never left open on finished jobs", () => {
  it("a release that cannot finish after the job is ready leaves it ready; the sweep releases the hold later", async () => {
    const w = world();
    const jobId = await w.admitted();
    w.models.failNext("embed", "transient", "unknown"); // leaves an open attempt until the timeout
    const out = await runIngest(jobId, 1, new TestRunner(w.clock, { retries: 1, retryDelayMs: 60_000 }), w.deps);
    expect(out.kind).toBe("ready");
    const job = (await w.jobs.get(jobId))!;
    expect(job.state).toBe("ready");
    expect(await w.ledger.reservationStatus(reservationIdFor(job))).toBe("open");
    w.clock.advance(16 * 60_000);
    expect((await onSweep(w.admission)).released).toEqual([reservationIdFor(job)]);
    expect(await w.ledger.reservationStatus(reservationIdFor(job))).toBe("released");
  });

  it("a deferred job that already holds a reservation is resumed at the reset, not re-reserved", async () => {
    const w = world();
    const r = await w.submit(THREE());
    if (!r.ok) throw new Error(r.error);
    const job = (await w.jobs.get(r.jobId))!;
    await w.ledger.reserve({ id: reservationIdFor(job), pool: "ingest", apiKey: job.apiKey, amountMn: job.estimateMn });
    await w.jobs.put({ ...job, state: "deferred" });
    expect((await onReset(w.admission)).started).toEqual([r.jobId]);
    expect(w.started.length).toBe(1);
  });
});

describe("Workflows the platform ended (M5)", () => {
  const ENDED: [InstanceStatus, string][] = [
    ["errored", "instance errored"],
    ["terminated", "instance terminated"],
    ["complete", "instance complete without finalising"],
  ];
  for (const [status, error] of ENDED) {
    it(`a running job whose instance is ${status} fails at "workflow", its hold is released, and a retry starts run 2`, async () => {
      const w = world();
      const id = await w.admitted();
      const job = (await w.jobs.get(id))!;
      w.statuses.set(instanceIdFor(job), status);
      const first = await onSweep(w.admission);
      expect(first.ended).toEqual([id]);
      expect(first.restarted).toEqual([]);
      const failed = (await w.jobs.get(id))!;
      expect(failed).toMatchObject({ state: "failed", runNo: 1, failure: { step: "workflow", error } });
      await onSweep(w.admission);
      expect(await w.ledger.reservationStatus(reservationIdFor(job))).toBe("released");
      expect(await onRetry({ jobId: id }, w.admission)).toEqual({ ok: true });
      expect(await onQueueMessage({ jobId: id }, w.admission)).toBe("started");
      expect((await w.jobs.get(id))!).toMatchObject({ state: "running", runNo: 2 });
      expect(w.started.map((x) => x.instanceId)).toEqual([instanceIdFor(job), instanceIdFor({ id, runNo: 2 })]);
    });
  }

  it("an unknown instance is started again; running, waiting and queued ones are left alone", async () => {
    for (const status of ["running", "waiting", "queued", "paused", "waitingForPause"] as InstanceStatus[]) {
      const w = world();
      const id = await w.admitted();
      w.statuses.set(instanceIdFor((await w.jobs.get(id))!), status);
      expect(await onSweep(w.admission), status).toEqual({ restarted: [], released: [], ended: [] });
      expect((await w.jobs.get(id))!.state).toBe("running");
      expect(w.started.length).toBe(1);
    }
    const w = world();
    const id = await w.admitted();
    w.statuses.set(instanceIdFor((await w.jobs.get(id))!), "unknown");
    expect(await onSweep(w.admission)).toEqual({ restarted: [id], released: [], ended: [] });
    expect((await w.jobs.get(id))!.state).toBe("running");
    expect(w.started.length).toBe(2);
  });
});

describe("abandoned questions (M6)", () => {
  it("sweep: releases a question abandoned past the stale time, and leaves a fresh one", async () => {
    const w = world();
    const oldId = askReservationId("k1", w.clock.nowMs(), "old");
    await w.ledger.reserve({ id: oldId, pool: "query", apiKey: "k1", amountMn: 5_000 });
    await w.ledger.beginAttempt({ attemptId: `${oldId}:answer`, reservationId: oldId, model: "m", step: "answer", attemptNo: 1, estimateMn: 4_000 });
    w.clock.advance(20 * 60_000); // the old question has been in flight 20 minutes
    const newId = askReservationId("k1", w.clock.nowMs(), "new");
    await w.ledger.reserve({ id: newId, pool: "query", apiKey: "k1", amountMn: 5_000 });
    w.clock.advance(60_000 + 1);
    const out = await onSweep(w.admission);
    expect(out.released).toEqual([oldId]);
    expect(await w.ledger.reservationStatus(oldId)).toBe("released");
    expect(await w.ledger.reservationStatus(newId)).toBe("open");
    const s = await w.ledger.snapshot();
    expect(s.attempts[`${oldId}:answer`]).toMatchObject({ status: "presumed", chargedMn: 4_000 }); // the lost answer is presumed billed
  });
});
