import { defineConfig } from "vitest/config";

// `pnpm test:concurrency`: the ledger concurrency run against a local Durable Object. No Neurons.
export default defineConfig({
  test: {
    include: ["test/concurrency/**/*.it.test.ts"],
    globalSetup: ["test/concurrency/setup.ts"],
    testTimeout: 600_000,
    hookTimeout: 300_000,
    fileParallelism: false,
  },
});
