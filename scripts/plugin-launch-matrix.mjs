/**
 * Fault-injection cells for scripts/smoke-plugin-launch.mjs.
 *
 * Each cell starts the Claude Code plugin the way a user's machine does: the git-tracked
 * tree (no dist/), the command from `.claude-plugin/mcp.json`, and one combination of
 *   - tree:    `stable` (tracked tree plus the prebuilt runtime that release.yml commits),
 *              `tag` (tracked tree only), or a stable tree whose bundle is corrupt;
 *   - cwd:     a neutral directory, or a checkout of this package;
 *   - global:  no `antigravity-mcp` on PATH, a stale one, or one of the pinned version;
 *   - npm:     prefer-offline or offline from the environment or from .npmrc files;
 *   - cache:   cold, warm, stale (another release under this version's directory), or
 *              corrupt (partly deleted);
 *   - network: open (npm runs through a logging wrapper) or blocked (proxies point at
 *              127.0.0.1:9 and `npm`/`npx` are traps that exit 97).
 * A cell passes only when every check holds: the served version, protocol-only stdout,
 * the npm budget, no npx, the stale global never running, the expected source and faults.
 */
import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const BLOCKED_PROXY = "http://127.0.0.1:9";
export const STALE_VERSION = "0.0.1";
export const TRACE_ENV = "ANTIGRAVITY_MCP_LAUNCHER_TRACE";
const SERVE_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 240_000;
const PIPE_CLOSE_GRACE_MS = 5_000;

const CWDS = ["neutral", "checkout"];
const GLOBALS = ["none", "stale", "match"];
const NPMRCS = ["none", "env-prefer-offline", "env-offline", "file-prefer-offline", "file-offline"];

const prebuilt = { serve: true, source: "prebuilt", npm: 0 };

