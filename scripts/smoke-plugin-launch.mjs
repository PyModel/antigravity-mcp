#!/usr/bin/env node
/**
 * Starts the Claude Code plugin the way a user's machine does and requires MCP
 * `initialize` to report this package's version.
 *
 * The plugin cache is a git checkout without `dist/`, so the launcher must fetch the
 * published release. Each condition below once broke or misled that path:
 *   - the git-tracked tree only, started with the command from `.claude-plugin/mcp.json`;
 *   - an inherited `npm_config_prefer_offline=true` (2.10.0 failed with ETARGET);
 *   - a working directory that is a checkout of this package, with a stale global
 *     `antigravity-mcp` on PATH (npx ran the stale binary);
 *   - a second start with the registry unreachable and npm unusable (it must not need npm).
 *
 * Usage: node scripts/smoke-plugin-launch.mjs [--skip-unpublished]
 * `--skip-unpublished` exits 0 when npm does not serve this version yet (a release PR).
 * The release workflow runs it without the flag before it moves `stable`.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const START_TIMEOUT_MS = 240_000;
const STALE_GLOBAL_VERSION = "0.0.1";

const root = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const spec = `${pkg.name}@${pkg.version}`;

/**
 * True when npm serves this version, false only when the registry confirms it does not
 * (E404). Any other lookup failure throws, so a registry outage cannot turn the gate into
 * a skip.
 */
function isPublished() {
  const res = spawnSync("npm", ["view", spec, "version", "--prefer-online"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  if (res.status === 0 && res.stdout.trim() === pkg.version) return true;
  if (res.status !== 0 && /\bcode E404\b/.test(res.stderr)) return false;
  throw new Error(
    `cannot tell whether npm serves ${spec} (status ${res.status ?? res.signal ?? res.error?.code}): ${res.stderr.trim().slice(-400)}`,
  );
}

/** Copies the git-tracked tree: what a git-based plugin install receives (no dist/). */
function copyTrackedTree(dest) {
  const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  for (const file of files) {
    const from = path.join(root, file);
    if (!existsSync(from)) continue;
    mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    copyFileSync(from, path.join(dest, file));
  }
  if (existsSync(path.join(dest, "dist"))) throw new Error("tracked tree unexpectedly has dist/");
}

function pluginCommand(pluginRoot) {
  const config = JSON.parse(
    readFileSync(path.join(pluginRoot, ".claude-plugin", "mcp.json"), "utf8"),
  );
  const server = config.mcpServers?.antigravity;
  if (!server?.command) throw new Error(".claude-plugin/mcp.json has no antigravity server");
  const expand = (s) => s.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot);
  return { command: expand(server.command), args: (server.args ?? []).map(expand) };
}

function writeExecutable(file, body) {
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
}

/** Starts the server, sends `initialize`, and returns the reported server version. */
function initialize({ command, args }, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const finish = (fn, value) => {
      clearTimeout(timer);
      child.kill("SIGTERM");
      fn(value);
    };
    const timer = setTimeout(
      () =>
        finish(reject, new Error(`no initialize response in ${START_TIMEOUT_MS} ms\n${stderr}`)),
      START_TIMEOUT_MS,
    );
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      stdout += d;
      for (const line of stdout.split("\n")) {
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1) {
          const version = msg.result?.serverInfo?.version;
          if (version) finish(resolve, version);
          else finish(reject, new Error(`initialize failed: ${line}`));
          return;
        }
      }
    });
    child.on("exit", (code) =>
      finish(reject, new Error(`server exited (${code}) before initialize\n${stderr}`)),
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "smoke-plugin-launch", version: "0" },
        },
      })}\n`,
    );
  });
}

if (process.platform === "win32") {
  console.log("Plugin launch smoke skipped: the fixture uses POSIX shell stubs.");
  process.exit(0);
}
if (process.argv.includes("--skip-unpublished") && !isPublished()) {
  console.log(`Plugin launch smoke skipped: npm does not serve ${spec} yet.`);
  process.exit(0);
}

const temp = mkdtempSync(path.join(tmpdir(), "agy-plugin-launch-"));
try {
  const pluginRoot = path.join(temp, "plugin");
  copyTrackedTree(pluginRoot);
  const launch = pluginCommand(pluginRoot);

  const checkout = path.join(temp, "checkout");
  mkdirSync(checkout);
  writeFileSync(
    path.join(checkout, "package.json"),
    JSON.stringify({ name: pkg.name, version: pkg.version }),
  );

  const staleBin = path.join(temp, "stale-bin");
  mkdirSync(staleBin);
  writeExecutable(path.join(staleBin, "antigravity-mcp"), `echo ${STALE_GLOBAL_VERSION}`);

  const userconfig = path.join(temp, "npmrc");
  writeFileSync(userconfig, "");
  const env = {
    HOME: process.env.HOME ?? temp,
    PATH: [staleBin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    XDG_CACHE_HOME: path.join(temp, "xdg"),
    npm_config_cache: path.join(temp, "npm-cache"),
    npm_config_userconfig: userconfig,
    npm_config_prefer_offline: "true",
  };

  const coldStart = Date.now();
  const cold = await initialize(launch, checkout, env);
  if (cold !== pkg.version) throw new Error(`cold start served ${cold}, expected ${pkg.version}`);
  console.log(`cold start: ${cold} in ${Date.now() - coldStart} ms`);

  // Warm start: the registry is unreachable and npm fails if anything calls it.
  const npmTrap = path.join(temp, "npm-trap");
  mkdirSync(npmTrap);
  writeExecutable(
    path.join(npmTrap, "npm"),
    'echo "npm must not run on a warm start" >&2; exit 97',
  );
  const unreachable = "http://127.0.0.1:9";
  const warmStart = Date.now();
  const warm = await initialize(launch, checkout, {
    ...env,
    PATH: `${npmTrap}${path.delimiter}${env.PATH}`,
    npm_config_offline: "true",
    npm_config_proxy: unreachable,
    npm_config_https_proxy: unreachable,
    http_proxy: unreachable,
    https_proxy: unreachable,
  });
  if (warm !== pkg.version) throw new Error(`warm start served ${warm}, expected ${pkg.version}`);
  console.log(`warm offline start: ${warm} in ${Date.now() - warmStart} ms`);
  console.log(`Plugin launch smoke passed: ${spec}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
