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

const result = spawnSync("npx", ["tsc", "-p", path.join(REPO_ROOT, "hooks/tsconfig.json")], {
  cwd: REPO_ROOT,
  stdio: "inherit",
});
process.exit(result.status ?? 1);