/** The full matrix. `needs` names preconditions: `published` (npm serves the version). */
export function matrixCells() {
  const cells = [];
  const add = (cell) => cells.push({ needs: [], ...cell, id: `${cell.group}-${cells.length + 1}` });
  // Stable tree, cold cache, network blocked: zero npm and zero network whatever else
  // the machine carries.
  for (const cwd of CWDS) {
    for (const global of GLOBALS) {
      for (const npmrc of NPMRCS) {
        add({
          group: "stable",
          tree: "stable",
          cwd,
          global,
          npmrc,
          cache: "cold",
          network: "blocked",
          expect: prebuilt,
        });
      }
    }
  }
  for (const cache of ["warm", "stale", "corrupt"]) {
    add({
      group: "stable",
      tree: "stable",
      cwd: "checkout",
      global: "stale",
      npmrc: "env-prefer-offline",
      cache,
      network: "blocked",
      expect: prebuilt,
    });
  }
  // With npm and the registry available, a stable cold start still calls neither.
  add({
    group: "stable",
    tree: "stable",
    cwd: "checkout",
    global: "stale",
    npmrc: "file-prefer-offline",
    cache: "cold",
    network: "open",
    expect: prebuilt,
  });
  add({
    group: "stable",
    tree: "stable",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "cold",
    network: "open",
    expect: prebuilt,
  });
  // Fresh Git checkout with Windows CRLF filters (core.autocrlf=true, core.eol=crlf):
  // root .gitattributes must keep plugin-runtime/ byte-exact across two offline starts.
  add({
    group: "stable",
    tree: "stable-autocrlf",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "cold",
    network: "blocked",
    expect: { ...prebuilt, noFaults: true },
    then: { network: "blocked", expect: { ...prebuilt, noFaults: true } },
  });

  // A bundle whose bytes no longer match the manifest is never run; the launcher records
  // a fault and falls through to the next runtime, and never to a stale one.
  const refused = (faults) => ({ serve: false, faults });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "cold",
    network: "blocked",
    expect: refused(["PREBUILT_SHA", "INSTALL_"]),
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "cold",
    network: "blocked",
    expect: refused(["PREBUILT_SHA", "INSTALL_"]),
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "checkout",
    global: "stale",
    npmrc: "file-offline",
    cache: "warm",
    network: "blocked",
    expect: { serve: true, source: "managed", npm: 0, faults: ["PREBUILT_SHA"] },
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "neutral",
    global: "match",
    npmrc: "env-offline",
    cache: "cold",
    network: "blocked",
    expect: { serve: true, source: "global", npm: 0, faults: ["PREBUILT_SHA"] },
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "corrupt",
    network: "blocked",
    expect: refused(["PREBUILT_SHA", "INSTALL_"]),
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-sha",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "cold",
    network: "open",
    needs: ["published"],
    expect: { serve: true, source: "install", npm: 1, faults: ["PREBUILT_SHA"] },
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-version",
    cwd: "checkout",
    global: "stale",
    npmrc: "none",
    cache: "warm",
    network: "blocked",
    expect: { serve: true, source: "managed", npm: 0, faults: ["PREBUILT_VERSION"] },
  });
  add({
    group: "corrupt-bundle",
    tree: "stable-bad-version",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "cold",
    network: "blocked",
    expect: refused(["PREBUILT_VERSION", "INSTALL_"]),
  });

  // Tag tree (no bundle): the managed runtime path that a non-stable checkout uses.
  const install = { serve: true, source: "install", npm: 1 };
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "cold",
    network: "open",
    needs: ["published"],
    expect: install,
    then: { network: "blocked", expect: { serve: true, source: "managed", npm: 0 } },
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "file-prefer-offline",
    cache: "cold",
    network: "open",
    needs: ["published"],
    expect: install,
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "neutral",
    global: "none",
    npmrc: "env-offline",
    cache: "cold",
    network: "open",
    needs: ["published"],
    expect: install,
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "neutral",
    global: "none",
    npmrc: "file-offline",
    cache: "cold",
    network: "open",
    needs: ["published"],
    expect: install,
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "warm",
    network: "blocked",
    expect: { serve: true, source: "managed", npm: 0 },
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "none",
    cache: "corrupt",
    network: "open",
    needs: ["published"],
    expect: install,
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "corrupt",
    network: "blocked",
    expect: refused(["INSTALL_"]),
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "neutral",
    global: "none",
    npmrc: "none",
    cache: "stale",
    network: "blocked",
    expect: refused(["INSTALL_"]),
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "stale",
    network: "open",
    needs: ["published"],
    expect: install,
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "match",
    npmrc: "env-prefer-offline",
    cache: "cold",
    network: "blocked",
    expect: { serve: true, source: "global", npm: 0 },
  });
  add({
    group: "tag",
    tree: "tag",
    cwd: "checkout",
    global: "stale",
    npmrc: "env-prefer-offline",
    cache: "cold",
    network: "blocked",
    expect: refused(["INSTALL_"]),
  });
  return cells;
}

export function describeCell(cell) {
  return `${cell.tree} cwd=${cell.cwd} global=${cell.global} npm=${cell.npmrc} cache=${cell.cache} net=${cell.network}`;
}

function writeShell(file, lines) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, ["#!/bin/sh", ...lines].join("\n") + "\n");
  chmodSync(file, 0o755);
}

const sh = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

/** npm/npx traps (blocked network) or logging wrappers around the real tools (open). */
function writeNpmTools(dir, log, network, realTools) {
  for (const tool of ["npm", "npx"]) {
    const record = `printf '%s\\n' ${sh(tool)}" $*" >> ${sh(log)}`;
    writeShell(
      path.join(dir, tool),
      network === "blocked"
        ? [record, `echo ${sh(`${tool} is trapped: this cell allows no npm`)} >&2`, "exit 97"]
        : [record, `exec ${sh(realTools[tool])} "$@"`],
    );
  }
}

/** A global `antigravity-mcp` that serves `serverDir`'s version and logs every real run. */
function writeGlobal(dir, serverDir, log) {
  writeShell(path.join(dir, "antigravity-mcp"), [
    `if [ "$1" != "--version" ]; then printf 'run %s\\n' "$*" >> ${sh(log)}; fi`,
    `exec ${sh(process.execPath)} ${sh(path.join(serverDir, "plugin-runtime", "index.js"))} "$@"`,
  ]);
}

