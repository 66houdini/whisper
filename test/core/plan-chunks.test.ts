import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MAX_CHUNKS, planChunks, validateManifest } from "../../src/core/chunking";
import { sha256Hex } from "../../src/core/ids";

describe("planChunks", () => {
  it("cuts 120 s chunks with a 2 s overlap and a shorter last chunk", () => {
    expect(planChunks(266)).toEqual([
      { index: 0, startSec: 0, durationSec: 120 },
      { index: 1, startSec: 118, durationSec: 120 },
      { index: 2, startSec: 236, durationSec: 30 },
    ]);
    expect(planChunks(45)).toEqual([{ index: 0, startSec: 0, durationSec: 45 }]);
  });

  it("always produces a manifest the server accepts, for any length up to the chunk cap", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 4_000 * 100 }).map((x) => x / 100), (totalSec) => {
        const chunks = planChunks(totalSec);
        if (chunks.length > MAX_CHUNKS) return; // too long to upload: the server rejects it with a clear error
        expect(validateManifest({ contentHash: sha256Hex("x"), totalSec, chunks })).toEqual({ ok: true });
      }),
      { numRuns: 500 },
    );
  });

  it("a 56-minute file fits in the chunk cap", () => {
    expect(planChunks(56 * 60).length).toBeLessThanOrEqual(MAX_CHUNKS);
  });
});
