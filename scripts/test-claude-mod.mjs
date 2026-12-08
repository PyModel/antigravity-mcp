#!/usr/bin/env node
/**
 * Stages a clean Claude Code plugin copy (omitting repo-only Vitest `test/` and
 * contributor `CLAUDE.md`) and runs both `claude plugin validate --strict` and
 * `claude plugin test` offline against the bundled Antigravity MCP mod.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const optional = process.argv.includes("--optional");

function findClaude() {
  const probe = spawnSync("claude", ["--version"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) return null;
  return (probe.stdout || probe.stderr || "").trim();
}

const claudeVersion = findClaude();
if (!claudeVersion) {
  if (optional) {
    console.log("Skipping Claude Code mod tests (--optional): `claude` CLI not found on PATH.");
    process.exit(0);
  }
  console.error("Error: `claude` CLI is required to run `npm run test:mod`.");
  process.exit(1);
}

const stage = mkdtempSync(path.join(tmpdir(), "agy-claude-mod-test-"));
try {
  // Copy only the plugin payload + mod test files so `claude plugin test` does not
  // walk the repository's Vitest `test/` directory and `validate --strict` does not
  // warn on contributor-only root `CLAUDE.md`.
  const copyItems = [
    [".claude-plugin/plugin.json", ".claude-plugin/plugin.json"],
    [".mcp.json", ".mcp.json"],
    ["hooks", "hooks"],
    ["types", "types"],
    ["skills", "skills"],
    ["scripts/launch-mcp.mjs", "scripts/launch-mcp.mjs"],
    ["package.json", "package.json"],
    ["README.md", "README.md"],
    ["test-mod", "tests"],
  ];
  if (existsSync(path.join(REPO_ROOT, "dist"))) {
    copyItems.push(["dist", "dist"]);
  }

  for (const [srcRel, destRel] of copyItems) {
    const src = path.join(REPO_ROOT, srcRel);
    const dest = path.join(stage, destRel);
    mkdirSync(path.dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true });
  }

  console.log(`Validating staged Claude Code plugin (${claudeVersion})...`);
  const validateOut = execFileSync("claude", ["plugin", "validate", "--strict", stage], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.stdout.write(validateOut);

  console.log("Running Claude Code mod tests (`claude plugin test`)...");
  const testOut = execFileSync("claude", ["plugin", "test", stage], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  process.stdout.write(testOut);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
