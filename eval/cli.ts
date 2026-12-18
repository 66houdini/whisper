/** pnpm eval <command>: the M7 evaluation scripts. */
import { readFileSync } from "node:fs";
import { alignCorpus } from "./align";
import { fetchCorpus } from "./fetch";
import { ingestItem } from "./ingest";
import { pullWords } from "./pull-words";
import { fillQuestionSpans } from "./questions";
import { runDeployedThresholds } from "./deployed-thresholds";
import { PRODUCTION_SPENT_N, runRealPath } from "./real-path";
import { M7_TEST_ENV_SINCE, runRetrieval, TEST_ENV_CAP_N } from "./retrieval-run";
import { productionLeftN, testEnvLeftN } from "./spend";
import { werCompare } from "./wer-compare";

const [cmd, ...args] = process.argv.slice(2);
const commands: Record<string, () => Promise<void>> = {
  fetch: () => fetchCorpus(args.includes("--record")),
  ingest: () => (args[0] ? ingestItem(args[0]) : Promise.reject(new Error("usage: pnpm eval ingest <id>"))),
  "pull-words": () => pullWords(),
  align: () => alignCorpus(),
  questions: () => fillQuestionSpans(),
  "wer-compare": () => werCompare(),
  "deployed-thresholds": () => runDeployedThresholds(),
  retrieval: () => runRetrieval({ vectorOnly: args.includes("--vector-only"), capN: testEnvLeftN(TEST_ENV_CAP_N, readFileSync("docs/integration-spend.md", "utf8"), M7_TEST_ENV_SINCE), ...(args.filter((a) => !a.startsWith("--")).length ? { variants: args.filter((a) => !a.startsWith("--")) } : {}) }),
  "real-path": () => runRealPath({ answersOnly: args.includes("--answers-only"), leftN: productionLeftN(args.find((a) => a.startsWith("--cap="))?.slice(6), PRODUCTION_SPENT_N) }),
};
const run = cmd ? commands[cmd] : undefined;
if (!run) {
  console.error(`usage: pnpm eval <${Object.keys(commands).join("|")}>`);
  process.exit(1);
}
run().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
