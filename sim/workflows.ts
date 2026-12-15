/**
 * Emulates the Cloudflare Workflows semantics the ingest steps depend on: a step's result is
 * checkpointed once it returns; an instance that dies restarts from the beginning and replays
 * checkpointed steps without running them; any error but FatalError retries a step after a delay
 * (as real Workflows retry everything but NonRetryableError); a step
 * result over 1 MiB and more than `stepLimit` steps are errors.
 */
import type { InstanceStatus } from "../src/core/admission";
import { FatalError, StepFailedError, type StepRunner } from "../src/core/ports";
import type { Faults } from "./faults";
import type { SimLoop } from "./loop";

/** The instance died (the isolate was evicted, the machine went away). Never caught by step code. */
export class InstanceCrash extends Error {
  constructor() {
    super("instance crashed");
    this.name = "InstanceCrash";
  }
}

/** An error of the instance itself, not of one step: the instance stops with status "errored". */
class InstanceError extends Error {}

/** The platform ended the instance for good (status "errored"); unlike a crash, it never restarts. */
class InstanceKilled extends Error {}

const MAX_STEP_RESULT_BYTES = 1_048_576;

export interface Instance {
  status: "running" | "complete" | "errored";
  steps: number;
  restarts: number;
  checkpoints: Map<string, string>;
  error?: string;
  /** When the instance stopped for good (complete or errored). */
  endedAtMs?: number;
  /** Ended by the instanceKilled fault, not by its own code. */
  killed?: boolean;
}

export interface WorkflowOptions {
  /** Counts calls per step execution, when given. */
  meter?: { run<T>(label: string, fn: () => Promise<T>): Promise<T> };
  stepRetries: number;
  retryDelayMs: number;
  restartDelayMs: number;
  stepLimit: number;
}

export class WorkflowEmulator {
  readonly instances = new Map<string, Instance>();

  constructor(
    private readonly loop: SimLoop,
    private readonly faults: Faults,
    private readonly opts: WorkflowOptions,
  ) {}

  /** What the Workflows binding reports for an instance id. */
  status(instanceId: string): InstanceStatus {
    return this.instances.get(instanceId)?.status ?? "unknown";
  }

  async create(instanceId: string, body: (step: StepRunner) => Promise<unknown>): Promise<void> {
    if (this.instances.has(instanceId)) return;
    const inst: Instance = { status: "running", steps: 0, restarts: 0, checkpoints: new Map() };
    this.instances.set(instanceId, inst);
    this.start(instanceId, inst, body);
  }

  private start(id: string, inst: Instance, body: (step: StepRunner) => Promise<unknown>): void {
    this.loop.spawn(`wf ${id}${inst.restarts ? ` restart ${inst.restarts}` : ""}`, async () => {
      try {
        await body(this.runner(inst));
        inst.status = "complete";
        inst.endedAtMs = this.loop.nowMs();
      } catch (e) {
        if (e instanceof InstanceCrash) {
          inst.restarts++;
          const delay = this.faults.roll("slowRestart") ? 2 * 3_600_000 + this.faults.delayMs("slowRestartMaxMs") : this.opts.restartDelayMs;
          this.loop.at(this.loop.nowMs() + delay, `wf ${id} scheduled restart`, () => this.start(id, inst, body));
          return;
        }
        inst.status = "errored";
        inst.error = e instanceof Error ? e.message : String(e);
        inst.endedAtMs = this.loop.nowMs();
        if (e instanceof InstanceKilled) inst.killed = true;
      }
    });
  }

  private runner(inst: Instance): StepRunner {
    const { loop, faults, opts } = this;
    return {
      async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
        const saved = inst.checkpoints.get(name);
        if (saved !== undefined) return JSON.parse(saved) as T;
        if (inst.steps >= opts.stepLimit) throw new InstanceError(`step limit of ${opts.stepLimit} exceeded at ${name}`);
        inst.steps++;
        for (let attempt = 0; ; attempt++) {
          let r: T;
          try {
            r = await (opts.meter ? opts.meter.run(`step ${name}`, fn) : fn());
          } catch (e) {
            if (e instanceof InstanceCrash) throw e;
            if (!(e instanceof FatalError) && attempt < opts.stepRetries) {
              await loop.sleep(opts.retryDelayMs);
              continue;
            }
            throw new StepFailedError(name, e instanceof Error ? e.message : String(e));
          }
          const json = JSON.stringify(r ?? null);
          const bytes = Buffer.byteLength(json, "utf8");
          if (bytes > MAX_STEP_RESULT_BYTES) throw new StepFailedError(name, `step result of ${bytes} bytes exceeds 1 MiB`);
          if (faults.roll("crashBeforeCheckpoint")) throw new InstanceCrash();
          if (faults.roll("instanceKilled")) throw new InstanceKilled("killed by the platform");
          inst.checkpoints.set(name, json);
          if (faults.roll("crashAfterCheckpoint")) throw new InstanceCrash();
          return JSON.parse(json) as T;
        }
      },
      async sleepUntil(name: string, atMs: number): Promise<void> {
        if (inst.checkpoints.has(name)) return;
        await loop.sleep(Math.max(0, atMs - loop.nowMs()));
        inst.checkpoints.set(name, "null");
      },
    };
  }
}
