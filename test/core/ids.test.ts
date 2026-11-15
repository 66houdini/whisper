import { createHash } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CHUNKER_VERSION, attemptIdFor, isContentHash, jobIdFor, sha256Hex, vectorIdFor } from "../../src/core/ids";

const H = sha256Hex("some audio");

describe("sha256Hex", () => {
  it("matches the standard test vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("agrees with node:crypto on arbitrary strings, including multi-byte UTF-8 and block boundaries", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 200 }), fc.string({ unit: "grapheme", maxLength: 80 }), fc.integer({ min: 50, max: 70 }).map((n) => "x".repeat(n))), (s) => {
        expect(sha256Hex(s)).toBe(createHash("sha256").update(s, "utf8").digest("hex"));
      }),
      { numRuns: 300 },
    );
  });
});

describe("ids", () => {
  it("job id is derived from the content hash", () => {
    expect(jobIdFor(H)).toBe(`j_${H.slice(0, 32)}`);
    expect(() => jobIdFor("not-a-hash")).toThrow();
    expect(isContentHash(H)).toBe(true);
    expect(isContentHash(H.toUpperCase())).toBe(false);
  });

  it("vector id is stable, fits Vectorize's 64-byte limit, and changes with index or chunker version", () => {
    const id = vectorIdFor(H, CHUNKER_VERSION, 0);
    expect(id).toBe(vectorIdFor(H, CHUNKER_VERSION, 0));
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(new TextEncoder().encode(id).length).toBeLessThanOrEqual(64);
    expect(vectorIdFor(H, CHUNKER_VERSION, 1)).not.toBe(id);
    expect(vectorIdFor(H, "v2", 0)).not.toBe(id);
    expect(vectorIdFor(sha256Hex("other"), CHUNKER_VERSION, 0)).not.toBe(id);
  });

  it("attempt id names the job, step and attempt number", () => {
    expect(attemptIdFor("j_1", "transcribe:3", 2)).toBe("j_1:transcribe:3:2");
  });
});
