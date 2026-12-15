import { describe, expect, it } from "vitest";
import { fakeClock } from "../../src/core/clock";
import type { VectorRecord } from "../../src/core/ports";
import { MemoryVectorStore } from "../../sim/memory";

const rec = (id: string, key: string, values: number[]): VectorRecord => ({ id, values, metadata: { jobId: `j-${key}`, apiKey: key, chunkIndex: 0, startSec: 0, endSec: 1, text: id } });

describe("MemoryVectorStore.query (M6)", () => {
  it("returns only the key's readable vectors, best first, at most topK", async () => {
    const clock = fakeClock(Date.UTC(2026, 11, 15));
    const store = new MemoryVectorStore(clock, (id) => (id === "late" ? 60_000 : 0));
    await store.upsert([rec("a1", "a", [1, 0]), rec("a2", "a", [0.6, 0.8]), rec("a3", "a", [0, 1]), rec("b1", "b", [1, 0]), rec("late", "a", [1, 0])]);
    expect((await store.query({ vector: [1, 0], topK: 2, apiKey: "a" })).map((m) => m.id)).toEqual(["a1", "a2"]);
    const all = await store.query({ vector: [1, 0], topK: 10, apiKey: "a" });
    expect(all.map((m) => m.id)).toEqual(["a1", "a2", "a3"]); // "late" is not readable yet; "b1" is another key
    expect(all[0]!.score).toBeCloseTo(1);
    clock.advance(60_000);
    expect((await store.query({ vector: [1, 0], topK: 10, apiKey: "a" })).map((m) => m.id)).toContain("late");
  });
});
