/** A seeded upload workload: bursty arrivals over several days, long-tailed lengths, uneven tenants, some duplicates. */
import { planChunks, type ChunkManifest } from "../src/core/chunking";
import { DAY_MS } from "../src/core/clock";
import { sha256Hex } from "../src/core/ids";
import type { Rng } from "../src/core/prng";
import { syntheticWords } from "./provider";

export interface Upload {
  atMs: number;
  apiKey: string;
  manifest: ChunkManifest;
  /** True when this upload repeats earlier content (it must dedup to the existing job). */
  duplicate: boolean;
}

export const MAX_MINUTES = 56;

/** Pre-splits a file exactly as the upload CLI does. */
export function manifestFor(contentHash: string, totalSec: number): ChunkManifest {
  return { contentHash, totalSec, chunks: planChunks(totalSec) };
}

export function generateWorkload(rng: Rng, seed: number, startMs: number, days: number): Upload[] {
  const n = rng.int(20, 60);
  const keys = ["tenant-a", "tenant-b", "tenant-c"];
  const pickKey = () => {
    const u = rng.next();
    return u < 0.6 ? keys[0]! : u < 0.9 ? keys[1]! : keys[2]!;
  };
  const uploads: Upload[] = [];
  let made = 0;
  while (made < n) {
    const burstAt = startMs + rng.int(0, days * DAY_MS - 1);
    const size = Math.min(n - made, rng.int(3, 10));
    for (let k = 0; k < size; k++, made++) {
      const atMs = burstAt + rng.int(0, 10 * 60_000);
      const earlier = uploads.filter((u) => !u.duplicate);
      if (earlier.length > 0 && rng.chance(0.1)) {
        // A duplicate is the same key re-uploading a file: deduplication is per key (M5). pickKey() still
        // draws, so every seed keeps the same random stream as before.
        void pickKey();
        const orig = rng.pick(earlier);
        uploads.push({ atMs, apiKey: orig.apiKey, manifest: orig.manifest, duplicate: true });
        continue;
      }
      const u = rng.next();
      const minutes = Math.max(1, Math.ceil(MAX_MINUTES * u * u));
      const totalSec = Math.min(MAX_MINUTES * 60, (minutes - 1) * 60 + rng.int(1, 60));
      uploads.push({ atMs, apiKey: pickKey(), manifest: manifestFor(sha256Hex(`sim-${seed}-${made}`), totalSec), duplicate: false });
    }
  }
  return uploads.sort((a, b) => a.atMs - b.atMs);
}

export interface Question {
  atMs: number;
  apiKey: string;
  question: string;
  mode: "answer" | "retrieve";
  topK: number;
  rerank: boolean;
}

/**
 * Seeded questions (M6): perKeyPerDay a day for each key that uploads, at random times, worded from the
 * key's own earlier uploads. A fifth are retrieve mode; some repeat an earlier question of the key.
 */
export function generateQuestions(rng: Rng, uploads: Upload[], startMs: number, days: number, perKeyPerDay = 40): Question[] {
  const keys = [...new Set(uploads.map((u) => u.apiKey))].sort();
  const out: Question[] = [];
  for (let d = 0; d < days; d++) {
    for (const apiKey of keys) {
      for (let n = 0; n < perKeyPerDay; n++) {
        const atMs = startMs + d * DAY_MS + rng.int(0, DAY_MS - 1);
        const asked = out.filter((q) => q.apiKey === apiKey && q.atMs < atMs);
        let question: string;
        if (asked.length > 0 && rng.chance(0.15)) {
          question = rng.pick(asked).question; // the same question again: its embedding is cached
          if (rng.chance(0.5)) question = `  ${question.toUpperCase()} `; // normalises to the same key
        } else {
          const own = uploads.filter((u) => u.apiKey === apiKey && !u.duplicate && u.atMs < atMs);
          let words = ["w1"];
          if (own.length > 0) {
            const chunk = rng.pick(rng.pick(own).manifest.chunks);
            const all = syntheticWords(chunk).map((w) => w.word.replace(/\.$/, ""));
            const at = rng.int(0, Math.max(0, all.length - 5));
            words = all.slice(at, at + rng.int(2, 5));
          }
          question = `What is said about ${words.join(" ")}?`;
        }
        out.push({ atMs, apiKey, question, mode: rng.chance(0.2) ? "retrieve" : "answer", topK: rng.chance(0.5) ? 5 : rng.int(1, 10), rerank: rng.chance(0.75) });
      }
    }
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}
