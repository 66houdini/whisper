/**
 * pnpm eval fetch [--record]: download each corpus recording and its book text.
 * Audio goes to spike/audio/eval/ (git-ignored) and must match the recorded SHA-256;
 * --record fills an empty hash instead (used once, after the owner approved the downloads).
 * The book section between textStart and textEnd is written to eval/texts/<id>.txt.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { audioPath, type CorpusItem } from "./corpus";

const CORPUS = "eval/corpus.json";
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

async function download(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** The book section: from textStart up to (not including) the first textEnd after it, line endings normalised. */
export function extractSection(book: string, start: string, end: string): string {
  const text = book.replace(/\r\n/g, "\n");
  const i = text.indexOf(start);
  if (i < 0) throw new Error(`text start not found: ${start}`);
  const j = text.indexOf(end, i + start.length);
  if (j < 0) throw new Error(`text end not found: ${end}`);
  return text.slice(i, j).trimEnd() + "\n";
}

/** A translator's bracketed notes (across lines) and leading paragraph numbers, removed. */
export function stripCommentary(text: string): string {
  let out = text;
  // Innermost notes first, so a note quoting another bracket goes whole.
  for (let prev = ""; prev !== out; ) {
    prev = out;
    out = out.replace(/\[[^[\]]*\]\n?/g, "");
  }
  return out.replace(/^\d+(?:,\s*\d+)*\.\s+/gm, "").replace(/\n{3,}/g, "\n\n");
}

export async function fetchCorpus(record: boolean): Promise<void> {
  const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as CorpusItem[];
  mkdirSync("spike/audio/eval", { recursive: true });
  for (const c of corpus) {
    const src = `spike/audio/eval/${c.id}.source.mp3`;
    if (!existsSync(src)) writeFileSync(src, await download(c.audioUrl));
    const got = sha256(readFileSync(src));
    if (c.audioSha256 === "" && record) c.audioSha256 = got;
    else if (got !== c.audioSha256) throw new Error(`${c.id}: audio SHA-256 ${got} does not match ${c.audioSha256}`);
    if (!existsSync(audioPath(c.id))) {
      const cut = c.cut ? ["-ss", String(c.cut.startSec), "-t", String(c.cut.durationSec)] : [];
      // A cut item is re-encoded as the M6 production clip was; a whole item is uploaded byte for byte.
      if (c.cut) execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...cut, "-i", src, "-ac", "1", "-ar", "16000", "-b:a", "32k", audioPath(c.id)]);
      else writeFileSync(audioPath(c.id), readFileSync(src));
    }
    const raw = extractSection(new TextDecoder().decode(await download(c.textUrl)), c.textStart, c.textEnd);
    const section = c.omitCommentary ? stripCommentary(raw) : raw;
    if (c.textSha256 === "" && record) c.textSha256 = sha256(section);
    else if (sha256(section) !== c.textSha256) throw new Error(`${c.id}: book text changed upstream (SHA-256 ${sha256(section)})`);
    writeFileSync(`eval/texts/${c.id}.txt`, section);
    console.log(`${c.id}: audio ok, text ${section.length} chars`);
  }
  if (record) writeFileSync(CORPUS, JSON.stringify(corpus, null, 2) + "\n");
}
