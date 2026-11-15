/**
 * A discrete-event loop with a simulated clock. Events run in (time, insertion) order. The loop
 * never awaits a callback; after each event it lets every pending microtask run (one macrotask
 * turn), so async code advances until it next waits on the loop. With no real timers or I/O
 * anywhere, the interleaving is a pure function of the seed.
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { utcDay, type Clock } from "../src/core/clock";

interface Event {
  t: number;
  seq: number;
  label: string;
  fn: () => unknown;
}

export class SimLoop implements Clock {
  private now: number;
  private seq = 0;
  private readonly heap: Event[] = [];
  readonly trace: string[] = [];
  readonly errors: Error[] = [];

  constructor(
    startMs: number,
    private readonly traceEnabled = true,
  ) {
    this.now = startMs;
  }

  nowMs(): number {
    return this.now;
  }

  at(ms: number, label: string, fn: () => unknown): void {
    this.push({ t: Math.max(ms, this.now), seq: this.seq++, label, fn });
  }

  /** Starts an async task at the current time; a rejection is recorded, never thrown. */
  spawn(label: string, fn: () => Promise<unknown>): void {
    this.at(this.now, label, () =>
      fn().catch((e: unknown) => {
        this.errors.push(new Error(`${label}: ${e instanceof Error ? e.message : String(e)}`));
      }),
    );
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => this.at(this.now + ms, "wake", resolve));
  }

  get pending(): number {
    return this.heap.length;
  }

  async run(untilMs: number): Promise<void> {
    await nextTurn();
    while (this.heap.length > 0 && this.heap[0]!.t <= untilMs) {
      const e = this.pop();
      this.now = e.t;
      if (this.traceEnabled && e.label !== "wake") this.trace.push(`${utcDay(e.t)}T${new Date(e.t).toISOString().slice(11, 19)} ${e.label}`);
      try {
        const r = e.fn();
        if (r instanceof Promise) r.catch((err: unknown) => this.errors.push(new Error(`${e.label}: ${err instanceof Error ? err.message : String(err)}`)));
      } catch (err) {
        this.errors.push(new Error(`${e.label}: ${err instanceof Error ? err.message : String(err)}`));
      }
      await nextTurn();
    }
    this.now = Math.max(this.now, untilMs);
  }

  // binary heap on (t, seq)
  private less(a: Event, b: Event): boolean {
    return a.t < b.t || (a.t === b.t && a.seq < b.seq);
  }
  private push(e: Event): void {
    const h = this.heap;
    h.push(e);
    for (let i = h.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (!this.less(h[i]!, h[p]!)) break;
      [h[i], h[p]] = [h[p]!, h[i]!];
      i = p;
    }
  }
  private pop(): Event {
    const h = this.heap;
    const top = h[0]!;
    const last = h.pop()!;
    if (h.length > 0) {
      h[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < h.length && this.less(h[l]!, h[m]!)) m = l;
        if (r < h.length && this.less(h[r]!, h[m]!)) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m]!, h[i]!];
        i = m;
      }
    }
    return top;
  }
}
