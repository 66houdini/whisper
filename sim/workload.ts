/** A seeded upload workload: bursty arrivals over several days, long-tailed lengths, uneven tenants, some duplicates. */
import type { ChunkManifest } from "../src/core/chunking";
import { DAY_MS } from "../src/core/clock";
import { sha256Hex } from "../src/core/ids";
import type { Rng } from "../src/core/prng";

export interface Upload {
  atMs: number;
  apiKey: string;
  manifest: ChunkManifest;
  /** True when this upload repeats earlier content (it must dedup to the existing job). */
  duplicate: boolean;
}

export const CHUNK_SEC = 120;
export const OVERLAP_SEC = 2;
export const MAX_MINUTES = 56;

/** Pre-splits a file the way the CLI will: 120 s chunks, 2 s overlap, a shorter last chunk. */
export function manifestFor(contentHash: string, totalSec: number): ChunkManifest {
  const chunks = [];
  for (let s = 0, i = 0; ; i++) {
    if (totalSec - s <= CHUNK_SEC) {
      chunks.push({ index: i, startSec: s, durationSec: totalSec - s });
      break;
    }
    chunks.push({ index: i, startSec: s, durationSec: CHUNK_SEC });
    s += CHUNK_SEC - OVERLAP_SEC;
  }
  return { contentHash, totalSec, chunks };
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
        uploads.push({ atMs, apiKey: pickKey(), manifest: rng.pick(earlier).manifest, duplicate: true });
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
