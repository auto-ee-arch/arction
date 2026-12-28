import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/e2e/**/*.e2e.test.ts"],
    globalSetup: ["tests/e2e/globalSetup.ts"],
    maxWorkers: process.env.CI ? 2 : undefined,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
