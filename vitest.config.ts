import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/relay/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
    // One local PostgreSQL for the run (see the file); infrastructure only, no test settings change.
    globalSetup: ["./vitest.global-setup.ts"],
  },
});
