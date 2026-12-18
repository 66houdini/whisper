import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import type { IngestEntry } from "../../eval/ingest";
import { admitIngest, PRODUCTION_CAP_N } from "../../eval/ingest";
import type { CorpusItem } from "../../eval/corpus";

describe("production ingest guard", () => {
  const entry = (spentN: number, day = "2026-12-16"): IngestEntry => ({ id: "x", jobId: "j", seconds: 1, estimateN: 1, committedBeforeN: 0, committedAfterN: spentN, spentN, readyAfterSec: 1, day });

  it("refuses when open reservations exist, when the item is already ingested, or when the cap would be passed", () => {
    expect(admitIngest([], 500, { openReservations: 0, alreadyIngested: false })).toEqual({ ok: true });
    expect(admitIngest([], 500, { openReservations: 1, alreadyIngested: false }).ok).toBe(false);
    expect(admitIngest([], 500, { openReservations: 0, alreadyIngested: true }).ok).toBe(false);
    expect(admitIngest([entry(1200)], 500, { openReservations: 0, alreadyIngested: false }).ok).toBe(false);
    expect(PRODUCTION_CAP_N).toBe(1600);
  });
});

describe.skipIf(!existsSync("eval/data/ingest.json"))("eval/data/ingest.json", () => {
  it("ingest.json entries are consistent: spentN = after − before, and the total stays under 1,600 N", () => {
    const entries = JSON.parse(readFileSync("eval/data/ingest.json", "utf8")) as IngestEntry[];
    const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];
    for (const e of entries) {
      expect(e.spentN).toBeCloseTo(e.committedAfterN - e.committedBeforeN, 6);
      expect(corpus.find((c) => c.id === e.id)?.jobId).toBe(e.jobId);
    }
    expect(entries.reduce((s, e) => s + e.spentN, 0)).toBeLessThanOrEqual(1600);
  });
});
