import type { Word } from "../../src/core/chunking";
import { normaliseWords } from "./normalise";

export interface AlignedWord {
  word: string;
  start: number | null;
  end: number | null;
  matched: boolean;
}

/**
 * Give each (normalised) book word the time of the spoken word it matches. Spoken words are normalised
 * the same way; a spoken word that becomes several tokens ("25") gives each its own time. The alignment
 * is a longest common subsequence, so a skipped or inserted passage leaves words unmatched and matched
 * times keep their spoken order.
 */
export function alignWords(book: readonly string[], spoken: readonly Word[]): AlignedWord[] {
  const toks = spoken.flatMap((w) => normaliseWords(w.word).map((t) => ({ t, start: w.start, end: w.end })));
  const n = book.length;
  const m = toks.length;
  const w = m + 1;
  const L = new Uint32Array((n + 1) * w);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      L[i * w + j] = book[i - 1] === toks[j - 1]!.t ? L[(i - 1) * w + j - 1]! + 1 : Math.max(L[(i - 1) * w + j]!, L[i * w + j - 1]!);
    }
  }
  const out: AlignedWord[] = book.map((word) => ({ word, start: null, end: null, matched: false }));
  let i = n, j = m;
  while (i > 0 && j > 0) {
    if (book[i - 1] === toks[j - 1]!.t && L[i * w + j] === L[(i - 1) * w + j - 1]! + 1) {
      out[i - 1] = { word: book[i - 1]!, start: toks[j - 1]!.start, end: toks[j - 1]!.end, matched: true };
      i--; j--;
    } else if (L[(i - 1) * w + j]! >= L[i * w + j - 1]!) i--;
    else j--;
  }
  return out;
}

export interface ReliableSpan {
  /** Book-word indices, both inclusive. */
  from: number;
  to: number;
  startSec: number;
  endSec: number;
}

/** Runs of at least minRun consecutive matched book words: where the alignment can be trusted. */
export function reliableSpans(aligned: readonly AlignedWord[], minRun = 5): ReliableSpan[] {
  const spans: ReliableSpan[] = [];
  let from = -1;
  const close = (to: number) => {
    if (from >= 0 && to - from + 1 >= minRun) spans.push({ from, to, startSec: aligned[from]!.start!, endSec: aligned[to]!.end! });
    from = -1;
  };
  aligned.forEach((a, i) => {
    if (a.matched) {
      if (from < 0) from = i;
    } else close(i - 1);
  });
  close(aligned.length - 1);
  return spans;
}
