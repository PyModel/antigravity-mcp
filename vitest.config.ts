import { configDefaults, defineConfig } from "vitest/config";

const E2E = "test/e2e-*.test.ts";

export default defineConfig({
  test: {
    globalSetup: ["test/global-isolation.ts"],
    // Vitest runs a project's globalSetup only when that project has selected files.
    projects: [
      {
        extends: true,
        test: {
          name: "unit",
          include: ["test/**/*.test.ts"],
          exclude: [...configDefaults.exclude, E2E],
        },
      },
      {
        extends: true,
        test: { name: "e2e", include: [E2E], globalSetup: ["test/global-build.ts"] },
      },
    ],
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
