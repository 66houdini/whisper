import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingestFile } from "../../cli/whisper";
import { DURATION_TOLERANCE_SEC, planChunks, validateManifest, type ChunkManifest } from "../../src/core/chunking";
import { measureMp3 } from "../../src/core/mp3";

const hasFfmpeg = (() => {
  try {
    execSync("ffprobe -version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
// Public domain (LibriVox): a one-chunk clip and a three-chunk one.
const CLIPS: [string, number, number][] = [["spike/audio/it-0.mp3", 61, 63], ["spike/audio/clip300.mp3", 299, 301]];
const headerMap = (h: HeadersInit | undefined) => {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => (out[k] = v));
  return out;
};

describe.skipIf(!hasFfmpeg || !CLIPS.every(([c]) => existsSync(c)))("cli ingest (real ffmpeg, fake API)", () => {
  it.each(CLIPS)("%s: uploads each planned chunk with its SHA-256 and declared measured length, then posts a valid manifest", async (CLIP, minSec, maxSec) => {
    const requests: { method: string; url: string; headers: Record<string, string>; body: Uint8Array }[] = [];
    const fakeFetch = async (url: string | URL | Request, init?: RequestInit) => {
      const body = init?.body ? new Uint8Array(await new Response(init.body as BodyInit).arrayBuffer()) : new Uint8Array();
      requests.push({ method: init?.method ?? "GET", url: String(url), headers: headerMap(init?.headers), body });
      if (String(url).endsWith("/v1/ingest")) return Response.json({ jobId: "j_x", existing: false, estimateNeurons: 70 }, { status: 202 });
      return Response.json({ stored: "ok" }, { status: 201 });
    };

    const out = await ingestFile(CLIP, { url: "https://api.example", token: "t" }, fakeFetch as typeof fetch);
    expect(out).toEqual({ jobId: "j_x", existing: false, estimateNeurons: 70 });

    const contentHash = createHash("sha256").update(readFileSync(CLIP)).digest("hex");
    const puts = requests.filter((r) => r.method === "PUT");
    const post = requests.find((r) => r.method === "POST")!;
    const manifest = (JSON.parse(new TextDecoder().decode(post.body)) as { manifest: ChunkManifest }).manifest;
    expect(manifest.contentHash).toBe(contentHash);
    expect(validateManifest(manifest)).toEqual({ ok: true });
    // Chunks start where the plan says; each declares the length of the audio actually uploaded (M5).
    expect(manifest.chunks.map((c) => c.startSec)).toEqual(planChunks(manifest.totalSec).map((c) => c.startSec));
    expect(manifest.totalSec).toBeGreaterThan(minSec);
    expect(manifest.totalSec).toBeLessThan(maxSec);
    const dir = mkdtempSync(join(tmpdir(), "whisper-cli-test-"));
    try {
      for (const [i, p] of puts.entries()) {
        const file = join(dir, `${i}.mp3`);
        writeFileSync(file, p.body);
        const probed = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());
        expect(Math.abs(manifest.chunks[i]!.durationSec - probed), `chunk ${i}`).toBeLessThanOrEqual(0.01);
        // ...and the server's own measurement of those bytes agrees within its tolerance.
        const measured = measureMp3(p.body);
        expect(measured.ok).toBe(true);
        if (measured.ok) expect(Math.abs(manifest.chunks[i]!.durationSec - measured.seconds), `chunk ${i}`).toBeLessThanOrEqual(DURATION_TOLERANCE_SEC);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(puts.length).toBe(manifest.chunks.length);
    for (const [i, p] of puts.entries()) {
      expect(p.url).toBe(`https://api.example/v1/audio/${contentHash}/${i}`);
      expect(p.headers["authorization"]).toBe("Bearer t");
      expect(p.headers["x-chunk-sha256"]).toBe(createHash("sha256").update(p.body).digest("hex"));
      expect(p.headers["content-length"]).toBe(String(p.body.length));
    }
    expect(requests.indexOf(post)).toBe(requests.length - 1); // ingestion starts only after every chunk is uploaded
  }, 120_000);
});
