import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { resolveWindowsSystemRoot } from "./agy-process.js";

/**
 * Result of inspecting a live PID's kernel start-time identity token:
 * - `string`: immutable start-time token for the live process
 * - `"gone"`: the PID no longer exists
 * - `undefined`: indeterminate (permission error, missing tool, or timeout) — fail safe
 */
export type ProcessStartLookup = string | "gone" | undefined;

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface ReadProcessStartDeps {
  platform?: NodeJS.Platform;
  /** A zombie still has a PID and start time but cannot supervise a child. */
  requireRunning?: boolean;
  env?: NodeJS.ProcessEnv;
  readProcStat?: (pid: number) => string;
  execPs?: (pid: number, env: NodeJS.ProcessEnv) => ExecResult;
  execWinStart?: (pid: number, env: NodeJS.ProcessEnv) => ExecResult;
}

/**
 * Extracts field 22 (`starttime` in clock ticks since boot) from `/proc/<pid>/stat`.
 * Anchors on the LAST `)` so process names containing spaces or parentheses cannot
 * shift field offsets.
 */
export function parseLinuxProcStatStart(stat: string): string | undefined {
  const closeParen = stat.lastIndexOf(")");
  if (closeParen < 0) return undefined;
  const rest = stat.slice(closeParen + 1).trim();
  if (!rest) return undefined;
  const fields = rest.split(/\s+/);
  // Field 3 (`state`) is fields[0]; field 22 (`starttime`) is fields[19].
  const startTicks = fields[19];
  if (!startTicks || !/^\d+$/.test(startTicks)) return undefined;
  return `linux:${startTicks}`;
}

function defaultExecPs(pid: number, env: NodeJS.ProcessEnv, requireRunning = false): ExecResult {
  const columns = requireRunning ? "state=,lstart=" : "lstart=";
  const res = spawnSync("ps", ["-o", columns, "-p", String(pid)], {
    encoding: "utf8",
    timeout: 1500,
    env: { ...env, TZ: "UTC", LC_ALL: "C" },
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function defaultExecWinStart(pid: number, env: NodeJS.ProcessEnv): ExecResult {
  const psExe = win32.join(
    resolveWindowsSystemRoot(env),
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const res = spawnSync(
    psExe,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 3000,
    },
  );
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    ...(res.error ? { error: res.error } : {}),
  };
}

/**
 * Reads an OS-level, kernel-immutable process start-time token for `pid` so
 * `FileRunStore` can distinguish a still-running bridge server from an unrelated
 * process that recycled a crashed server's numeric PID (`AG-09` / `RUN-4`).
 */
export function readProcessStartToken(
  pid: number,
  deps: ReadProcessStartDeps = {},
): ProcessStartLookup {
  if (!Number.isInteger(pid) || pid <= 0) return "gone";
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;

  if (platform === "linux") {
    try {
      const stat = (deps.readProcStat ?? ((p) => readFileSync(`/proc/${p}/stat`, "utf8")))(pid);
      if (deps.requireRunning && /^[ZXx]/.test(stat.slice(stat.lastIndexOf(")") + 1).trimStart()))
        return "gone";
      return parseLinuxProcStatStart(stat);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return "gone";
      return undefined;
    }
  }

  if (platform === "win32") {
    const res = (deps.execWinStart ?? defaultExecWinStart)(pid, env);
    if (res.error) return undefined;
    const out = res.stdout.trim();
    if (res.status === 0 && /^\d+$/.test(out)) return `win32:${out}`;
    if (/cannot find a process/i.test(res.stderr)) return "gone";
    return undefined;
  }

  const res = (deps.execPs ?? defaultExecPs)(pid, env, deps.requireRunning);
  if (res.error) return undefined;
  let out = res.stdout.trim().replace(/\s+/g, " ");
  if (deps.requireRunning && res.status === 0) {
    const space = out.indexOf(" ");
    if (space < 1) return undefined;
    if (/^[ZXx]/.test(out)) return "gone";
    out = out.slice(space + 1);
  }
  if (res.status === 0 && out) return `posix:${out}`;
  if (res.status !== 0 && !out && !res.stderr.trim()) return "gone";
  return undefined;
}

let cachedSelfToken: string | undefined | null = null;

/** Lazily computes and caches this server process's immutable start-time token. */
export function currentProcessStartToken(): string | undefined {
  if (cachedSelfToken !== null) return cachedSelfToken;
  const looked = readProcessStartToken(process.pid);
  cachedSelfToken = looked && looked !== "gone" ? looked : undefined;
  return cachedSelfToken;
}
