import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_ASK_CONFIG as cfg,
  NOT_FOUND_REPLY,
  answerEstimateMn,
  askReservationId,
  buildPrompt,
  cacheKeyFor,
  embedHoldMn,
  growHoldMn,
  parseAskBody,
  parseAskReservationId,
  parseCitations,
  rerankEstimateMn,
  saysNotFound,
  type AskParams,
} from "../../src/core/ask";
import { DEFAULT_PRICING as pricing } from "../../src/core/pricing";

describe("parseAskBody", () => {
  it("fills defaults", () => {
    expect(parseAskBody({ question: "  What is X?  " }, cfg)).toEqual({ ok: true, value: { question: "What is X?", mode: "answer", topK: 5, rerank: true, minScore: null } });
    expect(parseAskBody({ question: "q", mode: "retrieve", topK: 10, rerank: false, minScore: 0.4 }, cfg)).toEqual({ ok: true, value: { question: "q", mode: "retrieve", topK: 10, rerank: false, minScore: 0.4 } });
  });
  it("refuses what it cannot use", () => {
    for (const body of [null, "q", [], {}, { question: "   " }, { question: "x".repeat(1001) }, { question: 3 }, { question: "q", topK: 0 }, { question: "q", topK: 11 }, { question: "q", topK: 2.5 }, { question: "q", mode: "chat" }, { question: "q", rerank: "yes" }, { question: "q", minScore: 2 }]) {
      expect(parseAskBody(body, cfg).ok, JSON.stringify(body)).toBe(false);
    }
    expect(parseAskBody({ question: "é".repeat(1000) }, cfg).ok).toBe(true);
  });
});

describe("ids and cache keys", () => {
  it("a question's reservation id round-trips; an ingest id is not a question's", () => {
    const rid = askReservationId("owner", 1_765_800_000_000, "8f1a2b3c-LHR");
    expect(rid).toBe("q:owner:1765800000000:8f1a2b3c-LHR");
    expect(parseAskReservationId(rid)).toEqual({ apiKey: "owner", startedAtMs: 1_765_800_000_000 });
    expect(parseAskReservationId("abc:run1")).toBeNull();
    expect(parseAskReservationId("q:owner:notanumber:x")).toBeNull();
  });
  it("cache keys ignore case and spacing, but not the key or the model", () => {
    const k = cacheKeyFor("a", "m", "  What   is X? ");
    expect(k).toBe(cacheKeyFor("a", "m", "what is x?"));
    expect(k).not.toBe(cacheKeyFor("b", "m", "what is x?"));
    expect(k).not.toBe(cacheKeyFor("a", "m2", "what is x?"));
    expect(k).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("holds", () => {
  const text = fc.oneof(fc.string({ maxLength: 300 }), fc.string({ unit: "grapheme", maxLength: 200 }), fc.constantFrom("日本語の文字起こし", "Привет мир", "🙂🙂🙂"));
  const params = (p: Partial<AskParams>): AskParams => ({ question: "q", mode: "answer", topK: 5, rerank: true, minScore: null, ...p });

  it("ask holds: bound the charge for multibyte text, with and without reported usage", () => {
    fc.assert(
      fc.property(text, fc.array(text, { minLength: 1, maxLength: 20 }), fc.integer({ min: 1, max: 10 }), fc.boolean(), (q, candidates, topK, rerank) => {
        const p = params({ question: q, topK, rerank });
        const longest = [...candidates].sort((a, b) => new TextEncoder().encode(b).length - new TextEncoder().encode(a).length).slice(0, topK);
        const grow = growHoldMn(pricing, cfg, p, candidates);
        // any kept subset of at most topK candidates, in any order
        const kept = candidates.slice(0, topK).reverse();
        expect(answerEstimateMn(pricing, cfg, q, kept)).toBeLessThanOrEqual(answerEstimateMn(pricing, cfg, q, longest));
        expect(grow).toBe((rerank ? rerankEstimateMn(pricing, cfg, q, candidates) : 0) + answerEstimateMn(pricing, cfg, q, longest));
        // byte bounds: never fewer than the provider's own byte fallbacks
        const bytes = (s: string) => new TextEncoder().encode(s).length;
        expect(embedHoldMn(pricing, cfg, q)).toBeGreaterThanOrEqual(Math.ceil(((bytes(q) + 2) * 6058) / 1000));
        const prompt = buildPrompt(q, kept);
        const fallbackAnswerMn = ((bytes(prompt.system) + bytes(prompt.user) + 64) * 4119 + cfg.answerMaxTokens * 34_868) / 1000;
        expect(answerEstimateMn(pricing, cfg, q, kept)).toBeGreaterThanOrEqual(Math.floor(fallbackAnswerMn));
      }),
      { numRuns: 300 },
    );
  });

  it("retrieve mode without rerank grows nothing; retrieve with rerank grows only the rerank", () => {
    expect(growHoldMn(pricing, cfg, params({ mode: "retrieve", rerank: false }), ["a", "b"])).toBe(0);
    expect(growHoldMn(pricing, cfg, params({ mode: "retrieve", rerank: true }), ["a", "b"])).toBe(rerankEstimateMn(pricing, cfg, "q", ["a", "b"]));
  });
});

describe("prompt and citations", () => {
  it("numbers the chunks and names the not-found reply", () => {
    const p = buildPrompt("What?", ["x", "y"]);
    expect(p.user).toContain("[1] x");
    expect(p.user).toContain("[2] y");
    expect(p.user).toContain("What?");
    expect(p.system).toContain(NOT_FOUND_REPLY);
  });

  it("parseCitations: odd markers", () => {
    expect(parseCitations("a [1] b [3][3] c [0] d [11] e [2, 4] f [ 5 ]", 5)).toEqual([1, 3, 2, 4, 5]);
    expect(parseCitations("no markers", 5)).toEqual([]);
    expect(parseCitations("[2] [1] [2]", 2)).toEqual([2, 1]);
  });

  it("recognises the not-found reply, and only that", () => {
    expect(saysNotFound(NOT_FOUND_REPLY)).toBe(true);
    expect(saysNotFound(`  ${NOT_FOUND_REPLY.replace(/\.$/, "")}  `)).toBe(true);
    expect(saysNotFound(NOT_FOUND_REPLY.toUpperCase())).toBe(true);
    expect(saysNotFound("The scroll was not found in the box [1].")).toBe(false);
    expect(saysNotFound(`Sun Tzu names five spies [1]. ${NOT_FOUND_REPLY}`)).toBe(false);
  });
});
