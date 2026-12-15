/**
 * Measures an MP3's audio length from its frame headers (M5), so the budget is computed from the audio
 * itself rather than from the length the client declares. Pure: bytes in, seconds out.
 *
 * - MPEG-1, MPEG-2 and MPEG-2.5 Layer III.
 * - Skips a leading ID3v2 tag, and a Xing/Info/VBRI first frame (encoder metadata, not audio).
 * - Stops at the first byte after the frames that is not a frame header, so a trailing ID3v1 or APE
 *   tag is ignored; a truncated last frame is not counted.
 * - Refuses free-format bitrates, reserved header values, a sample rate or version that changes
 *   between frames, and input whose first three frames do not chain.
 */

export type Mp3Result = { ok: true; seconds: number; frames: number; sampleRate: number } | { ok: false; error: string };

const BITRATE_KBPS = {
  v1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, -1],
  v2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
};
const SAMPLE_RATE = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] } as Record<number, number[]>;

interface Header {
  /** 3: MPEG-1, 2: MPEG-2, 0: MPEG-2.5 (the header's version bits). */
  version: number;
  sampleRate: number;
  length: number;
  samples: number;
  mono: boolean;
}

/** The frame header at `i`, or a reason it is not one. */
function header(b: Uint8Array, i: number): Header | string {
  if (i + 4 > b.length) return "end";
  if (b[i] !== 0xff || (b[i + 1]! & 0xe0) !== 0xe0) return "no sync";
  const version = (b[i + 1]! >> 3) & 0b11;
  const layer = (b[i + 1]! >> 1) & 0b11;
  if (version === 1) return "reserved MPEG version";
  if (layer !== 0b01) return "not Layer III";
  const brIndex = b[i + 2]! >> 4;
  const srIndex = (b[i + 2]! >> 2) & 0b11;
  const padding = (b[i + 2]! >> 1) & 1;
  if (brIndex === 0) return "free-format bitrate is not supported";
  if (brIndex === 15) return "reserved bitrate";
  if (srIndex === 3) return "reserved sample rate";
  const kbps = (version === 3 ? BITRATE_KBPS.v1 : BITRATE_KBPS.v2)[brIndex]!;
  const sampleRate = SAMPLE_RATE[version]![srIndex]!;
  const coef = version === 3 ? 144 : 72;
  return {
    version,
    sampleRate,
    length: Math.floor((coef * kbps * 1000) / sampleRate) + padding,
    samples: version === 3 ? 1152 : 576,
    mono: b[i + 3]! >> 6 === 0b11,
  };
}

function skipId3v2(b: Uint8Array): number {
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  const size = ((b[6]! & 0x7f) << 21) | ((b[7]! & 0x7f) << 14) | ((b[8]! & 0x7f) << 7) | (b[9]! & 0x7f);
  const footer = (b[5]! & 0x10) !== 0 ? 10 : 0;
  return 10 + size + footer;
}

const tagAt = (b: Uint8Array, i: number, tag: string) => tag.split("").every((c, k) => b[i + k] === c.charCodeAt(0));

/** True if the frame at `i` is an encoder metadata frame (Xing, Info or VBRI), not audio. */
function isMetadataFrame(b: Uint8Array, i: number, h: Header): boolean {
  const sideInfo = h.version === 3 ? (h.mono ? 17 : 32) : h.mono ? 9 : 17;
  const x = i + 4 + sideInfo;
  return tagAt(b, x, "Xing") || tagAt(b, x, "Info") || tagAt(b, i + 36, "VBRI");
}

/** How far to look past an ID3 tag for the first frame. */
const MAX_LEADING_JUNK = 64 * 1024;
/** Unknown bytes tolerated after the last frame when no tag or padding explains them. */
const SMALL_TRAILING_JUNK = 1024;
/** Tags that may follow the audio, whatever their size. */
const TRAILER_TAGS = ["APETAGEX", "TAG", "LYRICS", "ID3"];

/** The frame at `j` if it starts a chain of three frames matching `first`'s sample rate and version. */
function chainAt(b: Uint8Array, j: number, first: Header): Header | null {
  let at = j;
  let h0: Header | null = null;
  for (let k = 0; k < 3; k++) {
    const h = header(b, at);
    if (typeof h === "string" || h.sampleRate !== first.sampleRate || h.version !== first.version) return null;
    if (k === 0) h0 = h;
    at += h.length;
  }
  return h0;
}

/** Where audio resumes after `from`, or -1: a client's junk between frames must not hide the frames after it. */
function nextChain(b: Uint8Array, from: number, first: Header): number {
  for (let j = from; j + 4 <= b.length; j++) if (b[j] === 0xff && chainAt(b, j, first)) return j;
  return -1;
}

export function measureMp3(b: Uint8Array): Mp3Result {
  // One or more ID3v2 tags may lead the file.
  let i = 0;
  for (let n = skipId3v2(b); n > 0 && i < b.length; n = skipId3v2(b.subarray(i))) i += n;
  if (i >= b.length) return { ok: false, error: "no MPEG audio frames found" };

  // Find the first frame that starts a chain of three: a lone 0xFF 0xE? in junk is not a frame.
  let first: Header | null = null;
  let lastReason = "no MPEG audio frames found";
  for (const end = Math.min(b.length, i + MAX_LEADING_JUNK); i < end; i++) {
    const h = header(b, i);
    if (typeof h === "string") {
      if (h !== "no sync") lastReason = h;
      continue;
    }
    const h2 = header(b, i + h.length);
    const h3 = typeof h2 === "string" ? h2 : header(b, i + h.length + h2.length);
    if (typeof h2 !== "string" && typeof h3 !== "string" && h2.sampleRate === h.sampleRate && h3.sampleRate === h.sampleRate) {
      first = h;
      break;
    }
    lastReason = "fewer than three consecutive valid frames";
  }
  if (!first) return { ok: false, error: lastReason };

  let frames = 0;
  if (isMetadataFrame(b, i, first)) i += first.length;
  for (;;) {
    const h = header(b, i);
    if (typeof h === "string") {
      if (h === "end") break;
      // Not a frame: counting stops only where no audio follows. Junk between frames is skipped and
      // the frames after it counted, so the measured length cannot be cut short by the client.
      const resume = nextChain(b, i + 1, first);
      if (resume >= 0) {
        i = resume;
        continue;
      }
      const rest = b.subarray(i);
      const explained = rest.every((x) => x === 0 || x === 0xff) || TRAILER_TAGS.some((t) => tagAt(b, i, t)) || rest.length <= SMALL_TRAILING_JUNK;
      if (explained) break;
      return { ok: false, error: `unrecognised data after the audio at byte ${i} (${rest.length} bytes): not an MP3 this service can measure` };
    }
    if (h.sampleRate !== first.sampleRate || h.version !== first.version) return { ok: false, error: `sample rate or MPEG version changes at byte ${i}` };
    if (i + h.length > b.length) break; // truncated last frame
    frames++;
    i += h.length;
  }
  if (frames === 0) return { ok: false, error: "no MPEG audio frames found" };
  const seconds = Math.round(((frames * first.samples) / first.sampleRate) * 1000) / 1000;
  return { ok: true, seconds, frames, sampleRate: first.sampleRate };
}
