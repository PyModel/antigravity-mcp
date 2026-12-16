#!/usr/bin/env node
/**
 * Zero-dependency MCP server launcher for native plugin installations.
 *
 * Git-cloned plugin caches omit the gitignored `dist/` directory. Resolution order:
 *   1. Built local `dist/index.js` when its runtime dependency resolves.
 *   2. The prebuilt, self-contained `plugin-runtime/index.js` that release.yml commits to
 *      the `stable` branch, only when its manifest names exactly this package and version
 *      and every file matches its recorded sha256. A cold start then needs no npm and no
 *      network. A rejected bundle is recorded as a fault and never run.
 *   3. The launcher-managed runtime for exactly this plugin's version, installed earlier
 *      under `<cache>/antigravity-mcp/runtime/<version>`.
 *   4. Global `antigravity-mcp` on PATH when its version matches package.json.
 *   5. Install the pinned version into that managed runtime, then run it.
 *
 * The launcher does not use `npx`. npx resolves a spec against the caller's working
 * directory and global tree, so inside this package's own checkout it ran a stale global
 * binary. With `prefer-offline` it trusted a cached packument that predated a new
 * release and failed with `ETARGET`. A managed-runtime hit needs no npm call, so later
 * starts also work offline.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_PACKAGE = "@pymodel/antigravity-mcp";
const DEFAULT_BIN = "antigravity-mcp";
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const RUNTIME_DEPENDENCY_PACKAGE = "@modelcontextprotocol/server";
const RUNTIME_DEPENDENCY = `${RUNTIME_DEPENDENCY_PACKAGE}/stdio`;
const RUNTIME_INSTALL_TIMEOUT_MS = 5 * 60_000;
const RUNTIME_VERSIONS_KEPT = 3;
const RUNTIME_STAGE_PREFIX = ".stage-";
const RUNTIME_STAGE_MAX_AGE_MS = 60 * 60_000;
const RUNTIME_LOCK_WAIT_MS = 30_000;
const RUNTIME_LOCK_STALE_MS = 2 * 60_000;
const NPM_CLI_SCRIPTS = { "npm.cmd": "npm-cli.js", "npx.cmd": "npx-cli.js" };
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const CMD_SHIM_RE = /\.(?:cmd|bat)$/i;
const CMD_SAFE_ARG_RE = /^[A-Za-z0-9._:@/\\-]+$/;
export const PREBUILT_DIR = "plugin-runtime";
export const PREBUILT_MANIFEST = "manifest.json";
const PREBUILT_SCHEMA = 1;
// Forward-slash relative paths only: no absolute, drive, UNC, `..` or backslash forms.
const PREBUILT_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TRACE_ENV = "ANTIGRAVITY_MCP_LAUNCHER_TRACE";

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
 * `spawn`/`execFileSync` throws `EINVAL`). Prefers npm's own `npm-cli.js` /
 * `npx-cli.js` under `node.exe` when present; otherwise routes through `cmd.exe /d /s /c`.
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
  const npmCliScript = NPM_CLI_SCRIPTS[path.win32.basename(command).toLowerCase()];
  if (npmCliScript) {
    const cli = path.win32.join(
      path.win32.dirname(execPath),
      "node_modules",
      "npm",
      "bin",
      npmCliScript,
    );
    if (exists(cli)) {
      return { command: execPath, args: [cli, ...args] };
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
    if (!PACKAGE_NAME_RE.test(name)) {
      return { name, version: undefined, error: `invalid package name in ${pkgPath}` };
    }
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

/** True when `packageRoot` holds a built entry whose runtime dependency resolves from it. */
function isRunnablePackage(packageRoot) {
  if (!existsSync(path.join(packageRoot, "dist", "index.js"))) return false;
  let dependencies;
  try {
    createRequire(path.join(packageRoot, "package.json")).resolve(RUNTIME_DEPENDENCY);
    const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
    dependencies = Object.keys(manifest?.dependencies ?? {});
  } catch {
    return false;
  }
  // The bundle keeps its dependencies external, so a tree missing any of them (for
  // example, one removed by a cache cleaner) fails at import and must not be selected.
  return dependencies.every((name) => hasInstalledPackage(packageRoot, name));
}

