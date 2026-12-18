/**
 * M7 questions: drafted from the book texts, frozen before any scoring. An answerable question carries a
 * verbatim quote from its book; its answer span is the quote's time range from the alignment.
 * `pnpm eval questions` fills the spans and checks every question; it refuses quotes the alignment
 * cannot place reliably.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { reliableSpans, type AlignedWord } from "./lib/align";
import { normaliseWords } from "./lib/normalise";
import type { ScoringRegion } from "./lib/regions";

export interface Question {
  id: string;
  item: string | null;
  kind: "answerable" | "offtopic" | "nearmiss";
  question: string;
  answer: string | null;
  quote: string | null;
  spanStartSec: number | null;
  spanEndSec: number | null;
}

/**
 * Questions the owner kept although the reliable-run rule refuses them (ruled 2026-12-18). Only that rule is lifted.
 * packletide-14: the answer "Les Fauves" was transcribed "le fauve", so the quote's aligned words stop one word
 * short of the answer and end in a 4-word run; the relevant chunk is the same either way in every chunking.
 */
export const QUESTION_EXEMPTIONS: Readonly<Record<string, string>> = {
  "packletide-14": "answer words mistranscribed; relevant chunk unchanged in every chunking (owner ruling 2026-12-18)",
};

/** Where a quote's normalised words occur in the normalised book, as inclusive word indices; null when absent or found more than once. */
export function locateQuote(book: readonly string[], quote: string): { from: number; to: number } | null {
  const q = normaliseWords(quote);
  if (q.length === 0) return null;
  let found: { from: number; to: number } | null = null;
  outer: for (let i = 0; i + q.length <= book.length; i++) {
    for (let j = 0; j < q.length; j++) if (book[i + j] !== q[j]) continue outer;
    if (found) return null;
    found = { from: i, to: i + q.length - 1 };
  }
  return found;
}

/**
 * A quote's time span: from its first matched word's start to its last matched word's end. Refused when the
 * quote lies outside the recording's scoring region, fewer than half its words aligned, or its first or last
 * matched word lies outside every reliable span (a run of 5+ matched words).
 */
export function quoteSpan(aligned: readonly AlignedWord[], loc: { from: number; to: number }, region: Pick<ScoringRegion, "from" | "to">, opts: { exemptFromReliableRuns?: boolean } = {}): { ok: true; startSec: number; endSec: number } | { ok: false; reason: string } {
  if (loc.from < region.from || loc.to > region.to) return { ok: false, reason: "quote lies outside the part of the book the recording covers" };
  const words = aligned.slice(loc.from, loc.to + 1);
  const matched = words.filter((w) => w.matched);
  if (matched.length * 2 < words.length) return { ok: false, reason: `only ${matched.length} of ${words.length} quote words aligned` };
  const spans = reliableSpans(aligned);
  const inSpan = (w: AlignedWord) => {
    const i = loc.from + words.indexOf(w);
    return spans.some((s) => s.from <= i && i <= s.to);
  };
  if (!opts.exemptFromReliableRuns && (!inSpan(matched[0]!) || !inSpan(matched[matched.length - 1]!))) return { ok: false, reason: "the quote's first or last aligned word is outside every reliable run of matched words" };
  return { ok: true, startSec: matched[0]!.start!, endSec: matched[matched.length - 1]!.end! };
}

interface ItemData {
  book: string[];
  aligned: AlignedWord[];
  region: ScoringRegion;
}

function loadItem(id: string): ItemData {
  const book = normaliseWords(readFileSync(`eval/texts/${id}.txt`, "utf8"));
  const { aligned, region } = JSON.parse(readFileSync(`eval/data/aligned/${id}.json`, "utf8")) as { aligned: AlignedWord[]; region: ScoringRegion };
  return { book, aligned, region };
}

function spanOf(q: Question, items: Map<string, ItemData>): { ok: true; startSec: number; endSec: number } | { ok: false; reason: string } {
  if (!q.item || !q.quote) return { ok: false, reason: "an answerable question needs an item and a quote" };
  if (!items.has(q.item)) items.set(q.item, loadItem(q.item));
  const d = items.get(q.item)!;
  const loc = locateQuote(d.book, q.quote);
  if (!loc) return { ok: false, reason: "quote not found in the book text, or found more than once" };
  return quoteSpan(d.aligned, loc, d.region, { exemptFromReliableRuns: q.id in QUESTION_EXEMPTIONS });
}

/** Every problem with the question set, as "<id>: <reason>"; empty when all are sound. */
export function checkQuestions(qs: readonly Question[]): string[] {
  const items = new Map<string, ItemData>();
  const problems: string[] = [];
  for (const q of qs) {
    if (q.kind !== "answerable") {
      if (q.quote !== null || q.spanStartSec !== null || q.spanEndSec !== null) problems.push(`${q.id}: only answerable questions carry a quote and span`);
      continue;
    }
    const s = spanOf(q, items);
    if (!s.ok) problems.push(`${q.id}: ${s.reason}`);
    else if (q.spanStartSec !== s.startSec || q.spanEndSec !== s.endSec) problems.push(`${q.id}: span ${q.spanStartSec}–${q.spanEndSec} is not the alignment's ${s.startSec}–${s.endSec}`);
  }
  return problems;
}

const FILE = "eval/data/questions.json";

/** pnpm eval questions: fill each answerable question's span from the alignment, then check them all. */
export async function fillQuestionSpans(): Promise<void> {
  const qs = JSON.parse(readFileSync(FILE, "utf8")) as Question[];
  const items = new Map<string, ItemData>();
  for (const q of qs) {
    if (q.kind !== "answerable") continue;
    const s = spanOf(q, items);
    if (s.ok) [q.spanStartSec, q.spanEndSec] = [s.startSec, s.endSec];
  }
  writeFileSync(FILE, JSON.stringify(qs, null, 2) + "\n");
  const problems = checkQuestions(qs);
  if (problems.length > 0) throw new Error(`question problems:\n${problems.join("\n")}`);
  console.log(`${qs.length} questions, all spans from the alignment`);
}
