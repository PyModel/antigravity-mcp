import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    teardownTimeout: 10_000,
    reporters: [
      ...(process.env.CI ? ["default", "hanging-process"] : ["default"]),
      ...(process.env.GITHUB_ACTIONS === "true" ? ["github-actions"] : []),
    ],
  },
});
