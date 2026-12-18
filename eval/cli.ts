/** pnpm eval <command>: the M7 evaluation scripts. */
import { alignCorpus } from "./align";
import { fetchCorpus } from "./fetch";
import { ingestItem } from "./ingest";
import { pullWords } from "./pull-words";
import { fillQuestionSpans } from "./questions";
import { runDeployedThresholds } from "./deployed-thresholds";
import { PRODUCTION_SPENT_N, runRealPath } from "./real-path";
import { runRetrieval, TEST_ENV_LEFT_N } from "./retrieval-run";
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
  retrieval: () => runRetrieval({ vectorOnly: args.includes("--vector-only"), capN: TEST_ENV_LEFT_N, ...(args.filter((a) => !a.startsWith("--")).length ? { variants: args.filter((a) => !a.startsWith("--")) } : {}) }),
  "real-path": () => runRealPath({ answersOnly: args.includes("--answers-only"), leftN: Number(args.find((a) => a.startsWith("--cap="))?.slice(6) ?? NaN) - PRODUCTION_SPENT_N }),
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
