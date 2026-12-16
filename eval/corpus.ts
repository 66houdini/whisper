/** One evaluation recording (M7). Audio is not committed; `pnpm eval fetch` downloads and checks it. */
export interface CorpusItem {
  id: string;
  title: string;
  author: string;
  reader: string;
  /** As stated on LibriVox, or as confirmed by the owner listening; never guessed. */
  accent: string;
  quality: string;
  audioUrl: string;
  /** SHA-256 of the downloaded file at audioUrl (before any cut). */
  audioSha256: string;
  /** Seconds of audio this item contributes (after any cut). */
  seconds: number;
  /** Only for an item cut from a longer recording. */
  cut?: { startSec: number; durationSec: number };
  textUrl: string;
  /** The committed text starts with this string... */
  textStart: string;
  /** ...and stops just before the first occurrence of this one. */
  textEnd: string;
  textSha256: string;
  /** Drop bracketed translator's notes and paragraph numbers, which the reader does not read aloud. */
  omitCommentary?: boolean;
  licence: string;
  jobId: string | null;
}

export function audioPath(id: string): string {
  return `spike/audio/eval/${id}.mp3`;
}
