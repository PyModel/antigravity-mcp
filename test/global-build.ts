import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { TestProject } from "vitest/node";

const ROOT = path.join(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "dist", "index.js");

function build(): void {
  execFileSync("npm", ["run", "build"], {
    cwd: ROOT,
    stdio: "ignore",
    timeout: 60_000,
    shell: process.platform === "win32",
    windowsHide: true,
  });
}

/**
 * Builds dist/ once, before any worker starts. The build deletes dist/ first, so a build from
 * inside a test file breaks every server that another file starts at that moment. Only the e2e
 * project uses this setup: a unit-only run must not touch the dist/ that a local MCP host runs.
 */
export default function setup(project: TestProject): void {
  // CI sets this after its own `npm run build`. Any other run rebuilds, so a stale bundle
  // cannot let the end-to-end tests pass against old code.
  if (process.env.AGY_E2E_SKIP_BUILD === "1" && existsSync(SERVER)) return;
  // Registered before the first build: Vitest does not call a failed setup again, so only this
  // handler can build after the error is fixed in watch mode.
  project.onTestsRerun(async (specs) => {
    if (specs.some((spec) => spec.project === project)) build();
  });
  build();
}
