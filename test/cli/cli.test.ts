import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ingestFile } from "../../cli/whisper";
import { planChunks, validateManifest, type ChunkManifest } from "../../src/core/chunking";

const hasFfmpeg = (() => {
  try {
    execSync("ffprobe -version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const CLIP = "spike/audio/it-0.mp3";
const headerMap = (h: HeadersInit | undefined) => {
  const out: Record<string, string> = {};
  new Headers(h).forEach((v, k) => (out[k] = v));
  return out;
};

describe.skipIf(!hasFfmpeg || !existsSync(CLIP))("cli ingest (real ffmpeg, fake API)", () => {
  it("hashes the file, uploads each planned chunk with its SHA-256, then posts a valid manifest", async () => {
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
    expect(manifest.chunks).toEqual(planChunks(manifest.totalSec));
    expect(manifest.totalSec).toBeGreaterThan(61);
    expect(manifest.totalSec).toBeLessThan(63);
    expect(puts.length).toBe(manifest.chunks.length);
    for (const [i, p] of puts.entries()) {
      expect(p.url).toBe(`https://api.example/v1/audio/${contentHash}/${i}`);
      expect(p.headers["authorization"]).toBe("Bearer t");
      expect(p.headers["x-chunk-sha256"]).toBe(createHash("sha256").update(p.body).digest("hex"));
      expect(p.headers["content-length"]).toBe(String(p.body.length));
    }
    expect(requests.indexOf(post)).toBe(requests.length - 1); // ingestion starts only after every chunk is uploaded
  }, 60_000);
});
