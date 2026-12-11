/** Starts `wrangler dev` with the local concurrency config. No remote resources, no Neurons. */
import { spawn, type ChildProcess } from "node:child_process";

export const BASE = "http://127.0.0.1:8798";
let dev: ChildProcess | undefined;

export default async function setup() {
  dev = spawn("pnpm", ["exec", "wrangler", "dev", "-c", "wrangler.concurrency.jsonc", "--local", "--port", "8798", "--ip", "127.0.0.1"], { shell: true, stdio: "ignore" });
  const until = Date.now() + 180_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/health`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > until) throw new Error("wrangler dev did not come up");
    await new Promise((r) => setTimeout(r, 1_000));
  }
  return async () => {
    dev?.kill();
  };
}
