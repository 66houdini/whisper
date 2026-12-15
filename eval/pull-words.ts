/**
 * pnpm eval pull-words: copy each corpus job's stored turbo words out of production R2, read-only, with
 * `wrangler r2 object get --remote` under the deploy login. No production route is added for this.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Word } from "../src/core/chunking";
import type { CorpusItem } from "./corpus";

const KEY_PREFIX = "words/_cf_openai_whisper-large-v3-turbo";

export function isWordList(v: unknown): v is Word[] {
  return Array.isArray(v) && v.every((w) => typeof w === "object" && w !== null && typeof (w as Word).word === "string" && Number.isFinite((w as Word).start) && Number.isFinite((w as Word).end));
}

export async function pullWords(): Promise<void> {
  const corpus = JSON.parse(readFileSync("eval/corpus.json", "utf8")) as CorpusItem[];
  for (const c of corpus) {
    if (!c.jobId) throw new Error(`${c.id}: not ingested yet`);
    const file = `eval/data/words/${c.id}.json`;
    execFileSync("pnpm", ["exec", "wrangler", "r2", "object", "get", `whisper-rag/${KEY_PREFIX}/${c.jobId}`, "--remote", "--file", file], { stdio: "ignore", shell: true });
    const words: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isWordList(words)) throw new Error(`${c.id}: ${file} is not a word list`);
    console.log(`${c.id}: ${words.length} words, ${words[0]?.start.toFixed(1)}–${words[words.length - 1]?.end.toFixed(1)} s`);
  }
}
