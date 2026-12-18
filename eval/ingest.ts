/**
 * pnpm eval ingest <id>: ingest one corpus recording into production, one at a time, and record what it
 * really cost as the change in /v1/budget's committed Neurons across the ingest (no route reports a job's
 * own spend). Refuses while any reservation is open, or if M7's production cap would be passed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { ingestFile } from "../cli/whisper";
import { apiGet, apiTarget } from "./api";
import { audioPath, type CorpusItem } from "./corpus";

/** M7's approved production spend cap (design, 2026-12-16). */
export const PRODUCTION_CAP_N = 1600;
/** Pre-ingest estimate: measured ~52 N per audio-minute (M4–M6), with a margin. */
const ESTIMATE_N_PER_MIN = 55;
const MAX_FILE_N = 600;

export interface IngestEntry {
  id: string;
  jobId: string;
  seconds: number;
  estimateN: number;
  committedBeforeN: number;
  committedAfterN: number;
  spentN: number;
  readyAfterSec: number;
  day: string;
}

interface Budget {
  day: string;
  committedN: number;
  openReservations: number;
}

export function admitIngest(entries: readonly IngestEntry[], estimateN: number, state: { openReservations: number; alreadyIngested: boolean }): { ok: true } | { ok: false; reason: string } {
  if (state.alreadyIngested) return { ok: false, reason: "already ingested" };
  if (state.openReservations > 0) return { ok: false, reason: `${state.openReservations} reservation(s) open: another job or question is running` };
  const spent = entries.reduce((s, e) => s + e.spentN, 0);
  if (spent + estimateN > PRODUCTION_CAP_N) return { ok: false, reason: `${spent.toFixed(1)} N spent plus ~${estimateN.toFixed(0)} N would pass the ${PRODUCTION_CAP_N} N production cap` };
  return { ok: true };
}

const LOG = "eval/data/ingest.json";
const CORPUS = "eval/corpus.json";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function ingestItem(id: string): Promise<void> {
  const corpus = JSON.parse(readFileSync(CORPUS, "utf8")) as CorpusItem[];
  const item = corpus.find((c) => c.id === id);
  if (!item) throw new Error(`no corpus item ${id}`);
  const entries: IngestEntry[] = existsSync(LOG) ? (JSON.parse(readFileSync(LOG, "utf8")) as IngestEntry[]) : [];
  const api = apiTarget();
  const before = await apiGet<Budget>(api, "/v1/budget");
  const estimateN = (item.seconds / 60) * ESTIMATE_N_PER_MIN;
  const admit = admitIngest(entries, estimateN, { openReservations: before.openReservations, alreadyIngested: item.jobId !== null });
  if (!admit.ok) throw new Error(`${id}: not ingesting: ${admit.reason}`);

  const started = Date.now();
  const r = await ingestFile(audioPath(id), api, fetch, (l) => console.log(l));
  if (r.existing) throw new Error(`${id}: the API says this audio is already ingested or in progress (${r.jobId})`);
  console.log(`${id}: started ${r.jobId}, server estimate ${r.estimateNeurons.toFixed(1)} N`);
  for (;;) {
    await sleep(15_000);
    const s = await apiGet<{ state: string }>(api, `/v1/jobs/${r.jobId}`);
    if (s.state === "ready") break;
    if (s.state === "failed" || s.state === "rejected") throw new Error(`${id}: job ${r.jobId} ${s.state}: ${JSON.stringify(s)}`);
    if (Date.now() - started > 60 * 60_000) throw new Error(`${id}: job ${r.jobId} not ready after an hour (${s.state})`);
  }
  const readyAfterSec = Math.round((Date.now() - started) / 1000);
  let after = await apiGet<Budget>(api, "/v1/budget");
  for (let i = 0; i < 12 && after.openReservations > 0; i++) {
    await sleep(10_000);
    after = await apiGet<Budget>(api, "/v1/budget");
  }
  if (after.day !== before.day) throw new Error(`${id}: the ledger day changed during the ingest; per-file spend is not measurable from /v1/budget`);
  const spentN = after.committedN - before.committedN;
  entries.push({ id, jobId: r.jobId, seconds: item.seconds, estimateN: r.estimateNeurons, committedBeforeN: before.committedN, committedAfterN: after.committedN, spentN, readyAfterSec, day: after.day });
  writeFileSync(LOG, JSON.stringify(entries, null, 2) + "\n");
  item.jobId = r.jobId;
  writeFileSync(CORPUS, JSON.stringify(corpus, null, 2) + "\n");
  console.log(`${id}: ready after ${readyAfterSec} s, spent ${spentN.toFixed(2)} N (server estimate ${r.estimateNeurons.toFixed(1)} N)`);
  if (spentN > MAX_FILE_N) throw new Error(`${id}: spent ${spentN.toFixed(1)} N, over the ${MAX_FILE_N} N per-file stop; stopping before any further ingest`);
}
