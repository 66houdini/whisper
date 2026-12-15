/** pnpm eval <command>: the M7 evaluation scripts. */
import { fetchCorpus } from "./fetch";

const [cmd, ...args] = process.argv.slice(2);
const commands: Record<string, () => Promise<void>> = {
  fetch: () => fetchCorpus(args.includes("--record")),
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
