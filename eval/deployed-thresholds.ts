/** pnpm eval deployed-thresholds: the gate table for production's own top scores (from retrieval-deployed.json). No spend. A question production already gated (no chunks returned) scores 0. */
import { readFileSync, writeFileSync } from "node:fs";
import { thresholdTable } from "./retrieval";

export async function runDeployedThresholds(): Promise<void> {
  const d = JSON.parse(readFileSync("eval/results/retrieval-deployed.json", "utf8")) as { variants: { sentence: Record<string, { perQuestion: { id: string; kind: "answerable" | "offtopic" | "nearmiss"; topScore: number | null }[] }> } };
  const t = JSON.parse(readFileSync("eval/results/thresholds.json", "utf8")) as { note: string; variants: Record<string, unknown> };
  const out: Record<string, unknown> = {};
  for (const [mode, r] of Object.entries(d.variants.sentence)) {
    out[mode] = thresholdTable(r.perQuestion.map((q) => ({ id: q.id, kind: q.kind, score: q.topScore ?? 0 })));
  }
  t.variants["sentence-deployed"] = out;
  writeFileSync("eval/results/thresholds.json", JSON.stringify(t, null, 2) + "\n");
}