/** Node's lookup: `node_modules/<name>` in `fromDir` or any ancestor. */
function hasInstalledPackage(fromDir, name) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const manifest = path.join(dir, "node_modules", ...name.split("/"), "package.json");
    if (existsSync(manifest)) {
      // Node resolves to the nearest copy, so a damaged one (e.g. emptied by a cache
      // cleaner: ERR_INVALID_PACKAGE_CONFIG at import) is not saved by a later ancestor.
      try {
        return JSON.parse(readFileSync(manifest, "utf8"))?.name === name;
      } catch {
        return false;
      }
    }
    if (path.dirname(dir) === dir) return false;
  }
}

/** Best-effort removal: cleanup must never fail a start whose runtime is already usable. */
function removeQuietly(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left for a later prune; a permission error here changes no launch outcome.
  }
}

export function runtimeCacheRoot(env = process.env) {
  const base = env.XDG_CACHE_HOME || path.join(homedir(), ".cache");
  return path.join(base, DEFAULT_BIN, "runtime");
}

/**
 * Returns the entry of a complete install of exactly `meta.name@meta.version` under
 * `runtimeDir`, or undefined, so a directory holding any other release is never run.
 *
 * The check reads files and never asks Node's module resolver. The resolver caches
 * package.json lookups per process, so a lookup made while the directory was broken (a
 * cache cleaner removed part of it) made the import of the install that replaced it fail
 * in the same process, and the first start after the repair exited 1.
 */
export function managedRuntimeEntry(runtimeDir, meta) {
  const packageRoot = path.join(runtimeDir, "node_modules", ...meta.name.split("/"));
  let installed;
  try {
    installed = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (installed?.name !== meta.name || installed?.version !== meta.version) return undefined;
  const entry = path.join(packageRoot, "dist", "index.js");
  if (!existsSync(entry)) return undefined;
  // The bundle keeps its dependencies external: a tree missing any of them fails at import.
  const deps = new Set([RUNTIME_DEPENDENCY_PACKAGE, ...Object.keys(installed.dependencies ?? {})]);
  return [...deps].every((name) => hasInstalledPackage(packageRoot, name)) ? entry : undefined;
}

function findManagedRuntime(meta, env) {
  return managedRuntimeEntry(path.join(runtimeCacheRoot(env), meta.version), meta);
}

function prebuiltFailure(error, code) {
  return { error: `${PREBUILT_DIR}/ rejected: ${error}`, code };
}

/**
 * Pure diagnostic for an already-rejected file: true only when `body` equals the recorded
 * bytes after Git LF->CRLF conversion. Callers still reject the bundle with PREBUILT_SHA.
 */
function isCrlfOnlyMismatch(body, expected) {
  if (body.length <= expected.bytes) return false;
  let crlfCount = 0;
  for (let i = 0; i < body.length - 1; i++) {
    if (body[i] === 0x0d && body[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0 || body.length - crlfCount !== expected.bytes) return false;
  const normalized = Buffer.allocUnsafe(expected.bytes);
  let w = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === 0x0d && i + 1 < body.length && body[i + 1] === 0x0a) continue;
    normalized[w++] = body[i];
  }
  return createHash("sha256").update(normalized).digest("hex") === expected.sha256;
}

/**
 * Checks the prebuilt runtime under `<pluginRoot>/plugin-runtime`. Returns undefined when
 * there is none, `{ entry }` when its manifest names exactly `meta.name@meta.version` and
 * every listed file matches its size and sha256, or `{ error, code }` otherwise.
 *
 * The hashes catch a partial checkout, a cache cleaner or a bundle left from another
 * release. They are not a signature: whoever can write the plugin root can also edit
 * this launcher.
 */
export function verifyPrebuiltRuntime(pluginRoot, meta) {
  const dir = path.join(pluginRoot, PREBUILT_DIR);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(dir, PREBUILT_MANIFEST), "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT" && !existsSync(dir)) return undefined;
    return prebuiltFailure(
      `cannot read ${PREBUILT_MANIFEST} (${err?.code ?? "invalid JSON"})`,
      "PREBUILT_MANIFEST",
    );
  }
  const files = manifest?.files;
  if (
    manifest?.schema !== PREBUILT_SCHEMA ||
    typeof manifest.name !== "string" ||
    typeof manifest.version !== "string" ||
    typeof manifest.entry !== "string" ||
    !files ||
    typeof files !== "object" ||
    Array.isArray(files) ||
    !Object.hasOwn(files, manifest.entry)
  ) {
    return prebuiltFailure(`${PREBUILT_MANIFEST} has an unknown shape`, "PREBUILT_MANIFEST");
  }
  if (manifest.name !== meta.name || manifest.version !== meta.version) {
    return prebuiltFailure(
      `it was built for ${manifest.name}@${manifest.version}, not ${meta.name}@${meta.version}`,
      "PREBUILT_VERSION",
    );
  }
  for (const [file, expected] of Object.entries(files)) {
    if (
      !PREBUILT_FILE_RE.test(file) ||
      file.split("/").includes("..") ||
      typeof expected?.sha256 !== "string" ||
      !SHA256_RE.test(expected.sha256) ||
      !Number.isSafeInteger(expected?.bytes)
    ) {
      return prebuiltFailure(
        `${PREBUILT_MANIFEST} lists an invalid file entry`,
        "PREBUILT_MANIFEST",
      );
    }
    let body;
    try {
      body = readFileSync(path.join(dir, ...file.split("/")));
    } catch (err) {
      return prebuiltFailure(`${file} is unreadable (${err?.code ?? "error"})`, "PREBUILT_MISSING");
    }
    const actual = createHash("sha256").update(body).digest("hex");
    if (body.length !== expected.bytes || actual !== expected.sha256) {
      const hint = isCrlfOnlyMismatch(body, expected)
        ? " (CRLF line endings; refresh the plugin checkout)"
        : "";
      return prebuiltFailure(`${file} does not match its recorded sha256${hint}`, "PREBUILT_SHA");
    }
  }
  return { entry: path.join(dir, ...manifest.entry.split("/")) };
}

