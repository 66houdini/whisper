/** Admission must stay within the Free plan's 50 calls per invocation however many jobs are waiting. */
import { describe, expect, it } from "vitest";
import { PASS_PAGE, SWEEP_PERIOD_MS, onQueueMessage, onReset, onSweep, type AdmissionDeps, instanceIdFor } from "../../src/core/admission";

import { reservationIdFor } from "../../src/core/ingest";
import type { Job } from "../../src/core/job-state";
import { THREE, minutes, world } from "./world";

function counting<T extends object>(obj: T, counter: { n: number }): T {
  return new Proxy(obj, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      return typeof v === "function"
        ? (...a: unknown[]) => {
            counter.n++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          }
        : v;
    },
  });
}

function counted(w: ReturnType<typeof world>) {
  const c = { n: 0 };
  const deps: AdmissionDeps = {
    ...w.admission,
    jobs: counting(w.jobs, c),
    ledger: counting(w.ledger, c),
    startWorkflows: async (items) => {
      c.n++;
      return w.admission.startWorkflows(items);
    },
    instanceStatus: async (ids) => {
      c.n++;
      return w.admission.instanceStatus(ids);
    },
    enqueue: async (id) => {
      c.n++;
      return w.admission.enqueue(id);
    },
  };
  return { c, deps };
}

async function submitMany(w: ReturnType<typeof world>, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    w.clock.advance(1_000);
    const r = await w.submit(THREE(`job-${i}`), `k${i % 4}`);
    if (!r.ok) throw new Error(r.error);
    ids.push(r.jobId);
  }
  return ids;
}

describe("constant-call admission", () => {
  it("one queue delivery with 200 jobs waiting makes at most 10 calls, considers only the first page, and asks for one follow-up", async () => {
    const w = world();
    const ids = await submitMany(w, 200);
    const { c, deps } = counted(w);
    const enqueuedBefore = w.enqueued.length;
    await onQueueMessage({ jobId: ids[0]! }, deps);
    expect(c.n).toBeLessThanOrEqual(10);
    const firstPage = new Set(ids.slice(0, PASS_PAGE));
    expect(w.started.length).toBeGreaterThan(0);
    for (const s of w.started) expect(firstPage.has(s.jobId)).toBe(true);
    expect(w.enqueued.length - enqueuedBefore).toBe(1);
  });

  it("draining follow-ups eventually considers every job, starting none twice and losing none", async () => {
    const w = world();
    const ids = await submitMany(w, 200);
    const { deps } = counted(w);
    let cursor = w.enqueued.length;
    await onQueueMessage({ jobId: ids[0]! }, deps);
    for (let i = 0; i < 100 && cursor < w.enqueued.length; i++) await onQueueMessage({ jobId: w.enqueued[cursor++]! }, deps);
    const states = await Promise.all(ids.map(async (id) => (await w.jobs.get(id))!.state));
    expect(states.filter((s) => s === "queued")).toEqual([]);
    expect(states.every((s) => s === "running" || s === "deferred" || s === "rejected")).toBe(true);
    const instances = w.started.map((s) => s.instanceId);
    expect(new Set(instances).size).toBe(instances.length);
    expect(states.filter((s) => s === "running").length).toBe(instances.length);
  });

  it("the sweep with 200 finished jobs and 3 leftover holds makes at most 10 calls and releases exactly those 3", async () => {
    const w = world();
    const ids = await submitMany(w, 200);
    const leftovers: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const job = (await w.jobs.get(ids[i]!))!;
      if (i < 3 || i === 10) {
        await w.ledger.reserve({ id: reservationIdFor(job), pool: "ingest", apiKey: job.apiKey, amountMn: 1_000 });
        if (i < 3) leftovers.push(reservationIdFor(job));
      }
      const state: Job["state"] = i === 10 ? "running" : "ready";
      await w.jobs.put({ ...job, state });
    }
    const { c, deps } = counted(w);
    const out = await onSweep(deps);
    expect(c.n).toBeLessThanOrEqual(10);
    expect(out.released.sort()).toEqual(leftovers.sort());
    const running = (await w.jobs.get(ids[10]!))!;
    expect(await w.ledger.reservationStatus(reservationIdFor(running))).toBe("open");
  });
});

