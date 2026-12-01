import { defineConfig } from "vitest/config";

// Opt-in: `pnpm test:integration`. Spends real Neurons (at most 300 per run); never part of `pnpm test`.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.it.test.ts"],
    globalSetup: ["test/integration/setup.ts"],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
