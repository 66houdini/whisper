/**
 * Emulates a Cloudflare Queue carrying id-only messages, counting billable operations the way the
 * Free plan does: one write per send, one read per delivery (retries included), one delete per ack.
 */
import { utcDay } from "../src/core/clock";
import type { Faults } from "./faults";
import type { SimLoop } from "./loop";

const BASE_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 60_000;
const MAX_RETRIES = 3;

export class QueueEmulator {
  readonly opsByDay = new Map<string, number>();
  delivered = 0;
  deadLettered = 0;

  constructor(
    private readonly loop: SimLoop,
    private readonly faults: Faults,
    private readonly consumer: (msg: { jobId: string }) => Promise<unknown>,
  ) {}

  private op(): void {
    const day = utcDay(this.loop.nowMs());
    this.opsByDay.set(day, (this.opsByDay.get(day) ?? 0) + 1);
  }

  async send(msg: { jobId: string }): Promise<void> {
    this.op(); // write
    const at = this.loop.nowMs() + BASE_DELAY_MS + this.faults.delayMs("queueDelayMaxMs");
    this.loop.at(at, `deliver ${msg.jobId}`, () => this.deliver(msg, 0));
    if (this.faults.roll("queueDuplicate")) {
      const again = at + BASE_DELAY_MS + this.faults.delayMs("queueDelayMaxMs");
      this.loop.at(again, `redeliver ${msg.jobId}`, () => this.deliver(msg, 0));
    }
  }

  private deliver(msg: { jobId: string }, attempt: number): void {
    this.op(); // read
    this.delivered++;
    this.loop.spawn(`consume ${msg.jobId}`, async () => {
      try {
        await this.consumer(msg);
        this.op(); // delete (ack)
      } catch (e) {
        if (attempt + 1 >= MAX_RETRIES) {
          // Dead-lettered. The job is still queued in the job store, so the next reset pass picks it up.
          this.deadLettered++;
          return;
        }
        void e;
        this.loop.at(this.loop.nowMs() + RETRY_DELAY_MS, `retry ${msg.jobId}`, () => this.deliver(msg, attempt + 1));
      }
    });
  }
}