describe("sweep and ended instances (M5)", () => {
  it("sweep: 20 ended instances in one page stay under the call budget", async () => {
    const w = world();
    const ids = await submitMany(w, 20);
    for (const id of ids) {
      const j = (await w.jobs.get(id))!;
      await w.ledger.reserve({ id: reservationIdFor(j), pool: "ingest", apiKey: j.apiKey, amountMn: 1_000 });
      await w.jobs.put({ ...j, state: "running" });
      w.statuses.set(instanceIdFor(j), "errored");
    }
    const { c, deps } = counted(w);
    const out = await onSweep(deps);
    expect(c.n).toBeLessThanOrEqual(10);
    expect(out.ended.sort()).toEqual(ids.slice().sort());
    expect(out.released.length).toBe(20);
    for (const id of ids) expect((await w.jobs.get(id))!.state).toBe("failed");
  });
});

describe("windows never hide work (M3 review)", () => {
  it("a fitting job on one key is considered even when another key has 25 older deferred jobs stuck on its quota", async () => {
    const w = world();
    // Key A has used its whole quota today, so its 25 old, big jobs are deferred on key quota.
    await w.ledger.reserve({ id: "a-hold", pool: "ingest", apiKey: "ka", amountMn: 3_850_000 });
    for (let i = 0; i < 25; i++) {
      w.clock.advance(1_000);
      const r = await w.submit(minutes(`a-${i}`, 50), "ka");
      if (!r.ok) throw new Error(r.error);
      const j = (await w.jobs.get(r.jobId))!;
      await w.jobs.put({ ...j, state: "deferred" });
    }
    w.clock.advance(1_000);
    const b = await w.submit(minutes("b", 10), "kb");
    if (!b.ok) throw new Error(b.error);
    await w.jobs.put({ ...(await w.jobs.get(b.jobId))!, state: "deferred" });
    const out = await onReset(w.admission);
    expect(out.started).toContain(b.jobId);
  });

  it("over a few sweeps, every running job's start is re-issued and a leaked hold beyond the first 20 is released", async () => {
    const w = world();
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      w.clock.advance(1_000);
      const r = await w.submit(THREE(`run-${i}`), `k${i % 4}`);
      if (!r.ok) throw new Error(r.error);
      ids.push(r.jobId);
      const j = (await w.jobs.get(r.jobId))!;
      await w.ledger.reserve({ id: reservationIdFor(j), pool: "ingest", apiKey: j.apiKey, amountMn: 1_000 });
      await w.jobs.put({ ...j, state: "running" });
    }
    const done = await w.submit(THREE("finished"), "k9");
    if (!done.ok) throw new Error(done.error);
    const dj = (await w.jobs.get(done.jobId))!;
    await w.ledger.reserve({ id: reservationIdFor(dj), pool: "ingest", apiKey: dj.apiKey, amountMn: 1_000 });
    await w.jobs.put({ ...dj, state: "ready" });

    const restarted = new Set<string>();
    const released: string[] = [];
    for (let k = 0; k < 4; k++) {
      w.clock.advance(SWEEP_PERIOD_MS);
      const out = await onSweep(w.admission);
      out.restarted.forEach((x) => restarted.add(x));
      released.push(...out.released);
    }
    expect([...restarted].sort()).toEqual(ids.slice().sort());
    expect(released).toEqual([reservationIdFor(dj)]);
  });

  it("the follow-up for the next page is sent before the pass writes, so a crash mid-pass cannot lose it", async () => {
    const w = world();
    await submitMany(w, 30);
    const order: string[] = [];
    const deps: AdmissionDeps = {
      ...w.admission,
      jobs: { ...w.jobs, get: w.jobs.get.bind(w.jobs), getMany: w.jobs.getMany.bind(w.jobs), listByState: w.jobs.listByState.bind(w.jobs), insert: w.jobs.insert.bind(w.jobs), byContentHash: w.jobs.byContentHash.bind(w.jobs), nextAttemptNo: w.jobs.nextAttemptNo.bind(w.jobs), put: w.jobs.put.bind(w.jobs), putIf: w.jobs.putIf.bind(w.jobs), putIfMany: async (items) => { order.push("write"); throw new Error("consumer crashed"); void items; } },
      enqueue: async (id) => { order.push("enqueue"); return w.admission.enqueue(id); },
    };
    await expect(onReset(deps)).rejects.toThrow("consumer crashed");
    expect(order).toEqual(["enqueue", "write"]);
  });
});
