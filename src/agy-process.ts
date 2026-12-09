import { type ChildProcess, spawnSync } from "node:child_process";
import { win32 } from "node:path";

export function agyProcessOptionsFor(platform: NodeJS.Platform = process.platform): {
  detached: boolean;
  windowsHide: boolean;
} {
  return {
    detached: platform !== "win32",
    windowsHide: true,
  };
}

export const agyProcessOptions = agyProcessOptionsFor();

export interface SignalAgyProcessDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runTaskkill?: (file: string, args: string[]) => number | null;
  killGroup?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * Children whose Windows process tree `taskkill /F` has already terminated.
 * `shutdown()` sends SIGTERM then SIGKILL synchronously before libuv delivers
 * `exit`, so without tracking this, every live child would spawn `taskkill`
 * twice; conversely, gating on `child.killed` would block escalation after a
 * failed `taskkill` fell back to `child.kill("SIGTERM")`.
 */
const terminatedTrees = new WeakSet<ChildProcess>();

const defaultRunTaskkill = (file: string, args: string[]): number | null =>
  spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5000 }).status;

const defaultKillGroup = (pid: number, signal: NodeJS.Signals): void => {
  process.kill(-pid, signal);
};

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;

/**
 * Resolves a local drive-rooted Windows directory for `System32\taskkill.exe`.
 * Rejects empty, whitespace, relative, drive-relative (`\Windows`), and UNC
 * (`\\host\share`) values so a malformed env var cannot resolve relative to
 * `cwd` or over SMB.
 */
export function resolveWindowsSystemRoot(env: NodeJS.ProcessEnv = process.env): string {
  for (const raw of [env.SystemRoot, env.SYSTEMROOT, env.WINDIR, env.windir]) {
    const trimmed = raw?.trim();
    if (trimmed && !trimmed.includes("\0") && WINDOWS_DRIVE_ROOT.test(trimmed)) return trimmed;
  }
  return "C:\\Windows";
}

/**
 * Stops an agy child and its descendants. Synchronous because the `exit`
 * shutdown hook cannot await.
 *
 * On POSIX, negative PIDs signal the detached process group, which also reaps
 * helpers that outlive a self-exiting leader. On Windows, `taskkill /T /F`
 * walks the tree while the leader PID is still live; once the child has
 * exited, signalling is skipped to avoid hitting a recycled PID (descendants
 * outliving a self-exiting leader are not reaped without Job Objects).
 */
export function signalAgyProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  deps: SignalAgyProcessDeps = {},
): void {
  if (child.pid === undefined) return;

  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null || terminatedTrees.has(child)) {
      return;
    }
    const env = deps.env ?? process.env;
    const systemRoot = resolveWindowsSystemRoot(env);
    const runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
    const status = runTaskkill(win32.join(systemRoot, "System32", "taskkill.exe"), [
      "/PID",
      String(child.pid),
      "/T",
      "/F",
    ]);
    if (status === 0) {
      terminatedTrees.add(child);
      return;
    }
  } else {
    const killGroup = deps.killGroup ?? defaultKillGroup;
    try {
      killGroup(child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }

  try {
    child.kill(signal);
  } catch {
    // The child may have exited between checking and signalling it.
  }
}
