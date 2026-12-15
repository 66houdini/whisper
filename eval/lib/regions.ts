import { reliableSpans, type AlignedWord } from "./align";

export interface ScoringRegion {
  /** Book-word indices, both inclusive. */
  from: number;
  to: number;
  startSec: number;
  endSec: number;
  bookWords: number;
  matched: number;
}

/**
 * The stretch of book text the recording actually covers: from the first reliable span to the last.
 * Unmatched book words inside it count (they are misreads or errors); outside it they were not read
 * (or belong to the LibriVox preamble), so WER and the matched share are measured over this region.
 */
export function scoringRegion(aligned: readonly AlignedWord[], minRun = 5): ScoringRegion | null {
  const spans = reliableSpans(aligned, minRun);
  if (spans.length === 0) return null;
  const first = spans[0]!;
  const last = spans[spans.length - 1]!;
  const inside = aligned.slice(first.from, last.to + 1);
  return { from: first.from, to: last.to, startSec: first.startSec, endSec: last.endSec, bookWords: inside.length, matched: inside.filter((w) => w.matched).length };
}

/**
 * Reference words for an audio cut [fromSec, toSec): book words from the first matched word starting at
 * or after fromSec through the last matched word ending by toSec, unmatched words between included.
 */
export function segmentReference(aligned: readonly AlignedWord[], fromSec: number, toSec: number): string[] {
  const first = aligned.findIndex((w) => w.matched && w.start! >= fromSec);
  let last = -1;
  aligned.forEach((w, i) => {
    if (w.matched && w.end! <= toSec) last = i;
  });
  if (first < 0 || last < first) return [];
  return aligned.slice(first, last + 1).map((w) => w.word);
}
