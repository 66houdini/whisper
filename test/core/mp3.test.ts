import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { measureMp3 } from "../../src/core/mp3";

type Version = 1 | 2 | 2.5;
const BITRATES: Record<"1" | "2", number[]> = {
  "1": [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  "2": [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const RATES: Record<string, number[]> = { "1": [44100, 48000, 32000], "2": [22050, 24000, 16000], "2.5": [11025, 12000, 8000] };

/** One valid mono Layer III frame: header plus zero payload, optionally with a Xing tag in the side-info slot. */
function frame(version: Version, kbps: number, rate: number, opts: { padding?: boolean; xing?: "Xing" | "Info"; freeFormat?: boolean } = {}): Uint8Array {
  const vBits = version === 1 ? 0b11 : version === 2 ? 0b10 : 0b00;
  const table = BITRATES[version === 1 ? "1" : "2"];
  const brIndex = opts.freeFormat ? 0 : table.indexOf(kbps);
  const srIndex = RATES[String(version)]!.indexOf(rate);
  if (brIndex < 0 || srIndex < 0) throw new Error("bad test frame");
  const coef = version === 1 ? 144 : 72;
  const len = Math.floor((coef * (opts.freeFormat ? 32 : kbps) * 1000) / rate) + (opts.padding ? 1 : 0);
  const f = new Uint8Array(len);
  f[0] = 0xff;
  f[1] = 0xe0 | (vBits << 3) | (0b01 << 1) | 1; // Layer III, no CRC
  f[2] = (brIndex << 4) | (srIndex << 2) | ((opts.padding ? 1 : 0) << 1);
  f[3] = 0b11 << 6; // mono
  if (opts.xing) {
    const at = 4 + (version === 1 ? 17 : 9);
    f.set(new TextEncoder().encode(opts.xing), at);
  }
  return f;
}

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) out.set(p, (o += p.length) - p.length);
  return out;
};
const repeat = (f: Uint8Array, n: number) => cat(...Array.from({ length: n }, () => f));

function id3v2(payloadBytes: number): Uint8Array {
  const t = new Uint8Array(10 + payloadBytes);
  t.set([0x49, 0x44, 0x33, 4, 0, 0]); // "ID3" v2.4, no flags
  const s = payloadBytes;
  t.set([(s >> 21) & 0x7f, (s >> 14) & 0x7f, (s >> 7) & 0x7f, s & 0x7f], 6); // syncsafe size
  return t;
}

describe("measureMp3", () => {
  it("measures CBR MPEG-2 16 kHz 32 kbps", () => {
    const r = measureMp3(repeat(frame(2, 32, 16000), 100));
    expect(r).toEqual({ ok: true, seconds: 3.6, frames: 100, sampleRate: 16000 });
  });

  it("MPEG-1 44.1 kHz, with padded frames", () => {
    const frames = Array.from({ length: 38 }, (_, i) => frame(1, 128, 44100, { padding: i % 3 === 0 }));
    expect(measureMp3(cat(...frames))).toMatchObject({ ok: true, frames: 38, seconds: 0.993 });
  });

  it("skips a Xing frame (and an Info frame): it is not audio", () => {
    for (const tag of ["Xing", "Info"] as const) {
      const r = measureMp3(cat(frame(2, 32, 16000, { xing: tag }), repeat(frame(2, 32, 16000), 50)));
      expect(r, tag).toMatchObject({ ok: true, frames: 50, seconds: 1.8 });
    }
  });

  it("mp3: skips a 300 KB ID3v2 tag and trailing APE tag", () => {
    const ape = cat(new TextEncoder().encode("APETAGEX"), new Uint8Array(200));
    const r = measureMp3(cat(id3v2(300_000), repeat(frame(2, 32, 16000), 100), ape, new TextEncoder().encode("TAG"), new Uint8Array(125)));
    expect(r).toMatchObject({ ok: true, frames: 100, seconds: 3.6 });
  });

  it("mp3: MPEG-2.5 at 8 kHz measures; free-format bitrate is refused", () => {
    expect(measureMp3(repeat(frame(2.5, 8, 8000), 125))).toMatchObject({ ok: true, frames: 125, seconds: 9, sampleRate: 8000 });
    const free = measureMp3(repeat(frame(2, 32, 16000, { freeFormat: true }), 10));
    expect(free.ok).toBe(false);
  });

  it("refuses random bytes, an empty buffer, and a WAV header", () => {
    let x = 12345;
    const noise = Uint8Array.from({ length: 50_000 }, () => ((x = (x * 1103515245 + 12345) >>> 0) >>> 24) & 0xff);
    const wav = cat(new TextEncoder().encode("RIFF\0\0\0\0WAVEfmt "), new Uint8Array(1000));
    for (const [name, bytes] of [["noise", noise], ["empty", new Uint8Array()], ["wav", wav]] as const) {
      expect(measureMp3(bytes).ok, name).toBe(false);
    }
  });

  it("refuses a sample rate that changes between frames", () => {
    expect(measureMp3(cat(repeat(frame(2, 32, 16000), 10), repeat(frame(2, 32, 22050), 10))).ok).toBe(false);
  });

  // M5 review: the server's measurement must not be cut short by bytes a client puts between frames.
  it("a junk byte between frames does not hide the audio after it", () => {
    const f = frame(2, 32, 16000);
    expect(measureMp3(cat(repeat(f, 3), new Uint8Array([0]), repeat(f, 1000)))).toMatchObject({ ok: true, frames: 1003, seconds: 36.108 });
    // junk every few frames, and after a trailing-looking tag: still every frame is counted
    const mixed = cat(repeat(f, 50), new TextEncoder().encode("junk"), repeat(f, 50), new TextEncoder().encode("APETAGEX"), new Uint8Array(40), repeat(f, 50));
    expect(measureMp3(mixed)).toMatchObject({ ok: true, frames: 150 });
  });

  it("audio that cannot be followed is refused, not measured short", () => {
    const f = frame(2, 32, 16000);
    // Runs of two frames between junk bytes never form a chain of three: refuse rather than count three frames.
    const parts: Uint8Array[] = [repeat(f, 3)];
    for (let k = 0; k < 400; k++) parts.push(new Uint8Array([0]), repeat(f, 2));
    const r = measureMp3(cat(...parts));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/unrecognised data after the audio/);
    // more than 1 KB of unknown bytes after the audio is refused; a little is tolerated
    expect(measureMp3(cat(repeat(f, 100), new Uint8Array(5_000).fill(0x41))).ok).toBe(false);
    expect(measureMp3(cat(repeat(f, 100), new Uint8Array(500).fill(0x41)))).toMatchObject({ ok: true, frames: 100 });
  });

  it("padding after the audio, and a second ID3v2 tag before it, are not refused", () => {
    const f = frame(2, 32, 16000);
    const pad = new Uint8Array(1_200).map((_, i) => (i % 4 < 2 ? 0xff : 0));
    expect(measureMp3(cat(repeat(f, 100), pad))).toMatchObject({ ok: true, frames: 100, seconds: 3.6 });
    expect(measureMp3(cat(id3v2(300), id3v2(70_000), repeat(f, 100)))).toMatchObject({ ok: true, frames: 100 });
    expect(measureMp3(cat(repeat(f, 100), id3v2(20_000)))).toMatchObject({ ok: true, frames: 100 });
  });

  it("ignores a truncated last frame", () => {
    const whole = repeat(frame(2, 32, 16000), 20);
    const r = measureMp3(cat(whole, frame(2, 32, 16000).slice(0, 50)));
    expect(r).toMatchObject({ ok: true, frames: 20 });
  });

  const SOURCE = "spike/audio/source.mp3";
  const hasFfmpeg = (() => {
    try {
      execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
      return true;
    } catch {
      return false;
    }
  })();
  it.skipIf(!hasFfmpeg || !existsSync(SOURCE))("a real clip matches ffprobe within 0.1 s", () => {
    mkdirSync(".superpowers", { recursive: true });
    const out = ".superpowers/mp3-test-chunk.mp3";
    try {
      // Exactly as the CLI encodes a chunk.
      execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-ss", "30", "-t", "120", "-i", SOURCE, "-ac", "1", "-ar", "16000", "-b:a", "32k", out]);
      const probed = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out], { encoding: "utf8" }).trim());
      const r = measureMp3(new Uint8Array(readFileSync(out)));
      if (!r.ok) throw new Error(r.error);
      expect(Math.abs(r.seconds - probed)).toBeLessThan(0.1);
      expect(r.sampleRate).toBe(16000);
    } finally {
      rmSync(out, { force: true });
    }
  }, 60_000);
});