/**
 * Writes a managed runtime install of `version` whose entry is the bundle at `bundleFile`.
 * The stub `@modelcontextprotocol/server` only satisfies the launcher's resolution check;
 * the self-contained bundle imports nothing.
 */
export function writeManagedRuntime(runtimeDir, name, version, bundleFile) {
  const pkg = path.join(runtimeDir, "node_modules", ...name.split("/"));
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version, type: "module" }));
  copyFileSync(bundleFile, path.join(pkg, "dist", "index.js"));
  const server = path.join(runtimeDir, "node_modules", "@modelcontextprotocol", "server");
  mkdirSync(server, { recursive: true });
  writeFileSync(
    path.join(server, "package.json"),
    JSON.stringify({
      name: "@modelcontextprotocol/server",
      type: "module",
      exports: { "./stdio": "./stdio.js" },
    }),
  );
  writeFileSync(path.join(server, "stdio.js"), "export {};\n");
}

function writeNpmrc(file, npmrc) {
  const setting = {
    "file-prefer-offline": "prefer-offline=true\n",
    "file-offline": "offline=true\n",
  }[npmrc];
  writeFileSync(file, setting ?? "");
}

/** Builds the isolated machine one cell (or phase) runs on. */
export function buildWorld(ctx, cell, dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const logs = { npm: path.join(dir, "npm.log"), global: path.join(dir, "global.log") };
  const toolsDir = path.join(dir, "tools");
  writeNpmTools(toolsDir, logs.npm, cell.network, ctx.realTools);
  const bins = [toolsDir];
  if (cell.global !== "none") {
    const globalDir = path.join(dir, "global-bin");
    writeGlobal(
      globalDir,
      cell.global === "stale" ? ctx.staleServer : ctx.matchServer,
      logs.global,
    );
    bins.push(globalDir);
  }
  let cwd = path.join(dir, "work");
  mkdirSync(cwd);
  if (cell.cwd === "checkout") {
    cwd = path.join(dir, "checkout");
    mkdirSync(cwd);
    copyFileSync(path.join(ctx.trees[cell.tree], "package.json"), path.join(cwd, "package.json"));
    writeNpmrc(path.join(cwd, ".npmrc"), cell.npmrc);
  }
  // Only `node` from the Node install: its bin directory may also hold a real global
  // antigravity-mcp, npm and npx, which the cell controls instead.
  const nodeBin = path.join(dir, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, path.join(nodeBin, "node"));
  const home = path.join(dir, "home");
  mkdirSync(home);
  const userconfig = path.join(dir, "user-npmrc");
  writeNpmrc(userconfig, cell.npmrc);
  const globalconfig = path.join(dir, "global-npmrc");
  writeFileSync(globalconfig, "");
  const xdg = path.join(dir, "xdg");
  populateCache(ctx, cell.cache, path.join(xdg, "antigravity-mcp", "runtime"));
  const env = {
    HOME: home,
    PATH: [...bins, nodeBin, "/usr/bin", "/bin"].join(path.delimiter),
    XDG_CACHE_HOME: xdg,
    npm_config_cache: path.join(dir, "npm-cache"),
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: globalconfig,
    npm_config_update_notifier: "false",
    AGY_DAEMON: "off",
    [TRACE_ENV]: "1",
    ...(cell.npmrc === "env-prefer-offline" ? { npm_config_prefer_offline: "true" } : {}),
    ...(cell.npmrc === "env-offline" ? { npm_config_offline: "true" } : {}),
    ...(cell.network === "blocked" ? blockedNetworkEnv() : {}),
    ...(ctx.registry ? { npm_config_registry: ctx.registry } : {}),
  };
  return { env, cwd, logs, xdg, staleGlobal: cell.global === "stale" };
}

