/**
 * pnpm eval align: align each book text to its stored turbo transcript, score turbo's WER over the
 * region the recording covers, and draft the reference text for each WER segment (seconds 180–300 of the
 * three new recordings) for the owner to correct against the audio. A drafted reference is never
 * overwritten: once the owner has edited it, it is theirs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import type { Word } from "../src/core/chunking";
import { alignWords, reliableSpans } from "./lib/align";
import { normaliseWords } from "./lib/normalise";
import { scoringRegion, segmentReference } from "./lib/regions";
import { wer } from "./lib/wer";
import type { CorpusItem } from "./corpus";

export const SEGMENT = { fromSec: 180, toSec: 300 };
const MIN_MATCHED_SHARE = 0.8;

const wrap = (words: string[], per = 12) => words.reduce<string[]>((lines, w, i) => (i % per === 0 ? [...lines, w] : [...lines.slice(0, -1), `${lines[lines.length - 1]} ${w}`]), []).join("\n") + "\n";

export async function alignCorpus(): Promise<void> {
  const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];
  mkdirSync("eval/data/aligned", { recursive: true });
  mkdirSync("eval/data/segments", { recursive: true });
  mkdirSync("eval/results", { recursive: true });
  const results = [];
  const low: string[] = [];
  for (const c of corpus) {
    const book = normaliseWords(readFileSync(`eval/texts/${c.id}.txt`, "utf8"));
    const spoken = JSON.parse(readFileSync(`eval/data/words/${c.id}.json`, "utf8")) as Word[];
    const aligned = alignWords(book, spoken);
    const region = scoringRegion(aligned);
    if (!region) throw new Error(`${c.id}: nothing aligned reliably`);
    writeFileSync(`eval/data/aligned/${c.id}.json`, JSON.stringify({ region, spans: reliableSpans(aligned), aligned }) + "\n");
    const ref = book.slice(region.from, region.to + 1);
    const hyp = spoken.filter((w) => w.start >= region.startSec - 0.5 && w.end <= region.endSec + 0.5).flatMap((w) => normaliseWords(w.word));
    const score = wer(ref, hyp);
    const matchedShare = region.matched / region.bookWords;
    if (matchedShare < MIN_MATCHED_SHARE) low.push(`${c.id} (${(matchedShare * 100).toFixed(1)}%)`);
    results.push({ id: c.id, regionStartSec: region.startSec, regionEndSec: region.endSec, audioCovered: (region.endSec - region.startSec) / c.seconds, bookWordsInRegion: region.bookWords, matchedShare, ...score });
    console.log(`${c.id}: matched ${(matchedShare * 100).toFixed(1)}% of ${region.bookWords} book words over ${region.startSec.toFixed(0)}–${region.endSec.toFixed(0)} s; turbo WER ${(score.wer * 100).toFixed(2)}%`);
    if (c.id !== "aow") {
      const file = `eval/data/segments/${c.id}.ref.txt`;
      if (!existsSync(file)) writeFileSync(file, wrap(segmentReference(aligned, SEGMENT.fromSec, SEGMENT.toSec)));
    }
  }
  const totals = results.reduce((t, r) => ({ errors: t.errors + r.substitutions + r.deletions + r.insertions, refWords: t.refWords + r.refWords }), { errors: 0, refWords: 0 });
  writeFileSync("eval/results/wer-turbo.json", JSON.stringify({ normalisation: "eval/lib/normalise.ts", region: "first to last run of 5+ matched words (eval/lib/regions.ts)", items: results, corpusWer: totals.errors / totals.refWords, ...totals }, null, 2) + "\n");
  if (low.length > 0) throw new Error(`matched share under ${MIN_MATCHED_SHARE * 100}%: ${low.join(", ")}; the reader departed from the book too much to use it`);
}
