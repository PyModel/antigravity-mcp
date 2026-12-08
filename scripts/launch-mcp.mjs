#!/usr/bin/env node
/**
 * Zero-dependency MCP server launcher for native plugin installations.
 *
 * npm-installed plugin caches ship `dist/` without `node_modules/` (no lockfile in
 * the package); Git checkouts omit the gitignored `dist/`. Resolution order:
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
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function readPluginPackageMeta(pluginRoot) {
  const pkgPath = path.join(pluginRoot, "package.json");
  try {
    const raw = JSON.parse(readFileSync(pkgPath, "utf8"));
    const name =
      typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : DEFAULT_PACKAGE;
    const rawVersion = typeof raw?.version === "string" ? raw.version.trim() : "";
    if (!rawVersion || !SEMVER_RE.test(rawVersion)) {
      return {
        name,
        version: undefined,
        error: `missing or invalid version in ${pkgPath}`,
      };
    }
    return { name, version: rawVersion };
  } catch (err) {
    return {
      name: DEFAULT_PACKAGE,
      version: undefined,
      error: `could not read ${pkgPath}: ${err.message}`,
    };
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

export function probeGlobalBinaryVersion(binName, env = process.env, timeoutMs = 5_000) {
  try {
    return execFileSync(binName, ["--version"], {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      ...(process.platform !== "win32" ? { killSignal: "SIGKILL" } : {}),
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
  if (hasLocal(pluginRoot)) {
    return { kind: "local", entry: path.join(pluginRoot, "dist", "index.js") };
  }
  const meta = readPluginPackageMeta(pluginRoot);
  if (meta.error || !meta.version) {
    throw new Error(
      `antigravity-mcp plugin launcher: invalid package.json (${meta.error ?? "missing version"}); cannot select a version-matched fallback runtime.`,
    );
  }
  const globalBin = platform === "win32" ? `${DEFAULT_BIN}.cmd` : DEFAULT_BIN;
  const globalVersion = probeGlobal(globalBin, env);
  if (globalVersion && globalVersion === meta.version) {
    return { kind: "spawn", command: globalBin, args: [...argv] };
  }
  const npxBin = platform === "win32" ? "npx.cmd" : "npx";
  const spec = `${meta.name}@${meta.version}`;
  return { kind: "spawn", command: npxBin, args: ["-y", spec, ...argv] };
}

function runSpawned(command, args) {
  const child = spawn(command, args, { stdio: "inherit" });
  const signals =
    process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal) => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill(signal);
      } catch {
        // Child exited between status check and signal delivery.
      }
    }
  };
  const detachSignals = () => {
    for (const sig of signals) process.off(sig, forward);
  };
  for (const sig of signals) process.on(sig, forward);
  child.on("error", (err) => {
    detachSignals();
    console.error(`antigravity-mcp plugin launcher failed (${command}): ${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    detachSignals();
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
  let plan;
  try {
    plan = resolveLaunchPlan({ pluginRoot });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  if (plan.kind === "local") {
    await import(pathToFileURL(plan.entry).href);
  } else {
    runSpawned(plan.command, plan.args);
  }
}
