import { execFileSync } from "node:child_process";
import type { RunRecord, RunStore } from "./run-store.js";

/** Extra grace past `timeoutSec` before assuming a crashed run's child has already exited. */
const REAP_WINDOW_GRACE_MS = 300_000;

export interface ReapStaleDeps {
  now?: () => number;
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readCmdline?: (pid: number) => string | undefined;
  killGroup?: (pgid: number, signal: NodeJS.Signals) => void;
  killPid?: (pid: number, signal: NodeJS.Signals) => void;
  onReaped?: (record: RunRecord, pid: number) => void;
}

export interface ReapStaleResult {
  reaped: { runId: string; childPid: number }[];
  cleared: string[];
  skipped: { runId: string; reason: string }[];
}

function defaultIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function defaultReadCmdline(pid: number, platform: NodeJS.Platform): string | undefined {
  if (platform === "win32") return undefined;
  try {
    return execFileSync("ps", ["-o", "command=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 2_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function defaultKillGroup(pgid: number, signal: NodeJS.Signals): void {
  process.kill(-pgid, signal);
}

function defaultKillPid(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

function stripChildMeta(rec: RunRecord, note?: string): RunRecord {
  const next: RunRecord = { ...rec };
  delete next.childPid;
  delete next.childPgid;
  delete next.childLogPath;
  if (note) {
    next.note = next.note ? `${next.note} ${note}` : note;
  }
  return next;
}

/**
 * Reaps orphaned `agy` child processes left behind after an owning server died
 * ungracefully (for example via SIGKILL).
 *
 * Safety invariants against PID/PGID reuse:
 * 1. Only inspects records already healed to `interrupted` (dead owner PID).
 * 2. Requires both `childPid` and the run's unique per-run `childLogPath`.
 * 3. Only acts within `enqueuedAt + timeoutSec + 300s`.
 * 4. Verifies via the live process's command line (`ps -o command=`) that the
 *    target PID still carries that exact `childLogPath` before sending any signal.
 * 5. Write-through persists the cleaned `interrupted` record so the same PID is
 *    never signalled more than once.
 */
export function reapStaleChildren(store: RunStore, deps: ReapStaleDeps = {}): ReapStaleResult {
  const now = (deps.now ?? Date.now)();
  const platform = deps.platform ?? process.platform;
  const isAlive = deps.isAlive ?? defaultIsAlive;
  const readCmdline = deps.readCmdline ?? ((pid: number) => defaultReadCmdline(pid, platform));
  const killGroup = deps.killGroup ?? defaultKillGroup;
  const killPid = deps.killPid ?? defaultKillPid;

  const result: ReapStaleResult = { reaped: [], cleared: [], skipped: [] };
  const all = store.list(Number.MAX_SAFE_INTEGER);
  for (const rec of all) {
    if (rec.state !== "interrupted") continue;
    if (rec.childPid === undefined && rec.childPgid === undefined && !rec.childLogPath) continue;

    const pid = rec.childPid;
    const logPath = rec.childLogPath;
    if (!pid || !Number.isInteger(pid) || pid <= 1 || pid === process.pid || !logPath) {
      store.save(stripChildMeta(rec));
      result.cleared.push(rec.runId);
      continue;
    }

    const maxAgeMs = Math.max(60_000, rec.timeoutSec * 1000) + REAP_WINDOW_GRACE_MS;
    if (now - rec.enqueuedAt > maxAgeMs) {
      store.save(stripChildMeta(rec));
      result.skipped.push({ runId: rec.runId, reason: "past_reap_window" });
      continue;
    }

    if (!isAlive(pid)) {
      store.save(stripChildMeta(rec));
      result.cleared.push(rec.runId);
      continue;
    }

    const cmdline = readCmdline(pid);
    if (!cmdline || !cmdline.includes(logPath)) {
      store.save(stripChildMeta(rec));
      result.skipped.push({ runId: rec.runId, reason: "identity_unverified" });
      continue;
    }

    let signalled = false;
    const pgid = rec.childPgid;
    // Only signal a process group when pgid === verified pid (detached group leader).
    if (platform !== "win32" && pgid === pid) {
      try {
        killGroup(pgid, "SIGTERM");
        killGroup(pgid, "SIGKILL");
        signalled = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") {
          signalled = !isAlive(pid);
        }
      }
    }
    if (!signalled) {
      try {
        killPid(pid, "SIGTERM");
        killPid(pid, "SIGKILL");
        signalled = true;
      } catch {
        signalled = !isAlive(pid);
      }
    }

    const note = signalled
      ? `Reaped orphaned agy child process (pid ${pid}) after owning server exited.`
      : undefined;
    const cleaned = stripChildMeta(rec, note);
    store.save(cleaned);
    if (signalled) {
      result.reaped.push({ runId: rec.runId, childPid: pid });
      try {
        deps.onReaped?.(cleaned, pid);
      } catch {
        // Advisory callback.
      }
    } else {
      result.skipped.push({ runId: rec.runId, reason: "signal_failed" });
    }
  }
  return result;
}
