#!/usr/bin/env node
/**
 * Type-checks the Claude Code mod's hooks against the declarations the
 * installed Claude Code writes into `.claude-plugin/types` when it loads this
 * plugin from the folder. That folder is generated and gitignored, so the
 * check skips (exit 0) when it is absent: run a session with
 * `claude --plugin-dir .` once to generate it.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const DECLARATIONS = path.join(REPO_ROOT, ".claude-plugin/types/claude-code/index.d.ts");

if (!existsSync(DECLARATIONS)) {
  console.log(
    "Skipping mod type-check: .claude-plugin/types is absent. " +
      "Load the plugin once (claude --plugin-dir .) to generate it.",
  );
  process.exit(0);
}

// Resolve the installed compiler's JavaScript entry and run it with this
// Node, so the check does not depend on an `npx` shim being on PATH. The
// package does not export `bin/tsc`, so it is located through its manifest.
const require = createRequire(import.meta.url);
let tsc = null;
try {
  const manifest = require.resolve("typescript/package.json");
  const candidate = path.join(path.dirname(manifest), "bin", "tsc");
  if (existsSync(candidate)) tsc = candidate;
} catch {
  tsc = null;
}
if (!tsc) {
  console.error("Skipping mod type-check: the installed `typescript` package has no bin/tsc.");
  process.exit(1);
}
const result = spawnSync(
  process.execPath,
  [tsc, "-p", path.join(REPO_ROOT, "hooks/tsconfig.json")],
  {
    cwd: REPO_ROOT,
    stdio: "inherit",
  },
);
process.exit(result.status ?? 1);
