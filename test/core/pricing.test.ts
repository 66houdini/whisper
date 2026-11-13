import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { LIMITS, MODELS } from "../../config/limits";
import {
  DEFAULT_ASSUMPTIONS,
  DEFAULT_PRICING,
  costMn,
  estimateJobMn,
  toMilliNeurons,
  type JobShape,
} from "../../src/core/pricing";

const P = DEFAULT_PRICING;
const audio = (seconds: number) => ({ kind: "audio", seconds }) as const;
const tokens = (inputTokens: number, outputTokens = 0) => ({ kind: "tokens", inputTokens, outputTokens }) as const;

describe("DEFAULT_PRICING", () => {
  it("covers exactly the models in config/limits.ts", () => {
    expect(Object.keys(P).sort()).toEqual(Object.values(MODELS).slice().sort());
  });

  it("matches the verified rates in config/limits.ts", () => {
    const v = (k: string) => LIMITS[k]!.value;
    expect(P[MODELS.whisper]).toEqual({ kind: "audio", neuronsPerAudioMinute: v("neurons.whisperPerAudioMinute") });
    expect(P[MODELS.whisperTurbo]).toEqual({ kind: "audio", neuronsPerAudioMinute: v("neurons.whisperTurboPerAudioMinute") });
    expect(P[MODELS.llm]).toEqual({
      kind: "tokens",
      inputPerM: v("neurons.llmInputPerMTokens"),
      outputPerM: v("neurons.llmOutputPerMTokens"),
    });
    expect(P[MODELS.embed]).toEqual({ kind: "tokens", inputPerM: v("neurons.embedPerMTokens"), outputPerM: 0 });
    expect(P[MODELS.rerank]).toEqual({ kind: "tokens", inputPerM: v("neurons.rerankPerMTokens"), outputPerM: 0 });
  });
});

describe("costMn", () => {
  it("reproduces the amounts the M0 spike saw billed", () => {
    expect(costMn(P, MODELS.whisperTurbo, audio(300))).toBe(233_150);
    expect(costMn(P, MODELS.whisperTurbo, audio(60))).toBe(46_630);
    expect(costMn(P, MODELS.whisper, audio(60))).toBe(41_140);
    expect(costMn(P, MODELS.llm, tokens(56, 13))).toBe(684);
    expect(costMn(P, MODELS.embed, tokens(1000))).toBe(6_058);
  });

  it("throws on an unknown model", () => {
    expect(() => costMn(P, "@cf/nope/nope", audio(1))).toThrow("unknown model: @cf/nope/nope");
  });

  it("throws when the usage kind does not match the rate kind", () => {
    expect(() => costMn(P, MODELS.whisper, tokens(1))).toThrow("usage kind mismatch");
    expect(() => costMn(P, MODELS.llm, audio(1))).toThrow("usage kind mismatch");
  });

  it("rejects invalid amounts", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => toMilliNeurons(bad)).toThrow(RangeError);
      expect(() => costMn(P, MODELS.whisper, audio(bad))).toThrow(RangeError);
      expect(() => costMn(P, MODELS.llm, tokens(bad, 0))).toThrow(RangeError);
      expect(() => costMn(P, MODELS.llm, tokens(0, bad))).toThrow(RangeError);
    }
  });

  it("is a non-negative integer and monotone in usage", () => {
    fc.assert(
      fc.property(fc.nat(100_000), fc.nat(100_000), (a, extra) => {
        for (const model of [MODELS.whisper, MODELS.whisperTurbo]) {
          const lo = costMn(P, model, audio(a));
          expect(Number.isInteger(lo)).toBe(true);
          expect(lo).toBeGreaterThanOrEqual(0);
          expect(costMn(P, model, audio(a + extra))).toBeGreaterThanOrEqual(lo);
        }
        const lo = costMn(P, MODELS.llm, tokens(a, a));
        expect(Number.isInteger(lo)).toBe(true);
        expect(costMn(P, MODELS.llm, tokens(a + extra, a))).toBeGreaterThanOrEqual(lo);
        expect(costMn(P, MODELS.llm, tokens(a, a + extra))).toBeGreaterThanOrEqual(lo);
      }),
    );
  });

  it("rounding up per call over-counts a split call by at most 1 mN", () => {
    fc.assert(
      fc.property(fc.nat(100_000), fc.nat(100_000), (a, b) => {
        const split = costMn(P, MODELS.whisperTurbo, audio(a)) + costMn(P, MODELS.whisperTurbo, audio(b));
        const diff = split - costMn(P, MODELS.whisperTurbo, audio(a + b));
        expect(diff === 0 || diff === 1).toBe(true);
      }),
    );
  });
});

describe("estimateJobMn", () => {
  const shape = (chunkSeconds: number[]): JobShape => ({
    chunkSeconds,
    transcribeModel: MODELS.whisperTurbo,
    llmModel: MODELS.llm,
    embedModel: MODELS.embed,
  });

  it("prices transcription from exact chunk durations and pads the total", () => {
    const e = estimateJobMn(P, shape([120, 120, 120, 120, 120]));
    expect(e.transcribeMn).toBe(466_300);
    expect(e.cleanMn).toBeGreaterThan(0);
    expect(e.embedMn).toBeGreaterThan(0);
    expect(e.totalMn).toBeGreaterThanOrEqual(e.transcribeMn + e.cleanMn + e.embedMn);
    for (const v of Object.values(e)) expect(Number.isInteger(v)).toBe(true);
  });

  it("uses the documented default assumptions", () => {
    expect(DEFAULT_ASSUMPTIONS).toEqual({
      wordsPerMinute: 170,
      tokensPerWord: 1.4,
      cleanPromptOverheadTokens: 300,
      cleanOutputRatio: 1.1,
      safetyFactor: 1.15,
    });
  });

  it("an empty job costs only the cleanup prompt overhead", () => {
    const e = estimateJobMn(P, shape([]));
    expect(e.transcribeMn).toBe(0);
    expect(e.embedMn).toBe(0);
  });

  it("adding a chunk never lowers the total", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 1, max: 600 }), { maxLength: 40 }), fc.integer({ min: 1, max: 600 }), (chunks, extra) => {
        expect(estimateJobMn(P, shape([...chunks, extra])).totalMn).toBeGreaterThanOrEqual(estimateJobMn(P, shape(chunks)).totalMn);
      }),
    );
  });
});
