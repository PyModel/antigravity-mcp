#!/usr/bin/env node
/**
 * Zero-dependency MCP server launcher for native plugin installations.
 *
 * Git-cloned plugin caches omit the gitignored `dist/` directory. Resolution order:
 *   1. Built local `dist/index.js` when its runtime dependency resolves.
 *   2. Global `antigravity-mcp` on PATH when its version matches package.json.
 *   3. `npx -y @pymodel/antigravity-mcp@<version>` pinned to this plugin's version.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_PACKAGE = "@pymodel/antigravity-mcp";
const DEFAULT_BIN = "antigravity-mcp";
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const CMD_SAFE_ARG_RE = /^[A-Za-z0-9._:@/\\-]+$/;

function resolveWindowsSystemRoot(env = process.env) {
  for (const raw of [env.SystemRoot, env.SYSTEMROOT, env.WINDIR, env.windir]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && !trimmed.includes("\0") && WINDOWS_DRIVE_ROOT.test(trimmed)) return trimmed;
  }
  return "C:\\Windows";
}

function quoteCmdToken(token, forceQuote) {
  if (/[\0\r\n]/.test(token)) {
    throw new Error("Command argument contains an unsupported control character.");
  }
  if (token.includes('"') || token.includes("%")) {
    throw new Error(
      "Command argument contains '\"' or '%' which cannot be safely passed to a Windows .cmd shim.",
    );
  }
  if (!forceQuote && token.length > 0 && !token.endsWith("\\") && CMD_SAFE_ARG_RE.test(token)) {
    return token;
  }
  const escaped = token.replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/**
 * Resolves `.cmd`/`.bat` shims for Node 20.12+/24+ on Windows (where direct
 * `spawn`/`execFileSync` throws `EINVAL`). Prefers `npx-cli.js` under
 * `node.exe` when present; otherwise routes through `cmd.exe /d /s /c`.
 */
export function resolveSpawnInvocation(
  command,
  args,
  {
    platform = process.platform,
    execPath = process.execPath,
    env = process.env,
    exists = existsSync,
  } = {},
) {
  if (platform !== "win32" || !CMD_SHIM_RE.test(command)) {
    return { command, args: [...args] };
  }
  if (path.win32.basename(command).toLowerCase() === "npx.cmd") {
    const npxCli = path.win32.join(
      path.win32.dirname(execPath),
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    );
    if (exists(npxCli)) {
      return { command: execPath, args: [npxCli, ...args] };
    }
  }
  const cmdExe = path.win32.join(resolveWindowsSystemRoot(env), "System32", "cmd.exe");
  const commandLine = `"${[quoteCmdToken(command, true), ...args.map((a) => quoteCmdToken(a, false))].join(" ")}"`;
  return {
    command: cmdExe,
    args: ["/d", "/v:off", "/s", "/c", commandLine],
    windowsVerbatimArguments: true,
  };
}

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
    const resolved = resolveSpawnInvocation(binName, ["--version"], { env });
    return execFileSync(resolved.command, resolved.args, {
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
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

const terminatedTrees = new WeakSet();

const defaultRunTaskkill = (file, args) =>
  spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5000 }).status;

/**
 * Forwards a termination signal to the spawned child process. On Windows,
 * `.cmd` shims and `npx-cli.js` run a child `node.exe` server underneath, so
 * terminate the full process tree via `System32\taskkill.exe /PID /T /F`
 * (deduplicated once exit 0 succeeds) and fall back to `child.kill(signal)`.
 */
export function forwardSignalToChild(child, signal, deps = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" && child.pid !== undefined && child.pid !== null) {
    if (terminatedTrees.has(child)) return;
    const env = deps.env ?? process.env;
    const systemRoot = resolveWindowsSystemRoot(env);
    const runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
    const status = runTaskkill(path.win32.join(systemRoot, "System32", "taskkill.exe"), [
      "/PID",
      String(child.pid),
      "/T",
      "/F",
    ]);
    if (status === 0) {
      terminatedTrees.add(child);
      return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Child exited between status check and signal delivery.
  }
}

const MAX_FAULT_ENTRIES = 50;
const MAX_FAULT_FILE_BYTES = 32 * 1024;

function launcherFaultsFile(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, DEFAULT_BIN, "faults.jsonl");
}

