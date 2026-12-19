import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

/** The M8 front page and architecture page, with the number of Mermaid diagrams each must hold. */
const DOCS: Record<string, number> = { "README.md": 1, "docs/architecture.md": 4 };

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");
const mermaidBlocks = (text: string) => [...text.matchAll(/^```mermaid\r?\n([\s\S]*?)^```/gm)].map((m) => m[1]!);

/** Where a relative link points, without its #anchor. */
const linkPath = (file: string, target: string) => join(dirname(file), decodeURI(target.split("#")[0]!));

describe.each(Object.entries(DOCS))("%s", (file, diagrams) => {
  const text = read(file);

  it("exists", () => expect(existsSync(file)).toBe(true));

  it("docs: every relative link resolves", () => {
    const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((t) => !/^(https?:|mailto:|#)/.test(t));
    const missing = targets.filter((t) => !existsSync(linkPath(file, t)));
    expect(missing).toEqual([]);
  });

  it("docs: no workers.dev URL, bearer token or email address", () => {
    expect(text).not.toMatch(/workers\.dev/);
    expect(text).not.toMatch(/Bearer\s+\S{8,}/);
    expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
  });

  it("docs: Mermaid block count", () => expect(mermaidBlocks(text)).toHaveLength(diagrams));

  it("docs: Mermaid labels with ( / : are quoted", () => {
    const bad = mermaidBlocks(text)
      .filter((b) => /^\s*flowchart\b/.test(b))
      .map((b) => b.replace(/"[^"]*"/g, ""))
      .flatMap((b) => [...b.matchAll(/[[({]([^\])}]*)[\])}]/g)].map((m) => m[1]!))
      .filter((label) => /[(/:]/.test(label.replace(/^[[({]+/, "")));
    expect(bad).toEqual([]);
  });
});

describe("docs check helpers", () => {
  it("strips an anchor before resolving a link", () => {
    expect(linkPath("docs/architecture.md", "m7-evaluation.md#7-cost")).toBe(join("docs", "m7-evaluation.md"));
  });
});

describe("docs/architecture.md against the code", () => {
  it("the ingest diagram names every Workflow step in src/core/ingest.ts", () => {
    const code = readFileSync("src/core/ingest.ts", "utf8");
    const steps = new Set([...code.matchAll(/(?:step\.do\(|modelStep\(step, |const name = )["`]([a-z]+)/g)].map((m) => m[1]!));
    expect([...steps].sort()).toEqual(["assemble", "chunk", "clean", "embed", "fail", "finalize", "plan", "release", "transcribe", "upsert", "verify"]);
    const diagram = mermaidBlocks(read("docs/architecture.md"))[0] ?? "";
    expect([...steps].filter((n) => !new RegExp(`\\b${n}\\b`).test(diagram))).toEqual([]);
  });
});
