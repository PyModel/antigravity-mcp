#!/usr/bin/env node
/**
 * Zero-dependency MCP server launcher for native plugin installations.
 *
 * Git-cloned plugin caches omit gitignored `dist/` and `node_modules/`
 * directories. Resolution order:
 *   1. Built local `dist/index.js` when its runtime dependency resolves.
 *   2. Global `antigravity-mcp` on PATH when its version matches package.json.
 *   3. `npx -y @pymodel/antigravity-mcp@<version>` pinned to this plugin's version.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_PACKAGE = "@pymodel/antigravity-mcp";
const DEFAULT_BIN = "antigravity-mcp";

export function readPluginPackageMeta(pluginRoot) {
  const pkgPath = path.join(pluginRoot, "package.json");
  try {
    const raw = JSON.parse(readFileSync(pkgPath, "utf8"));
    const name =
      typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : DEFAULT_PACKAGE;
    const version =
      typeof raw?.version === "string" && raw.version.trim() ? raw.version.trim() : undefined;
    return { name, version };
  } catch {
    return { name: DEFAULT_PACKAGE, version: undefined };
  }
}

function hasLocalRuntime(pluginRoot) {
  const distEntry = path.join(pluginRoot, "dist", "index.js");
  if (!existsSync(distEntry)) return false;
  try {
    const req = createRequire(path.join(pluginRoot, "package.json"));
    req.resolve("@modelcontextprotocol/server/stdio");
    return true;
  } catch {
    return false;
  }
}

function probeGlobalBinaryVersion(binName, env) {
  try {
    return execFileSync(binName, ["--version"], {
      env,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Selects the fastest safe execution plan for the MCP server from a plugin root.
 * Preserves process.cwd() so clients without MCP roots still resolve project paths.
 */
export function resolveLaunchPlan({
  pluginRoot,
  argv = process.argv.slice(2),
  env = process.env,
  platform = process.platform,
  hasLocal = hasLocalRuntime,
  probeGlobal = probeGlobalBinaryVersion,
}) {
  const meta = readPluginPackageMeta(pluginRoot);
  if (hasLocal(pluginRoot)) {
    return { kind: "local", entry: path.join(pluginRoot, "dist", "index.js") };
  }
  const globalBin = platform === "win32" ? `${DEFAULT_BIN}.cmd` : DEFAULT_BIN;
  const globalVersion = probeGlobal(globalBin, env);
  if (globalVersion && (!meta.version || globalVersion === meta.version)) {
    return { kind: "spawn", command: globalBin, args: [...argv] };
  }
  const npxBin = platform === "win32" ? "npx.cmd" : "npx";
  const spec = meta.version ? `${meta.name}@${meta.version}` : meta.name;
  return { kind: "spawn", command: npxBin, args: ["-y", spec, ...argv] };
}

function runSpawned(command, args) {
  const child = spawn(command, args, { stdio: "inherit" });
  const forward = (signal) => {
    if (!child.killed) child.kill(signal);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  child.on("error", (err) => {
    console.error(`antigravity-mcp plugin launcher failed (${command}): ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
    if (signal) {
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 0);
  });
}

function isSameEntry(argvPath, moduleUrl) {
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(modulePath);
  } catch {
    return path.resolve(argvPath) === path.resolve(modulePath);
  }
}

const isMain = Boolean(process.argv[1] && isSameEntry(process.argv[1], import.meta.url));

if (isMain) {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const plan = resolveLaunchPlan({ pluginRoot });
  if (plan.kind === "local") {
    await import(pathToFileURL(plan.entry).href);
  } else {
    runSpawned(plan.command, plan.args);
  }
}
