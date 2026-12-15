import { describe, expect, it } from "vitest";
import { MUTATION_FALLBACK_MS, mutationReached, runIngest } from "../../src/core/ingest";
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

  it("mutationReached: only its own mutation id passes; a later processed time passes only after the fallback wait", () => {
    const mine = { mutationId: "b3f7", writtenAtMs: 1_000 };
    const soon = 1_000 + 60_000;
    const late = 1_000 + MUTATION_FALLBACK_MS;
    expect(mutationReached(mine, { mutationId: "b3f7", atMs: 900 }, soon)).toBe(true);
    // M5 review: another job's mutation, queued earlier and processed after this upsert returned, names a
    // later time while this batch may still be unprocessed. That must not pass before the fallback.
    expect(mutationReached(mine, { mutationId: "31d9", atMs: 1_165 }, soon)).toBe(false);
    expect(mutationReached(mine, { mutationId: "31d9", atMs: 1_165 }, late)).toBe(true);
    // a backward read to an earlier time never passes, however long the wait
    expect(mutationReached(mine, { mutationId: "df42", atMs: 999 }, late)).toBe(false);
    expect(mutationReached(mine, { mutationId: null, atMs: null }, late)).toBe(false);
    // a checkpoint from before M5 recorded only a count: nothing to wait for
    expect(mutationReached({ mutationId: null, writtenAtMs: null }, { mutationId: null, atMs: null }, soon)).toBe(true);
  });

  it("verify does not pass on another job's processed mutation until the fallback wait is over", async () => {
    const w = world();
    const id = await w.admitted();
    // The index reports someone else's mutation, processed just after every write: never this batch's id.
    w.vectors.processedUpTo = async () => ({ mutationId: "someone-else", atMs: w.clock.nowMs() });
    const runner = new TestRunner(w.clock);
    const t0 = w.clock.nowMs();
    await runIngest(id, 1, runner, w.deps);
    expect((await w.jobs.get(id))!.state).toBe("ready");
    const upsert = JSON.parse(runner.checkpoints.get("upsert:0")!) as { writtenAtMs: number };
    expect(w.clock.nowMs() - upsert.writtenAtMs).toBeGreaterThanOrEqual(MUTATION_FALLBACK_MS);
    expect(upsert.writtenAtMs).toBeGreaterThanOrEqual(t0);
  });

});
