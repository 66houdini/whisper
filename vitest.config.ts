import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    // Integration and the local Durable Object run need a wrangler dev server: pnpm test:integration, pnpm test:concurrency.
    exclude: ["test/integration/**", "test/concurrency/**/*.it.test.ts", "node_modules/**"],
    testTimeout: 60_000, // property tests run hundreds of long generated histories
  },
});
