import { describe, expect, it } from "vitest";

// src/core must stay free of ambient time, ambient randomness and Cloudflare types,
// because the simulator runs it under a fake clock and a seeded PRNG.
// @ts-expect-error import.meta.glob is provided by Vite at test time, not by the Workers types.
const sources: Record<string, string> = import.meta.glob("../../src/core/**/*.ts", {
  query: "?raw",
  import: "default",
  eager: true,
});

describe("src/core purity", () => {
  it("scans at least one file", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(0);
  });

  for (const [path, text] of Object.entries(sources)) {
    it(`${path} has no ambient time, randomness or Cloudflare imports`, () => {
      expect(text).not.toMatch(/Date\.now|new Date\(\)|performance\.now|Math\.random|crypto\.|cloudflare/);
    });
  }
});
