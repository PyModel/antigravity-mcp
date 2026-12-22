import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globalSetup: ["test/global-isolation.ts", "test/global-build.ts"],
    // Hosted macOS CI VMs share 3 vCPUs across concurrent workers and subprocess tests;
    // keep strict 5s locally so slow unit tests fail fast in development.
    testTimeout: process.env.CI ? 15_000 : 5_000,
    teardownTimeout: 10_000,
    reporters: [
      ...(process.env.CI ? ["default", "hanging-process"] : ["default"]),
      ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
    ],
  },
});