/** Keeps the newest few releases (a running older session may still need its files). */
export function pruneManagedRuntimes(root, keepVersion, now = Date.now()) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return;
  }
  const versions = [];
  for (const entry of entries) {
    const dir = path.join(root, entry.name);
    let mtimeMs;
    try {
      mtimeMs = statSync(dir).mtimeMs;
    } catch {
      continue;
    }
    if (entry.name.startsWith(RUNTIME_STAGE_PREFIX)) {
      // A stage this old belongs to a killed install; a live install finishes far sooner.
      if (now - mtimeMs > RUNTIME_STAGE_MAX_AGE_MS) removeQuietly(dir);
    } else if (entry.name !== keepVersion && SEMVER_RE.test(entry.name)) {
      versions.push({ dir, mtimeMs });
    }
  }
  versions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { dir } of versions.slice(RUNTIME_VERSIONS_KEPT - 1)) {
    removeQuietly(dir);
  }
}

/**
 * Renames a complete stage to `finalDir`. A `finalDir` that is not a runnable install of
 * this release (for example, partly removed by a cache cleaner) is moved aside under the
 * stage prefix for pruning, so it cannot block every later start. A runnable `finalDir`
 * belongs to a concurrent launcher that won the rename and is left in place.
 */
function placeStage(stage, finalDir, meta) {
  try {
    renameSync(stage, finalDir);
    return true;
  } catch {
    // finalDir exists: replace it below only if it is still broken.
  }
  // Only a lock holder ever moves an existing finalDir, and it rechecks validity under the
  // lock, so a runtime another launcher just published (and may be importing) is never
  // moved. A lock-free rename above can only fill an absent finalDir.
  const placed = withRuntimeLock(path.dirname(finalDir), meta.version, () => {
    if (managedRuntimeEntry(finalDir, meta)) return false;
    const aside = `${path.join(path.dirname(finalDir), RUNTIME_STAGE_PREFIX)}${meta.version}-broken-${randomBytes(4).toString("hex")}`;
    try {
      if (existsSync(finalDir)) renameSync(finalDir, aside);
      renameSync(stage, finalDir);
      return true;
    } catch {
      return false;
    } finally {
      removeQuietly(aside);
    }
  });
  return placed === true;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Runs `fn` while holding `<root>/.lock-<version>` (mkdir is atomic), and returns its
 * result, or undefined if the lock stays busy for RUNTIME_LOCK_WAIT_MS. A lock older than
 * RUNTIME_LOCK_STALE_MS belongs to a killed launcher and is taken over.
 */
function withRuntimeLock(root, version, fn) {
  const lock = path.join(root, `.lock-${version}`);
  const deadline = Date.now() + RUNTIME_LOCK_WAIT_MS;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (err) {
      if (err.code !== "EEXIST") return undefined;
    }
    try {
      if (Date.now() - statSync(lock).mtimeMs > RUNTIME_LOCK_STALE_MS) {
        removeQuietly(lock);
        continue;
      }
    } catch {
      continue;
    }
    if (Date.now() > deadline) return undefined;
    sleepSync(50);
  }
  try {
    return fn();
  } finally {
    removeQuietly(lock);
  }
}

