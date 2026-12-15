import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import type { CorpusItem } from "../../eval/corpus";

const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];

describe("corpus.json", () => {
  it("three new recordings plus aow, distinct readers, 8–11 minutes each, 30 minutes or more in all, valid hashes and public-domain licences", () => {
    expect(corpus.map((c) => c.id)).toContain("aow");
    const fresh = corpus.filter((c) => c.id !== "aow");
    expect(fresh).toHaveLength(3);
    expect(new Set(corpus.map((c) => c.reader)).size).toBe(corpus.length);
    for (const c of fresh) {
      expect(c.seconds).toBeGreaterThanOrEqual(480);
      expect(c.seconds).toBeLessThanOrEqual(660);
    }
    expect(corpus.reduce((s, c) => s + c.seconds, 0)).toBeGreaterThanOrEqual(1800);
    for (const c of corpus) {
      expect(c.audioSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(c.licence).toMatch(/public domain/i);
      expect(c.audioUrl).toMatch(/^https:\/\/archive\.org\/download\//);
      expect(c.textUrl).toMatch(/^https:\/\/www\.gutenberg\.org\//);
    }
    const aow = corpus.find((c) => c.id === "aow")!;
    expect(aow.jobId).toBe("j_5297e78c770771e9f6281e2d19270df6");
    expect(aow.cut).toEqual({ startSec: 30, durationSec: 120 });
  });

  it("each committed book text is the story section and hashes to its recorded value", async () => {
    const { createHash } = await import("node:crypto");
    for (const c of corpus) {
      const text = readFileSync(`eval/texts/${c.id}.txt`, "utf8");
      expect(text.startsWith(c.textStart)).toBe(true);
      expect(text.includes(c.textEnd)).toBe(false);
      expect(createHash("sha256").update(text).digest("hex")).toBe(c.textSha256);
    }
  });
});
