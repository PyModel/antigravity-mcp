import { type ChildProcess, spawn, spawnSync } from "node:child_process";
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
/**
 * Remembered PIDs for Windows children whose earlier `taskkill` failed and fell
 * back to `child.kill()`. Even if the leader subsequently exits, escalation can
 * still run `taskkill /PID <pid> /T /F` to reap surviving descendants until a
 * tree kill succeeds.
 */
const failedTreeKills = new WeakMap<ChildProcess, number>();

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
  const pid = child.pid ?? failedTreeKills.get(child);
  if (pid === undefined) return;

  const platform = deps.platform ?? process.platform;
  if (platform === "win32") {
    if (terminatedTrees.has(child)) return;
    const priorFailedPid = failedTreeKills.get(child);
    const leaderExited = child.exitCode !== null || child.signalCode !== null;
    if (leaderExited && priorFailedPid === undefined) return;
    const targetPid = priorFailedPid ?? pid;
    const env = deps.env ?? process.env;
    const systemRoot = resolveWindowsSystemRoot(env);
    const runTaskkill = deps.runTaskkill ?? defaultRunTaskkill;
    const status = runTaskkill(win32.join(systemRoot, "System32", "taskkill.exe"), [
      "/PID",
      String(targetPid),
      "/T",
      "/F",
    ]);
    if (status === 0) {
      terminatedTrees.add(child);
      failedTreeKills.delete(child);
      return;
    }
    failedTreeKills.set(child, targetPid);
    if (leaderExited) return;
  } else {
    const killGroup = deps.killGroup ?? defaultKillGroup;
    try {
      killGroup(pid, signal);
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

export interface RunWithTreeTimeoutOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  windowsVerbatimArguments?: boolean;
  label?: string;
}

export interface RunWithTreeTimeoutDeps {
  platform?: NodeJS.Platform;
  spawnFn?: typeof spawn;
  runTaskkill?: SignalAgyProcessDeps["runTaskkill"];
}

/**
 * Spawns a command, buffers UTF-8 stdout/stderr up to `maxBuffer`, and on
 * timeout (or buffer overflow) kills the entire process tree via
 * `signalAgyProcess` and rejects immediately without waiting for child close.
 */
export function runWithTreeTimeout(
  file: string,
  args: readonly string[],
  opts: RunWithTreeTimeoutOptions = {},
  deps: RunWithTreeTimeoutDeps = {},
): Promise<{ stdout: string; stderr: string }> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
  const platform = deps.platform ?? process.platform;
  const label = opts.label ?? file;
  return new Promise((resolve, reject) => {
    const child = (deps.spawnFn ?? spawn)(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const snap = () => ({
      stdout: Buffer.concat(out).toString("utf8"),
      stderr: Buffer.concat(err).toString("utf8"),
    });
    const killTree = () => {
      signalAgyProcess(child, "SIGKILL", {
        platform,
        ...(opts.env ? { env: opts.env } : {}),
        ...(deps.runTaskkill ? { runTaskkill: deps.runTaskkill } : {}),
      });
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn();
    };
    const failWith = (message: string, extra: Record<string, unknown>) =>
      settle(() => reject(Object.assign(new Error(message), extra, snap())));
    const attach = (stream: NodeJS.ReadableStream | null, chunks: Buffer[], name: string) => {
      let bytes = 0;
      stream?.on("error", () => {});
      stream?.on("data", (d: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d, "utf8");
        if ((bytes += buf.length) > maxBuffer) {
          killTree();
          failWith(`${name} maxBuffer length exceeded`, {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
          });
          return;
        }
        chunks.push(buf);
      });
    };
    attach(child.stdout, out, "stdout");
    attach(child.stderr, err, "stderr");
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        killTree();
        failWith(`Command timed out after ${timeoutMs}ms: ${label}`, {
          code: "ETIMEDOUT",
          killed: true,
        });
      }, timeoutMs);
      timer.unref?.();
    }
    child.on("error", (e) => settle(() => reject(e)));
    child.on("close", (code, signal) => {
      const result = snap();
      if (code === 0 && !signal) return settle(() => resolve(result));
      const detail =
        result.stderr.trim() || `exit code ${code ?? "null"}${signal ? ` (${signal})` : ""}`;
      failWith(`Command failed: ${label}: ${detail}`, { code, signal, killed: child.killed });
    });
  });
}
