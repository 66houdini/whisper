export interface WerResult {
  wer: number;
  substitutions: number;
  deletions: number;
  insertions: number;
  refWords: number;
}

/**
 * Word error rate, (S + D + I) / reference words, by Levenshtein over words. Among alignments of equal
 * cost it keeps the one with the most matched words, so "a b c" → "a c d" is a deletion and an insertion.
 */
export function wer(ref: readonly string[], hyp: readonly string[]): WerResult {
  const n = ref.length;
  const m = hyp.length;
  const w = m + 1;
  const cost = new Int32Array((n + 1) * w);
  const hits = new Int32Array((n + 1) * w);
  for (let i = 0; i <= n; i++) cost[i * w] = i;
  for (let j = 0; j <= m; j++) cost[j] = j;
  const better = (c: number, h: number, bc: number, bh: number) => c < bc || (c === bc && h > bh);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = ref[i - 1] === hyp[j - 1];
      let c = cost[(i - 1) * w + j - 1]! + (same ? 0 : 1);
      let h = hits[(i - 1) * w + j - 1]! + (same ? 1 : 0);
      const dc = cost[(i - 1) * w + j]! + 1, dh = hits[(i - 1) * w + j]!;
      if (better(dc, dh, c, h)) [c, h] = [dc, dh];
      const ic = cost[i * w + j - 1]! + 1, ih = hits[i * w + j - 1]!;
      if (better(ic, ih, c, h)) [c, h] = [ic, ih];
      cost[i * w + j] = c;
      hits[i * w + j] = h;
    }
  }
  let substitutions = 0, deletions = 0, insertions = 0;
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const c = cost[i * w + j]!, h = hits[i * w + j]!;
    if (i > 0 && j > 0) {
      const same = ref[i - 1] === hyp[j - 1];
      if (cost[(i - 1) * w + j - 1]! + (same ? 0 : 1) === c && hits[(i - 1) * w + j - 1]! + (same ? 1 : 0) === h) {
        if (!same) substitutions++;
        i--; j--;
        continue;
      }
    }
    if (i > 0 && cost[(i - 1) * w + j]! + 1 === c && hits[(i - 1) * w + j]! === h) {
      deletions++;
      i--;
    } else {
      insertions++;
      j--;
    }
  }
  const errors = substitutions + deletions + insertions;
  return { wer: n === 0 ? (m === 0 ? 0 : 1) : errors / n, substitutions, deletions, insertions, refWords: n };
}