export function blockedNetworkEnv() {
  return {
    http_proxy: BLOCKED_PROXY,
    https_proxy: BLOCKED_PROXY,
    HTTP_PROXY: BLOCKED_PROXY,
    HTTPS_PROXY: BLOCKED_PROXY,
    npm_config_proxy: BLOCKED_PROXY,
    npm_config_https_proxy: BLOCKED_PROXY,
  };
}

function populateCache(ctx, cache, runtimeRoot) {
  const { name, version } = ctx.pkg;
  const current = path.join(runtimeRoot, version);
  if (cache === "warm" || cache === "corrupt") {
    writeManagedRuntime(current, name, version, ctx.bundleFile);
    if (cache === "corrupt") {
      // A cache cleaner removed part of the install.
      rmSync(path.join(current, "node_modules", "@modelcontextprotocol"), { recursive: true });
    }
  } else if (cache === "stale") {
    // Another release under this version's directory, and an older release beside it.
    writeManagedRuntime(current, name, STALE_VERSION, ctx.bundleFile);
    writeManagedRuntime(path.join(runtimeRoot, STALE_VERSION), name, STALE_VERSION, ctx.bundleFile);
  }
}

/** Starts the plugin command, sends `initialize`, and reports what the client saw. */
export function startPlugin({ command, args }, { cwd, env }, { serve, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let version;
    let settled = false;
    let closed = false;
    child.on("close", () => (closed = true));
    // Judge the output only once stdout and stderr have closed: bytes a descendant writes
    // after the launcher exits still count. A pipe that stays open (an orphan holding the
    // MCP stdout) is reported instead of hanging the gate.
    const resolveAfterClose = (result) => {
      const report = (extra) => resolve({ stdout, stderr, version, ...result, ...extra });
      if (closed) return report({});
      const held = setTimeout(() => report({ pipeHeld: true }), PIPE_CLOSE_GRACE_MS);
      child.once("close", () => {
        clearTimeout(held);
        report({});
      });
    };
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const done = (exitCode) => resolveAfterClose({ exitCode, ...extra });
      if (child.exitCode !== null || child.signalCode !== null) return done(child.exitCode);
      child.once("exit", (code) => done(code));
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
    };
    const timer = setTimeout(() => finish({ timedOut: true }), timeoutMs);
    child.on("error", (err) => finish({ spawnError: err.message }));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdout.on("data", (d) => {
      stdout += d;
      for (const line of stdout.split("\n")) {
        try {
          const msg = JSON.parse(line);
          if (msg?.id === 1) {
            version = msg.result?.serverInfo?.version ?? null;
            finish({});
            return;
          }
        } catch {
          // Partial line or non-JSON output; judged after the run.
        }
      }
    });
    child.on("exit", (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolveAfterClose({ exitCode: code });
      }
    });
    child.stdin.on("error", () => {});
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
    if (!serve) child.stdin.end();
  });
}

function readLines(file) {
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
}

function faultCodes(xdg) {
  const codes = [];
  for (const line of readLines(path.join(xdg, "antigravity-mcp", "faults.jsonl"))) {
    try {
      const entry = JSON.parse(line);
      if (entry?.component !== "launcher") continue;
      codes.push(String(entry.code ?? "UNKNOWN"));
    } catch {
      codes.push("MALFORMED");
    }
  }
  return codes;
}

/** Lines on stdout that are not JSON-RPC messages; the MCP channel must carry nothing else. */
export function nonProtocolLines(stdout) {
  return stdout
    .split("\n")
    .filter((line) => line.trim())
    .filter((line) => {
      try {
        return JSON.parse(line)?.jsonrpc !== "2.0";
      } catch {
        return true;
      }
    });
}

function observedSource(run, npmCalls, globalRuns) {
  const traced = /plugin launcher: source=([a-z]+)/.exec(run.stderr)?.[1];
  if (traced) return traced;
  if (globalRuns.length) return "global";
  if (npmCalls.some((c) => c.startsWith("npx"))) return "npx";
  return "untraced";
}

