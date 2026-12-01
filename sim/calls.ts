/**
 * Counts real Cloudflare binding calls per invocation (a queue delivery, an upload request, a cron
 * run, or one execution of a Workflow step). The Free plan allows 50 per invocation.
 *
 * AsyncLocalStorage only carries the current invocation through async calls; it does not change the
 * order anything runs in, so runs stay deterministic.
 *
 * Not counted, so the real number is somewhat higher than this meter says: queue sends (enqueue);
 * Workflow body code that runs outside step.do (a job load before each step); reading and writing
 * Workflow checkpoints; and, until M5 moves the ledger into a Durable Object, ledger calls inside a
 * step beyond the one counted per method. The user's retry calls are counted inside the sweep cron.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** Ids per Vectorize getByIds call: 20, as measured by the M3 integration run (Vectorize rejects more). */
export const GETBYIDS_BATCH = 20;
/** Vectors per Vectorize upsert call (the binding's documented limit). */
export const UPSERT_BATCH = 1000;

interface Invocation {
  label: string;
  calls: number;
}

export class CallMeter {
  private readonly als = new AsyncLocalStorage<Invocation>();
  worst: { label: string; calls: number } = { label: "", calls: 0 };
  readonly over: { label: string; calls: number }[] = [];

  constructor(private readonly limit: number) {}

  /** Runs `fn` as one invocation and records how many calls it made. */
  async run<T>(label: string, fn: () => Promise<T>): Promise<T> {
    const inv: Invocation = { label, calls: 0 };
    try {
      return await this.als.run(inv, fn);
    } finally {
      if (inv.calls > this.worst.calls) this.worst = { label, calls: inv.calls };
      if (inv.calls > this.limit) this.over.push({ label, calls: inv.calls });
    }
  }

  /** Adds calls to the current invocation; calls outside any invocation (the simulator's own checks) are not counted. */
  add(n = 1): void {
    const inv = this.als.getStore();
    if (inv) inv.calls += n;
  }
}

/** Wraps an object so every method call counts `cost(method, args)` calls. */
export function metered<T extends object>(obj: T, meter: CallMeter, cost: (method: string, args: unknown[]) => number = () => 1): T {
  return new Proxy(obj, {
    get(t, p, r) {
      const v = Reflect.get(t, p, r) as unknown;
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        meter.add(cost(String(p), args));
        return (v as (...a: unknown[]) => unknown).apply(t, args);
      };
    },
  });
}
