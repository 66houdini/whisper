/**
 * pnpm eval wer-compare: whisper and whisper-large-v3-turbo on the same three 2-minute cuts (seconds
 * 180–300), in the test environment, scored against the owner-reviewed references. Production's turbo
 * words for the same seconds (transcribed as part of the whole file) are scored too, at no cost.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Word } from "../src/core/chunking";
import { SEGMENT } from "./align";
import { audioPath } from "./corpus";
import { startItSession } from "./it-session";
import { normaliseWords } from "./lib/normalise";
import { wer } from "./lib/wer";

const ITEMS = ["leopard", "warprayer", "packletide"];
const MODELS = ["@cf/openai/whisper", "@cf/openai/whisper-large-v3-turbo"] as const;
const TEST_ENV_CAP_N = 600;

export async function werCompare(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "m7-wer-"));
  const session = await startItSession(TEST_ENV_CAP_N, { budgetN: TEST_ENV_CAP_N, label: "wer-compare" });
  const rows: Record<string, unknown>[] = [];
  try {
    for (const id of ITEMS) {
      const ref = normaliseWords(readFileSync(`eval/data/segments/${id}.ref.txt`, "utf8"));
      const cut = join(dir, `${id}.mp3`);
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(SEGMENT.fromSec), "-t", String(SEGMENT.toSec - SEGMENT.fromSec), "-i", audioPath(id), "-ac", "1", "-ar", "16000", "-b:a", "32k", cut]);
      const key = `it/${session.runId}/eval/${id}.mp3`;
      await session.putAudio(key, readFileSync(cut));
      for (const model of MODELS) {
        const r = await session.call<{ words: Word[]; neurons: number; neuronsReported: boolean }>("/model/transcribe-as", { audioKey: key, model, durationSec: SEGMENT.toSec - SEGMENT.fromSec });
        const score = wer(ref, r.words.flatMap((w) => normaliseWords(w.word)));
        rows.push({ item: id, model, source: "2-minute cut, test env", ...score, neurons: r.neurons, neuronsReported: r.neuronsReported });
        console.log(`${id} ${model}: WER ${(score.wer * 100).toFixed(2)}%, ${r.neurons.toFixed(2)} N`);
      }
      const prod = (JSON.parse(readFileSync(`eval/data/words/${id}.json`, "utf8")) as Word[]).filter((w) => w.start >= SEGMENT.fromSec && w.end <= SEGMENT.toSec);
      const score = wer(ref, prod.flatMap((w) => normaliseWords(w.word)));
      rows.push({ item: id, model: "@cf/openai/whisper-large-v3-turbo", source: "production, whole-file transcription", ...score, neurons: 0, neuronsReported: false });
      console.log(`${id} production turbo: WER ${(score.wer * 100).toFixed(2)}%`);
    }
  } finally {
    const spend = await session.spend().catch(() => null);
    await session.stop();
    if (spend) console.log(`test env spend: estimated ${spend.estimatedN.toFixed(2)} N, reported ${spend.reportedN.toFixed(2)} N`);
    rmSync(dir, { recursive: true, force: true });
  }
  const totals = (model: string, source: string) => {
    const rs = rows.filter((r) => r["model"] === model && r["source"] === source) as unknown as { substitutions: number; deletions: number; insertions: number; refWords: number; neurons: number }[];
    const errors = rs.reduce((s, r) => s + r.substitutions + r.deletions + r.insertions, 0);
    const refWords = rs.reduce((s, r) => s + r.refWords, 0);
    return { model, source, wer: errors / refWords, errors, refWords, neurons: rs.reduce((s, r) => s + r.neurons, 0) };
  };
  const summary = [totals(MODELS[0], "2-minute cut, test env"), totals(MODELS[1], "2-minute cut, test env"), totals(MODELS[1], "production, whole-file transcription")];
  writeFileSync("eval/results/wer-compare.json", JSON.stringify({ segment: SEGMENT, references: "eval/data/segments/*.ref.txt (owner-reviewed, no corrections)", rows, summary }, null, 2) + "\n");
}
