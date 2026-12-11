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
const VERSION_TIMEOUT_MS = 15_000;
const VALIDATE_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 120_000;

function findClaude() {
  const probe = spawnSync("claude", ["--version"], {
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
    windowsHide: true,
  });
  if (probe.error || probe.status !== 0) return null;
  return (probe.stdout || probe.stderr || "").trim();
}

function runClaudeStep(args, timeoutMs) {
  try {
    const out = execFileSync("claude", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (out) process.stdout.write(out);
  } catch (err) {
    if (err?.stdout) process.stdout.write(String(err.stdout));
    if (err?.stderr) process.stderr.write(String(err.stderr));
    const detail = err instanceof Error ? err.message.split("\n")[0] : String(err);
    console.error(`claude ${args.slice(0, 2).join(" ")} failed: ${detail}`);
    process.exitCode = typeof err?.status === "number" && err.status !== 0 ? err.status : 1;
    throw err;
  }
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
    [".claude-plugin/mcp.json", ".claude-plugin/mcp.json"],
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
  runClaudeStep(["plugin", "validate", "--strict", stage], VALIDATE_TIMEOUT_MS);

  console.log("Running Claude Code mod tests (`claude plugin test`)...");
  runClaudeStep(["plugin", "test", stage], TEST_TIMEOUT_MS);
} catch {
  process.exit(process.exitCode || 1);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