const clip = (s, n = 160) => {
  const flat = String(s).replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n)}...` : flat;
};

/** Every failed check of one run, most fundamental first. */
export function judge(ctx, expect, run, world) {
  const failures = [];
  const npmCalls = readLines(world.logs.npm);
  const globalRuns = readLines(world.logs.global);
  const lastStderr = clip(run.stderr.split("\n").filter(Boolean).slice(-2).join(" | "));
  if (expect.serve) {
    if (run.version === undefined) {
      failures.push(
        run.timedOut
          ? "no initialize response before the timeout"
          : `exited ${run.exitCode} before initialize: ${lastStderr}`,
      );
    } else if (run.version !== ctx.pkg.version) {
      failures.push(`served ${run.version}, expected ${ctx.pkg.version}`);
    }
  } else {
    if (run.version !== undefined)
      failures.push(`served ${run.version}; every runtime should have been refused`);
    if (run.timedOut) failures.push("hung instead of failing");
    else if (run.version === undefined && run.exitCode === 0)
      failures.push("exited 0 without serving");
  }
  if (run.spawnError) failures.push(`could not start: ${run.spawnError}`);
  if (run.pipeHeld) failures.push("stdout stayed open after the launcher exited (orphan process)");
  if (world.staleGlobal && globalRuns.length) {
    failures.push(`ran the stale global antigravity-mcp (${STALE_VERSION})`);
  }
  const npx = npmCalls.filter((c) => c.startsWith("npx"));
  if (npx.length) failures.push(`invoked npx: ${clip(npx[0], 80)}`);
  const npm = npmCalls.filter((c) => c.startsWith("npm"));
  if (expect.npm !== undefined && npm.length > expect.npm) {
    failures.push(`made ${npm.length} npm call(s), budget ${expect.npm}: ${clip(npm[0], 80)}`);
  }
  const junk = nonProtocolLines(run.stdout);
  if (junk.length) failures.push(`stdout carried non-protocol bytes: ${clip(junk[0], 80)}`);
  const codes = faultCodes(world.xdg);
  if (expect.noFaults && codes.length) {
    failures.push(`unexpected launcher fault(s) recorded (${codes.join(",")})`);
  }
  for (const want of expect.faults ?? []) {
    if (!codes.some((code) => code.startsWith(want))) {
      failures.push(`no ${want}* fault recorded (saw ${codes.join(",") || "none"})`);
    }
  }
  if (expect.serve && expect.source && run.version !== undefined) {
    const source = observedSource(run, npmCalls, globalRuns);
    if (source !== expect.source) failures.push(`served by ${source}, expected ${expect.source}`);
  }
  return failures;
}

/** Runs one cell (and its follow-up phase) in `dir`; returns its failed checks. */
export async function runCell(ctx, cell, dir) {
  const phases = [cell, ...(cell.then ? [{ ...cell, ...cell.then }] : [])];
  const failures = [];
  let world;
  for (const [index, phase] of phases.entries()) {
    if (index === 0) {
      world = buildWorld(ctx, phase, dir);
    } else {
      // The follow-up phase keeps the caches of the first and swaps the network setting.
      const next = buildWorld(ctx, { ...phase, cache: "cold" }, `${dir}-then`);
      rmSync(next.xdg, { recursive: true, force: true });
      if (existsSync(world.xdg)) cpSync(world.xdg, next.xdg, { recursive: true });
      next.env.npm_config_cache = world.env.npm_config_cache;
      world = next;
    }
    const tree = ctx.trees[phase.tree];
    const launch = ctx.pluginCommand(tree);
    const run = await startPlugin(launch, world, {
      serve: phase.expect.serve,
      timeoutMs: phase.expect.source === "install" ? INSTALL_TIMEOUT_MS : SERVE_TIMEOUT_MS,
    });
    appendFileSync(path.join(dir, "stderr.log"), `--- phase ${index + 1}\n${run.stderr}`);
    for (const f of judge(ctx, phase.expect, run, world)) {
      failures.push(phases.length > 1 ? `phase ${index + 1}: ${f}` : f);
    }
  }
  return failures;
}