function recordLauncherFault(summary, { version = "unknown", code, env = process.env } = {}) {
  try {
    const file = launcherFaultsFile(env);
    const dir = path.dirname(file);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort POSIX permission hardening.
    }
    const now = Date.now();
    const cleanSummary = String(summary)
      .replace(/[\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    const cleanCode = code ? String(code).slice(0, 40) : undefined;
    let existing = [];
    try {
      const raw = readFileSync(file, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === "object") existing.push(parsed);
        } catch {
          // Ignore malformed lines.
        }
      }
    } catch {
      // File may not exist yet.
    }
    const idx = existing.findIndex(
      (e) =>
        e.category === "launcher_exit" &&
        e.component === "launcher" &&
        e.summary === cleanSummary &&
        (e.code ?? "") === (cleanCode ?? ""),
    );
    if (idx >= 0) {
      const prev = existing[idx];
      existing.splice(idx, 1);
      existing.push({
        ...prev,
        lastAt: now,
        count: (Number.isInteger(prev.count) && prev.count > 0 ? prev.count : 1) + 1,
        version: String(version).slice(0, 32),
      });
    } else {
      existing.push({
        at: now,
        lastAt: now,
        count: 1,
        category: "launcher_exit",
        component: "launcher",
        version: String(version).slice(0, 32),
        summary: cleanSummary,
        ...(cleanCode ? { code: cleanCode } : {}),
      });
    }
    while (existing.length > MAX_FAULT_ENTRIES) existing.shift();
    let body = "";
    while (existing.length > 0) {
      const candidate = `${existing.map((e) => JSON.stringify(e)).join("\n")}\n`;
      if (Buffer.byteLength(candidate, "utf8") <= MAX_FAULT_FILE_BYTES) {
        body = candidate;
        break;
      }
      existing.shift();
    }
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, file);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  } catch {
    // Fault recording must never mask the launcher's exit code.
  }
}

function describeFallbackFailure(command, code, meta) {
  const spec = meta?.version ? `${meta.name}@${meta.version}` : DEFAULT_PACKAGE;
  const isNpx = /^npx(?:\.cmd)?$/i.test(path.basename(command));
  const detail = isNpx
    ? `local dist/ is missing and no version-matched global "${DEFAULT_BIN}" was found, so the pinned fallback "${command} -y ${spec}" failed (${code}). Offline startup needs a built checkout, a matching global binary or a populated npm cache`
    : `spawned "${command}" exited with code ${code}`;
  return (
    `antigravity-mcp plugin launcher: ${detail}. ` +
    `Restore it with \`npm install -g ${spec}\` (or run \`npm ci && npm run build\` in the plugin checkout).`
  );
}

function runSpawned(command, args, meta) {
  let resolved;
  try {
    resolved = resolveSpawnInvocation(command, args);
  } catch (err) {
    const msg = `antigravity-mcp plugin launcher failed (${command}): ${err instanceof Error ? err.message : String(err)}`;
    console.error(msg);
    recordLauncherFault(msg, { version: meta?.version, code: "RESOLVE_ERR" });
    process.exit(1);
  }
  const child = spawn(resolved.command, resolved.args, {
    stdio: "inherit",
    ...(/^npx(?:\.cmd)?$/i.test(path.basename(command))
      ? {
          env: {
            ...process.env,
            npm_config_prefer_offline:
              process.env.npm_config_prefer_offline ??
              process.env.NPM_CONFIG_PREFER_OFFLINE ??
              "true",
          },
        }
      : {}),
    windowsHide: true,
    ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
  });
  const signals =
    process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const forward = (signal) => forwardSignalToChild(child, signal);
  const detachSignals = () => {
    for (const sig of signals) process.off(sig, forward);
  };
  for (const sig of signals) process.on(sig, forward);
  child.on("error", (err) => {
    detachSignals();
    const msg = describeFallbackFailure(command, err.code ?? "SPAWN_ERR", meta);
    console.error(msg);
    recordLauncherFault(msg, { version: meta?.version, code: err.code ?? "SPAWN_ERR" });
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    detachSignals();
    if (signal) {
      try {
        process.kill(process.pid, signal);
      } catch {
        process.exit(1);
      }
      return;
    }
    if (code !== null && code !== 0) {
      const msg = describeFallbackFailure(command, code, meta);
      console.error(msg);
      recordLauncherFault(msg, { version: meta?.version, code: `EXIT_${code}` });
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
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    recordLauncherFault(msg, { code: "PLAN_ERR" });
    process.exit(1);
  }
  if (plan.kind === "local") {
    await import(pathToFileURL(plan.entry).href);
  } else {
    runSpawned(plan.command, plan.args, readPluginPackageMeta(pluginRoot));
  }
}
