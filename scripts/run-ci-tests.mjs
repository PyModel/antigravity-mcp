#!/usr/bin/env node
/**
 * Bounded CI test runner that supervises Vitest in a dedicated process group
 * with piped stdio so no orphan subprocess can inherit runner pipes, freeze a
 * GitHub Actions job until cancellation, or drop job logs.
 *
 * On wall-clock timeout, dumps the live descendant process tree, sends SIGTERM
 * to let Vitest's `hanging-process` reporter flush open handles, escalates to
 * SIGKILL across the process group and any detached descendants, and exits 124.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killChild } from "../skills/antigravity-mcp/scripts/kill-tree.mjs";
import { isMain } from "./is-main.mjs";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_GRACE_MS = 5_000;
const FINAL_DRAIN_MS = 500;
const TIMEOUT_EXIT_CODE = 124;
const WATCHDOG_TOKEN_ENV = "CI_WATCHDOG_TOKEN";

function parseBoundedInt(flag, raw, min) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flag} requires an integer >= ${min} (got "${raw ?? ""}")`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} requires an integer >= ${min} (got "${raw}")`);
  }
  return value;
}

/** Parses CLI flags for `run-ci-tests.mjs`; extra args pass through to Vitest or `--command`. */
export function parseRunnerArgs(argv) {
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let graceMs = DEFAULT_GRACE_MS;
  let command = null;
  const passThrough = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      passThrough.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "--timeout-ms") {
      timeoutMs = parseBoundedInt("--timeout-ms", argv[++i], 1);
    } else if (arg === "--grace-ms") {
      graceMs = parseBoundedInt("--grace-ms", argv[++i], 0);
    } else if (arg === "--command") {
      const next = argv[++i];
      if (!next) throw new Error("--command requires an executable path");
      command = next;
    } else {
      passThrough.push(arg);
    }
  }

  return { timeoutMs, graceMs, command, args: passThrough };
}

/** Parses `ps -ww -eo pid=,ppid=,pgid=,stat=,etime=,args=` output into process records. */
export function parseProcessTable(output) {
  const entries = [];
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(raw);
    if (!match) continue;
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      stat: match[4],
      etime: match[5],
      command: match[6].trim(),
    });
  }
  return entries;
}

/** Collects `rootPid`, every process in its process group, and all recursive descendants (including detached trees). */
export function collectDescendants(table, rootPid) {
  if (!Number.isInteger(rootPid) || rootPid <= 1) return [];
  const selected = new Set([rootPid]);
  for (const entry of table) {
    if (entry.pgid === rootPid) selected.add(entry.pid);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const entry of table) {
      if (selected.has(entry.pid)) continue;
      if (selected.has(entry.ppid) || selected.has(entry.pgid)) {
        selected.add(entry.pid);
        grew = true;
      }
    }
  }
  return table.filter((entry) => selected.has(entry.pid)).sort((a, b) => a.pid - b.pid);
}

// Busy developer machines exceed spawnSync's 1 MiB default even for the
// process table without environments. An incomplete table loses detached jobs.
const PS_MAX_BYTES = 64 * 1024 * 1024;

function readProcessSnapshot(res, source, deps) {
  if (!res?.error && res?.status === 0 && typeof res.stdout === "string") return res.stdout;
  // ps -E includes the whole environment. Only expose the error code.
  const code = res?.error?.code ?? `exit ${res?.status ?? "unknown"}`;
  (deps.onStderr ?? process.stderr.write.bind(process.stderr))(
    `run-ci-tests: ps ${source} snapshot failed (${code})\n`,
  );
  return undefined;
}

