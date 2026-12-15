import { describe, expect, it } from "vitest";
import { askCommand, parseAskArgs } from "../../cli/whisper";

const API = { url: "https://api.example", token: "t0k" };
function fake(status: number, body: unknown) {
  const sent: { url: string; init: RequestInit | undefined }[] = [];
  const f = async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init });
    return Response.json(body, { status });
  };
  return { f: f as typeof fetch, sent };
}
const CIT = { jobId: "3f2a9c1be0d4", startSec: 65.4, endSec: 130, text: "All warfare is based on deception. ".repeat(4) };

describe("pnpm cli ask (M6)", () => {
  it("flags map to the request body; a question is required", () => {
    expect(parseAskArgs(["What is deception?"])).toEqual({ ok: true, body: { question: "What is deception?" } });
    expect(parseAskArgs(["q", "--retrieve", "--top-k", "3", "--no-rerank"])).toEqual({ ok: true, body: { question: "q", mode: "retrieve", topK: 3, rerank: false } });
    expect(parseAskArgs([])).toMatchObject({ ok: false });
    expect(parseAskArgs(["q", "--top-k", "x"])).toMatchObject({ ok: false });
  });

  it("an answer prints the text, each citation, and the spend", async () => {
    const { f, sent } = fake(200, { answered: true, answer: "Deception [1].", citations: [CIT], spentN: 3.4012, cached: { embedding: false } });
    const r = await askCommand(API, { question: "What is deception?" }, f);
    expect(r.exitCode).toBe(0);
    expect(r.lines).toEqual(["Deception [1].", "", `[1] 3f2a9c1b 01:05–02:10  "${CIT.text.slice(0, 80)}"`, "spent 3.40 N"]);
    expect(sent[0]!.url).toBe("https://api.example/v1/ask");
    expect(new Headers(sent[0]!.init?.headers).get("authorization")).toBe("Bearer t0k");
    expect(JSON.parse(String(sent[0]!.init?.body))).toEqual({ question: "What is deception?" });
  });

  it("not found and retrieve print their own forms; a cached embedding is noted", async () => {
    const nf = await askCommand(API, { question: "q" }, fake(200, { answered: false, reason: "not found in your audio", citations: [], spentN: 0.05, cached: { embedding: true } }).f);
    expect(nf).toEqual({ exitCode: 0, lines: ["Not found in your audio.", "spent 0.05 N (embedding cached)"] });
    const rt = await askCommand(API, { question: "q", mode: "retrieve" }, fake(200, { chunks: [{ ...CIT, chunkIndex: 2, score: 0.73391 }], spentN: 0.2, cached: { embedding: false } }).f);
    expect(rt).toEqual({ exitCode: 0, lines: [`0.734 3f2a9c1b 01:05–02:10  "${CIT.text.slice(0, 80)}"`, "spent 0.20 N"] });
  });

  it("a 429 prints the reason and reset time and exits 2; other errors throw", async () => {
    const r = await askCommand(API, { question: "q" }, fake(429, { error: "budget exhausted", reason: "insufficient_pool", resetsAt: "2026-12-16T00:00:00.000Z" }).f);
    expect(r).toEqual({ exitCode: 2, lines: ["budget exhausted (insufficient_pool), resets at 2026-12-16T00:00:00.000Z"] });
    await expect(askCommand(API, { question: "q" }, fake(502, { error: "model call failed", step: "answer" }).f)).rejects.toThrow(/502/);
  });
});
