/**
 * Upload CLI (M4). Needs ffmpeg and ffprobe on PATH.
 *
 *   pnpm cli ingest <audio-file>     split, upload and start ingestion
 *   pnpm cli status <jobId> [--watch]
 *   pnpm cli retry <jobId>
 *   pnpm cli budget
 *
 * The API address and key come from WHISPER_URL and WHISPER_KEY, or from a git-ignored
 * .whisper.json { "url": "...", "token": "..." } in the project folder.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planChunks, type ChunkManifest } from "../src/core/chunking";

export interface ApiTarget {
  url: string;
  token: string;
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(path)
      .on("data", (d) => h.update(d))
      .on("end", () => resolve(h.digest("hex")))
      .on("error", reject);
  });
}

/** Duration in seconds, to 0.01 s. */
function probeSeconds(path: string): number {
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path], { encoding: "utf8" });
  const sec = Math.round(Number(out.trim()) * 100) / 100;
  if (!(sec > 0)) throw new Error(`could not read the duration of ${path}`);
  return sec;
}

async function expectOk(res: Response, what: string): Promise<unknown> {
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) throw new Error(`${what} failed (${res.status}): ${String(body["error"] ?? JSON.stringify(body))}`);
  return body;
}

/** Splits a file into the server's chunk plan, uploads each chunk, then starts ingestion. */
export async function ingestFile(
  path: string,
  api: ApiTarget,
  fetchImpl: typeof fetch = fetch,
  log: (line: string) => void = () => {},
): Promise<{ jobId: string; existing: boolean; estimateNeurons: number }> {
  const totalSec = probeSeconds(path);
  const contentHash = await sha256File(path);
  const chunks = planChunks(totalSec);
  const manifest: ChunkManifest = { contentHash, totalSec, chunks };
  const auth = { authorization: `Bearer ${api.token}` };
  log(`${path}: ${totalSec.toFixed(1)} s, ${chunks.length} chunk(s), content ${contentHash.slice(0, 12)}`);

  const dir = mkdtempSync(join(tmpdir(), "whisper-cli-"));
  try {
    for (const c of chunks) {
      const out = join(dir, `${c.index}.mp3`);
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(c.startSec), "-t", String(c.durationSec), "-i", path, "-ac", "1", "-ar", "16000", "-b:a", "32k", out]);
      const bytes = readFileSync(out);
      const res = await fetchImpl(`${api.url}/v1/audio/${contentHash}/${c.index}`, {
        method: "PUT",
        headers: { ...auth, "x-chunk-sha256": createHash("sha256").update(bytes).digest("hex"), "content-length": String(bytes.length), "content-type": "audio/mpeg" },
        body: bytes,
      });
      await expectOk(res, `upload of chunk ${c.index}`);
      log(`  uploaded chunk ${c.index + 1}/${chunks.length} (${(bytes.length / 1024).toFixed(0)} KB)`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const res = await fetchImpl(`${api.url}/v1/ingest`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ manifest }) });
  return (await expectOk(res, "starting ingestion")) as { jobId: string; existing: boolean; estimateNeurons: number };
}

function target(): ApiTarget {
  if (process.env["WHISPER_URL"] && process.env["WHISPER_KEY"]) return { url: process.env["WHISPER_URL"], token: process.env["WHISPER_KEY"] };
  if (existsSync(".whisper.json")) return JSON.parse(readFileSync(".whisper.json", "utf8")) as ApiTarget;
  throw new Error("set WHISPER_URL and WHISPER_KEY, or create .whisper.json { \"url\", \"token\" }");
}

async function get(api: ApiTarget, path: string, method = "GET"): Promise<Record<string, unknown>> {
  return (await expectOk(await fetch(`${api.url}${path}`, { method, headers: { authorization: `Bearer ${api.token}` } }), `${method} ${path}`)) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const [cmd, arg] = process.argv.slice(2);
  const api = target();
  if (cmd === "ingest" && arg) {
    const r = await ingestFile(arg, api, fetch, (l) => console.log(l));
    console.log(r.existing ? `Already ingested or in progress: ${r.jobId}` : `Started ${r.jobId} (estimated ${r.estimateNeurons.toFixed(1)} Neurons)`);
    console.log(`Check it with: pnpm cli status ${r.jobId} --watch`);
  } else if (cmd === "status" && arg) {
    for (;;) {
      const s = await get(api, `/v1/jobs/${arg}`);
      console.log(`${new Date().toISOString().slice(11, 19)} ${String(s["state"])}${s["failure"] ? ` at ${JSON.stringify(s["failure"])}` : ""}${s["eligibleAfter"] ? ` (waiting for budget until ${String(s["eligibleAfter"])})` : ""}`);
      if (!process.argv.includes("--watch") || ["ready", "failed", "rejected"].includes(String(s["state"]))) break;
      await new Promise((r) => setTimeout(r, 15_000));
    }
  } else if (cmd === "retry" && arg) {
    console.log(JSON.stringify(await get(api, `/v1/jobs/${arg}/retry`, "POST")));
  } else if (cmd === "budget") {
    console.log(JSON.stringify(await get(api, "/v1/budget"), null, 2));
  } else {
    console.log("usage: pnpm cli ingest <file> | status <jobId> [--watch] | retry <jobId> | budget");
    process.exitCode = 2;
  }
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("cli/whisper.ts")) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