/** Finds POSIX PIDs carrying `CI_WATCHDOG_TOKEN=<runToken>` in their OS environment (catches reparented detached helpers). */
export function findTaggedPids(runToken, deps = {}) {
  if (!runToken) return [];
  const platform = deps.platform ?? process.platform;
  if (platform === "win32") return [];
  const selfPid = deps.selfPid ?? process.pid;
  const needle = `${WATCHDOG_TOKEN_ENV}=${runToken}`;

  if (platform === "linux") {
    const readProcDir = deps.readProcDir ?? (() => readdirSync("/proc"));
    const readProcEnviron =
      deps.readProcEnviron ?? ((pid) => readFileSync(`/proc/${pid}/environ`, "utf8"));
    let names;
    try {
      names = readProcDir();
    } catch {
      return [];
    }
    const matched = [];
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === selfPid || pid <= 1) continue;
      try {
        const envText = readProcEnviron(pid);
        if (envText.split("\0").includes(needle)) matched.push(pid);
      } catch {
        // Process exited or belongs to another user.
      }
    }
    return matched.sort((a, b) => a - b);
  }

  const runPsEnv =
    deps.runPsEnv ??
    (() =>
      spawnSync("ps", ["-ww", "-e", "-E", "-o", "pid=,command="], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: PS_MAX_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      }));
  const stdout = readProcessSnapshot(runPsEnv(), "environment", deps);
  if (stdout === undefined) return [];
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`);
  const matched = [];
  for (const raw of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(raw);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === selfPid || pid <= 1) continue;
    if (tokenRe.test(m[2])) matched.push(pid);
  }
  return matched.sort((a, b) => a - b);
}

/** Captures the live POSIX process table and filters to descendants of `rootPid` (plus env-tagged & tracked survivors). */
export function snapshotProcessTree(rootPid, deps = {}) {
  const platform = deps.platform ?? process.platform;
  if (platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 1) {
    return { descendants: [], selfPgid: null };
  }
  const runPs =
    deps.runPs ??
    (() =>
      spawnSync("ps", ["-ww", "-eo", "pid=,ppid=,pgid=,stat=,etime=,args="], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: PS_MAX_BYTES,
        stdio: ["ignore", "pipe", "ignore"],
      }));
  const stdout = readProcessSnapshot(runPs(), "process", deps);
  if (stdout === undefined) {
    return { descendants: [], selfPgid: null };
  }
  const table = parseProcessTable(stdout);
  const selfPid = deps.selfPid ?? process.pid;
  const selfPgid = table.find((entry) => entry.pid === selfPid)?.pgid ?? null;
  const byPid = new Map(collectDescendants(table, rootPid).map((e) => [e.pid, e]));
  if (deps.runToken) {
    for (const taggedPid of findTaggedPids(deps.runToken, deps)) {
      for (const entry of collectDescendants(table, taggedPid)) {
        if (entry.pid !== selfPid) byPid.set(entry.pid, entry);
      }
    }
  }
  for (const prev of deps.priorDescendants ?? []) {
    if (byPid.has(prev.pid)) continue;
    const live = table.find(
      (entry) =>
        entry.pid === prev.pid && entry.pgid === prev.pgid && entry.command === prev.command,
    );
    if (live) byPid.set(live.pid, live);
  }
  return {
    descendants: [...byPid.values()].sort((a, b) => a.pid - b.pid),
    selfPgid,
  };
}

function formatProcessTree(entries) {
  if (entries.length === 0) return "  (no live descendant processes captured)\n";
  const header = "  PID      PPID     PGID     STAT   ETIME        COMMAND";
  const rows = entries.map(
    (e) =>
      `  ${String(e.pid).padEnd(8)} ${String(e.ppid).padEnd(8)} ${String(e.pgid).padEnd(8)} ${e.stat.padEnd(6)} ${e.etime.padEnd(12)} ${e.command}`,
  );
  return `${header}\n${rows.join("\n")}\n`;
}

/** Signals the child process group plus any detached descendant groups discovered via `ps`. */
export function signalProcessTree(child, snapshot, signal, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const selfPid = deps.selfPid ?? process.pid;
  const killPid = deps.killPid ?? ((pid, sig) => process.kill(pid, sig));

  killChild(child, signal, deps);
  if (platform === "win32") return;

  const rootPid = child?.pid ?? -1;
  const selfPgid = snapshot?.selfPgid ?? null;
  const signalledGroups = new Set([rootPid]);
  if (selfPgid !== null) signalledGroups.add(selfPgid);

  for (const entry of snapshot?.descendants ?? []) {
    if (entry.pid === selfPid || entry.pid <= 1) continue;
    if (entry.pgid > 1 && entry.pgid === entry.pid && !signalledGroups.has(entry.pgid)) {
      signalledGroups.add(entry.pgid);
      try {
        killPid(-entry.pgid, signal);
      } catch {
        // Group may already have exited.
      }
    }
    if (entry.pid !== rootPid) {
      try {
        killPid(entry.pid, signal);
      } catch {
        // Process may already have exited.
      }
    }
  }
}

/** Runs a command under a wall-clock watchdog with piped stdio and full tree cleanup on timeout or signal. */
export function runWithWatchdog({
  command,
  args = [],
  cwd = REPO_ROOT,
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  graceMs = DEFAULT_GRACE_MS,
  onStdout = (chunk) => process.stdout.write(chunk),
  onStderr = (chunk) => process.stderr.write(chunk),
}) {
  return new Promise((resolve, reject) => {
    const runToken = randomBytes(12).toString("hex");
    const childEnv = { ...env, [WATCHDOG_TOKEN_ENV]: runToken };
    let child;
    let watchdog;

    let settled = false;
    let timedOut = false;
    let externalSignal = null;
    let externalExitCode = null;
    let graceTimer = null;
    let drainTimer = null;
    const trackedByPid = new Map();
    let diagnostics = "";

    const emitErr = (text) => {
      diagnostics += text;
      onStderr(text);
    };

    const captureTree = () => {
      const snap = child.pid
        ? snapshotProcessTree(child.pid, {
            runToken,
            onStderr: emitErr,
            priorDescendants: [...trackedByPid.values()],
          })
        : { descendants: [], selfPgid: null };
      for (const entry of snap.descendants) trackedByPid.set(entry.pid, entry);
      return snap;
    };

    const sigHandlers = [];
    const cleanup = () => {
      clearTimeout(watchdog);
      if (graceTimer) clearTimeout(graceTimer);
      if (drainTimer) clearTimeout(drainTimer);
      for (const [sig, fn] of sigHandlers) process.off(sig, fn);
      sigHandlers.length = 0;
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const escalateKill = () => {
      if (settled) return;
      graceTimer = null;
      const snap = captureTree();
      emitErr(
        `[ci-watchdog] Escalating to SIGKILL after ${graceMs}ms grace period.\n` +
          formatProcessTree(snap.descendants),
      );
      signalProcessTree(child, snap, "SIGKILL");
      if (!drainTimer) {
        drainTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
          finish({
            exitCode: externalExitCode ?? TIMEOUT_EXIT_CODE,
            timedOut,
            signal: externalSignal ?? "SIGKILL",
            diagnostics,
          });
        }, FINAL_DRAIN_MS);
      }
    };

    const armEscalation = () => {
      if (!graceTimer && !drainTimer) {
        graceTimer = setTimeout(escalateKill, graceMs);
      }
    };

    const forwardSignals =
      process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
    for (const sig of forwardSignals) {
      const fn = () => {
        if (settled) return;
        externalSignal = sig;
        externalExitCode = 128 + (osConstants.signals[sig] || 15);
        clearTimeout(watchdog);
        const snap = captureTree();
        emitErr(
          `\n[ci-watchdog] Received ${sig}; forwarding to process tree and awaiting shutdown.\n` +
            formatProcessTree(snap.descendants),
        );
        signalProcessTree(child, snap, sig);
        armEscalation();
      };
      sigHandlers.push([sig, fn]);
      process.on(sig, fn);
    }

    // A child may run before spawn returns. Arm forwarding first so a signal
    // during launch reaches the tree once the event loop resumes.
    try {
      child = spawn(command, args, {
        cwd,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }
    child.stdout.on("data", (chunk) => onStdout(chunk));
    child.stderr.on("data", (chunk) => onStderr(chunk));

    watchdog = setTimeout(() => {
      if (settled || externalSignal !== null) return;
      timedOut = true;
      const snap = captureTree();
      emitErr(
        `\n[ci-watchdog] Command exceeded ${timeoutMs}ms wall-clock limit; dumping live process tree and sending SIGTERM.\n` +
          formatProcessTree(snap.descendants),
      );
      signalProcessTree(child, snap, "SIGTERM");
      armEscalation();
    }, timeoutMs);

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code, signal) => {
      if (timedOut || externalSignal !== null) {
        // Reap any detached or env-tagged descendants that survived after the leader exited.
        const survivors = captureTree();
        if (survivors.descendants.length > 0) {
          signalProcessTree(child, survivors, "SIGKILL");
        }
        finish({
          exitCode: externalExitCode ?? TIMEOUT_EXIT_CODE,
          timedOut,
          signal: externalSignal ?? signal ?? "SIGTERM",
          diagnostics,
        });
        return;
      }
      const exitCode =
        code !== null ? code : signal ? 128 + (osConstants.signals[signal] || 15) : 1;
      finish({ exitCode, timedOut: false, signal, diagnostics });
    });
  });
}

async function main() {
  let parsed;
  try {
    parsed = parseRunnerArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`run-ci-tests: ${err.message}`);
    process.exit(2);
  }

  const vitestBin = path.join(REPO_ROOT, "node_modules", "vitest", "vitest.mjs");
  const isDefaultVitest = parsed.command === null;
  const command = isDefaultVitest ? process.execPath : parsed.command;
  const args = isDefaultVitest ? [vitestBin, "run", ...parsed.args] : parsed.args;
  const env = isDefaultVitest ? { ...process.env, CI: process.env.CI || "true" } : process.env;

  const result = await runWithWatchdog({
    command,
    args,
    cwd: REPO_ROOT,
    env,
    timeoutMs: parsed.timeoutMs,
    graceMs: parsed.graceMs,
  });
  // Let buffered stdout/stderr flush cleanly before exiting (important when piped in CI).
  process.exitCode = result.exitCode;
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(`run-ci-tests failed: ${err.message}`);
    process.exit(1);
  });
}
