import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/relay/test/**/*.test.ts"],
    environment: "node",
    testTimeout: 30_000,
  },
});
