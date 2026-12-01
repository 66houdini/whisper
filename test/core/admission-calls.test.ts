/** Admission must stay within the Free plan's 50 calls per invocation however many jobs are waiting. */
import { describe, expect, it } from "vitest";
import { PASS_PAGE, onQueueMessage, onSweep, type AdmissionDeps } from "../../src/core/admission";
import { reservationIdFor } from "../../src/core/ingest";
import type { Job } from "../../src/core/job-state";
import { THREE, world } from "./world";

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
