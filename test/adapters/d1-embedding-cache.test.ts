import { describe, expect, it } from "vitest";
import { D1EmbeddingCache } from "../../src/adapters/d1-embedding-cache";
import { fakeClock } from "../../src/core/clock";
import { fakeD1 } from "./fakes";

describe("D1EmbeddingCache (M6)", () => {
  it("round-trips a 768-float vector exactly; keeps the first write; a missing key is null", async () => {
    const cache = new D1EmbeddingCache(fakeD1(), fakeClock(Date.UTC(2026, 11, 15)));
    const v = Array.from({ length: 768 }, (_, i) => Math.sin(i) / 3);
    expect(await cache.get("k")).toBeNull();
    await cache.put("k", v);
    expect(await cache.get("k")).toEqual(v);
    await cache.put("k", v.map(() => 0));
    expect(await cache.get("k")).toEqual(v);
  });
  it("an unreadable row is a miss, not an error", async () => {
    const db = fakeD1();
    await db.prepare("INSERT INTO query_embeddings (cache_key, vector, created_ms) VALUES (?, ?, ?)").bind("bad", "not json", 0).run();
    expect(await new D1EmbeddingCache(db, fakeClock(0)).get("bad")).toBeNull();
  });
});
