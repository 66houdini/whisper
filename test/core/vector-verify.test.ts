import { describe, expect, it } from "vitest";
import { mutationReached, runIngest } from "../../src/core/ingest";
import { TestRunner } from "./fakes";
import { world } from "./world";

describe("verify against Vectorize's processed mutation (M5)", () => {
  it("verify waits until the batch's mutation is processed, even when every vector already reads back", async () => {
    const w = world({ processingDelayMs: 20 * 60_000 });
    const id = await w.admitted();
    const runner = new TestRunner(w.clock);
    await runIngest(id, 1, runner, w.deps);
    expect((await w.jobs.get(id))!.state).toBe("ready");
    // Retries every 5 minutes: at least four refusals before a 20-minute lag is over.
    expect(runner.ran.filter((n) => n === "verify:0").length).toBeGreaterThanOrEqual(5);
    expect(JSON.parse(runner.checkpoints.get("upsert:0")!)).toMatchObject({ mutationId: expect.any(String), writtenAtMs: expect.any(Number) });
  });

  it("with no lag, verify passes on its first attempt", async () => {
    const w = world();
    const id = await w.admitted();
    const runner = new TestRunner(w.clock);
    await runIngest(id, 1, runner, w.deps);
    expect(runner.ran.filter((n) => n === "verify:0").length).toBe(1);
  });

  it("mutationReached: the same id, or a processed time at or after the write returned; an older read never passes", () => {
    const mine = { mutationId: "b3f7", writtenAtMs: 1_000 };
    expect(mutationReached(mine, { mutationId: "b3f7", atMs: 900 })).toBe(true);
    expect(mutationReached(mine, { mutationId: "31d9", atMs: 1_000 })).toBe(true);
    expect(mutationReached(mine, { mutationId: "31d9", atMs: 1_165 })).toBe(true);
    // a read that went backwards to an earlier mutation
    expect(mutationReached(mine, { mutationId: "df42", atMs: 999 })).toBe(false);
    expect(mutationReached(mine, { mutationId: null, atMs: null })).toBe(false);
    // a checkpoint from before M5 recorded only a count: nothing to wait for
    expect(mutationReached({ mutationId: null, writtenAtMs: null }, { mutationId: null, atMs: null })).toBe(true);
  });
});