function describeNpmFailure(result, spec) {
  if (result.error) {
    const code = result.error.code ?? "SPAWN_ERR";
    return { error: `npm could not run (${code})`, code };
  }
  const outcome = result.status ?? result.signal;
  return { error: `npm install ${spec} failed (exit ${outcome})`, code: `EXIT_${outcome}` };
}

/**
 * Installs exactly `meta.name@meta.version` into the managed runtime cache and returns
 * `{ entry }` or `{ error, code }`.
 *
 * npm output goes to stderr only, because stdout carries the MCP protocol.
 * `--prefer-online` revalidates the packument, so a cache written before this release
 * cannot cause `ETARGET`. npm installs into a private stage that is then renamed into
 * place. Concurrent launchers therefore never see a partial tree. When another launcher
 * wins the rename, its complete install is used.
 */
export function installManagedRuntime(
  meta,
  { env = process.env, platform = process.platform, run = spawnSync } = {},
) {
  const spec = `${meta.name}@${meta.version}`;
  const root = runtimeCacheRoot(env);
  const finalDir = path.join(root, meta.version);
  let stage;
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    stage = mkdtempSync(path.join(root, `${RUNTIME_STAGE_PREFIX}${meta.version}-`));
    const manifest = { private: true, dependencies: { [meta.name]: meta.version } };
    writeFileSync(path.join(stage, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (err) {
    if (stage) removeQuietly(stage);
    return {
      error: `cannot prepare the runtime cache (${err.code ?? err.message})`,
      code: "CACHE",
    };
  }
  const npmArgs = [
    "install",
    "--prefix",
    stage,
    "--prefer-online",
    "--prefer-offline=false",
    // An inherited `offline=true` (env or .npmrc) would refuse the registry outright.
    "--offline=false",
    "--ignore-scripts",
    "--omit=dev",
    "--global=false",
    "--dry-run=false",
    "--no-audit",
    "--no-fund",
    "--no-update-notifier",
  ];
  let result;
  try {
    const resolved = resolveSpawnInvocation(platform === "win32" ? "npm.cmd" : "npm", npmArgs, {
      platform,
      env,
    });
    result = run(resolved.command, resolved.args, {
      cwd: stage,
      env,
      stdio: ["ignore", 2, 2],
      timeout: RUNTIME_INSTALL_TIMEOUT_MS,
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (err) {
    result = { error: err };
  }
  let failure;
  if (result.error || result.status !== 0) {
    failure = describeNpmFailure(result, spec);
  } else if (!managedRuntimeEntry(stage, meta)) {
    failure = { error: `npm install ${spec} produced no runnable package`, code: "INCOMPLETE" };
  }
  if (failure) {
    removeQuietly(stage);
    return failure;
  }
  if (!placeStage(stage, finalDir, meta)) {
    removeQuietly(stage);
    const winner = managedRuntimeEntry(finalDir, meta);
    if (winner) return { entry: winner };
    return { error: `cannot move the new install into ${finalDir}`, code: "RENAME" };
  }
  pruneManagedRuntimes(root, meta.version);
  const entry = managedRuntimeEntry(finalDir, meta);
  return entry
    ? { entry }
    : { error: `the install in ${finalDir} is not runnable`, code: "INCOMPLETE" };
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

// Recorded as `launcher_exit`: a server rewriting the fault log keeps only the categories it
// knows, and every released server knows this one.
function reportRejectedPrebuilt(message, code, meta, env) {
  console.error(message);
  recordLauncherFault(message, { version: meta.version, code, env });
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
  hasLocal = isRunnablePackage,
  findPrebuilt = verifyPrebuiltRuntime,
  findManaged = findManagedRuntime,
  probeGlobal = probeGlobalBinaryVersion,
  reportFault = reportRejectedPrebuilt,
}) {
  if (hasLocal(pluginRoot)) {
    return { kind: "local", source: "dist", entry: path.join(pluginRoot, "dist", "index.js") };
  }
  const meta = readPluginPackageMeta(pluginRoot);
  if (meta.error || !meta.version) {
    throw new Error(
      `antigravity-mcp plugin launcher: invalid package.json (${meta.error ?? "missing version"}); cannot select a version-matched fallback runtime.`,
    );
  }
  const prebuilt = findPrebuilt(pluginRoot, meta);
  if (prebuilt?.entry) {
    return { kind: "local", source: "prebuilt", entry: prebuilt.entry };
  }
  if (prebuilt?.error) {
    reportFault(
      `antigravity-mcp plugin launcher: ${prebuilt.error}; trying the next runtime.`,
      prebuilt.code,
      meta,
      env,
    );
  }
  const managedEntry = findManaged(meta, env);
  if (managedEntry) {
    return { kind: "local", source: "managed", entry: managedEntry };
  }
  const globalBin = platform === "win32" ? `${DEFAULT_BIN}.cmd` : DEFAULT_BIN;
  const globalVersion = probeGlobal(globalBin, env);
  if (globalVersion && globalVersion === meta.version) {
    return { kind: "spawn", source: "global", command: globalBin, args: [...argv] };
  }
  return { kind: "install", meta: { name: meta.name, version: meta.version } };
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

function restoreHint(meta) {
  const spec = meta?.version ? `${meta.name}@${meta.version}` : DEFAULT_PACKAGE;
  return `Restore it with \`npm install -g ${spec}\` (or run \`npm ci && npm run build\` in the plugin checkout).`;
}

function describeFallbackFailure(command, code, meta) {
  return `antigravity-mcp plugin launcher: spawned "${command}" exited with code ${code}. ${restoreHint(meta)}`;
}

function describeInstallFailure(error, meta) {
  return (
    `antigravity-mcp plugin launcher: local dist/ is missing, no verified prebuilt runtime or version-matched global "${DEFAULT_BIN}" was found, ` +
    `and installing ${meta.name}@${meta.version} into the launcher runtime cache failed: ${error}. ` +
    `Installs from the stable branch carry a prebuilt runtime and need no registry; other checkouts need npm registry access once per release. ${restoreHint(meta)}`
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
    relayChildExit(
      { code, signal },
      {
        onFailure: (exitCode) => {
          const msg = describeFallbackFailure(command, exitCode, meta);
          console.error(msg);
          recordLauncherFault(msg, { version: meta?.version, code: `EXIT_${exitCode}` });
        },
      },
    );
  });
}

/**
 * Ends the launcher the way its spawned server ended: re-raises the child's signal, or
 * exits with its code after `onFailure` reports a non-zero exit. Windows cannot re-raise
 * some signals (SIGHUP throws ENOSYS), so a failed re-raise exits 1.
 */
export function relayChildExit({ code, signal }, deps = {}) {
  const exit = deps.exit ?? ((c) => process.exit(c));
  const reraise = deps.reraise ?? ((s) => process.kill(process.pid, s));
  if (signal) {
    try {
      reraise(signal);
    } catch {
      exit(1);
    }
    return;
  }
  if (code !== null && code !== 0) deps.onFailure?.(code);
  exit(code ?? 0);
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
  if (plan.kind === "install") {
    const installed = installManagedRuntime(plan.meta);
    if (!installed.entry) {
      const msg = describeInstallFailure(installed.error, plan.meta);
      console.error(msg);
      recordLauncherFault(msg, { version: plan.meta.version, code: `INSTALL_${installed.code}` });
      process.exit(1);
    }
    plan = { kind: "local", source: "install", entry: installed.entry };
  }
  if (process.env[TRACE_ENV] === "1") {
    console.error(
      `antigravity-mcp plugin launcher: source=${plan.source} entry=${plan.entry ?? plan.command}`,
    );
  }
  if (plan.kind === "local") {
    await import(pathToFileURL(plan.entry).href);
  } else {
    runSpawned(plan.command, plan.args, readPluginPackageMeta(pluginRoot));
  }
}
