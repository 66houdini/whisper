import { describe, expect, it } from "vitest";
import { D1EmbeddingCache } from "../../src/adapters/d1-embedding-cache";
import { fakeClock } from "../../src/core/clock";
import { fakeD1 } from "./fakes";

describe("D1EmbeddingCache (M6)", () => {
  it("round-trips a 768-float vector at float32 precision in about 4 KB; keeps the first write; a missing key is null", async () => {
    const db = fakeD1();
    const cache = new D1EmbeddingCache(db, fakeClock(Date.UTC(2026, 11, 15)));
    const v = Array.from({ length: 768 }, (_, i) => Math.sin(i) / 3);
    expect(await cache.get("k")).toBeNull();
    await cache.put("k", v);
    expect(await cache.get("k")).toEqual(Array.from(Float32Array.from(v)));
    const row = await db.prepare("SELECT vector FROM query_embeddings WHERE cache_key = ?").bind("k").first<{ vector: string }>();
    expect(row!.vector.length).toBeLessThan(4_200);
    await cache.put("k", v.map(() => 0));
    expect(await cache.get("k")).toEqual(Array.from(Float32Array.from(v)));
  });
  it("still reads a row stored as a JSON array (before the compact format)", async () => {
    const db = fakeD1();
    await db.prepare("INSERT INTO query_embeddings (cache_key, vector, created_ms) VALUES (?, ?, ?)").bind("old", "[0.5,0.25]", 0).run();
    expect(await new D1EmbeddingCache(db, fakeClock(0)).get("old")).toEqual([0.5, 0.25]);
  });
  it("prune deletes at most `limit` rows older than the cut-off, oldest first, and leaves newer ones", async () => {
    const db = fakeD1();
    const clock = fakeClock(Date.UTC(2026, 11, 10));
    const cache = new D1EmbeddingCache(db, clock);
    for (let i = 0; i < 5; i++) {
      await cache.put(`old${i}`, [i]);
      clock.advance(1);
    }
    clock.advance(3 * 86_400_000);
    await cache.put("new", [9]);
    expect(await cache.prune(Date.UTC(2026, 11, 12), 3)).toBe(3);
    expect(await cache.get("old0")).toBeNull();
    expect(await cache.get("old3")).not.toBeNull();
    expect(await cache.prune(Date.UTC(2026, 11, 12), 100)).toBe(2);
    expect(await cache.get("new")).toEqual([9]);
  });
  it("an unreadable row is a miss, not an error", async () => {
    const db = fakeD1();
    await db.prepare("INSERT INTO query_embeddings (cache_key, vector, created_ms) VALUES (?, ?, ?)").bind("bad", "not json", 0).run();
    expect(await new D1EmbeddingCache(db, fakeClock(0)).get("bad")).toBeNull();
  });
});
