import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";

const WINDOWS_DRIVE_ROOT = /^[A-Za-z]:[\\/]/;

/**
 * Children whose Windows process tree `taskkill /F` has already terminated.
 * SIGTERM then SIGKILL can both arrive before libuv emits `exit`; this keeps
 * the second from spawning taskkill again, while gating on `child.killed`
 * would block escalation after a failed taskkill fell back to `child.kill`.
 */
const terminatedTrees = new WeakSet();
/**
 * PIDs of children whose taskkill failed and fell back to `child.kill`. Even
 * after the leader exits, escalation retries `taskkill /PID <pid> /T /F` to
 * reap surviving descendants until a tree kill succeeds.
 */
const failedTreeKills = new WeakMap();

const defaultRunTaskkill = (file, args) =>
  spawnSync(file, args, { stdio: "ignore", windowsHide: true, timeout: 5000 }).status;

const defaultKillGroup = (pid, signal) => {
  process.kill(-pid, signal);
};

/**
 * Resolves a local drive-rooted Windows directory for `System32\taskkill.exe`.
 * Rejects empty, whitespace, relative, drive-relative (`\Windows`), NUL, and
 * UNC (`\\host\share`) values.
 */
export function resolveWindowsSystemRoot(env = process.env) {
  for (const raw of [env.SystemRoot, env.SYSTEMROOT, env.WINDIR, env.windir]) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed && !trimmed.includes("\0") && WINDOWS_DRIVE_ROOT.test(trimmed)) return trimmed;
  }
  return "C:\\Windows";
}

/**
 * Stops a child process and its descendants. Synchronous because an `exit`
 * hook cannot await. The bridge's `src/agy-process.ts` uses this function.
 *
 * On POSIX, a negative PID signals the detached process group, which also
 * reaps helpers that outlive a self-exiting leader. On Windows, `taskkill /T
 * /F` walks the tree while the leader PID is live; once the leader has exited,
 * signalling is skipped to avoid a recycled PID, unless an earlier taskkill
 * failed, in which case escalation retries it for the remembered PID.
 */
export function killChild(child, signal = "SIGTERM", deps = {}) {
  if (!child) return;
  const pid = child.pid ?? failedTreeKills.get(child);
  if (pid === undefined || pid === null) return;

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
      if (error && error.code === "ESRCH") return;
    }
  }

  try {
    child.kill(signal);
  } catch {
    // The child may have exited between checking and signalling it.
  }
}

/**
 * Async subprocess runner with `windowsHide: true`, tree-kill on timeout/abort,
 * bounded stdout/stderr buffering, and explicit `ETIMEDOUT`/`ENOENT` codes so
 * preflight probes never block signal handlers.
 */
export function execFileAsync(
  file,
  args,
  { cwd, env = process.env, timeout = 10_000, maxBuffer = 1024 * 1024, signal } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error(`${file} aborted`), { code: "ABORT_ERR" }));
      return;
    }
    const child = spawn(file, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let maxBufExceeded = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const stopChild = () => {
      killChild(child, "SIGKILL");
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const onAbort = () => {
      aborted = true;
      stopChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer =
      timeout > 0
        ? setTimeout(() => {
            timedOut = true;
            stopChild();
          }, timeout)
        : null;

    child.stdout.on("data", (chunk) => {
      if (outBytes + chunk.length > maxBuffer) {
        maxBufExceeded = true;
        stopChild();
        return;
      }
      outBytes += chunk.length;
      stdout += outDec.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      const room = Math.max(0, maxBuffer - errBytes);
      if (room > 0) {
        errBytes += Math.min(chunk.length, room);
        stderr += errDec.write(chunk.subarray(0, room));
      }
    });
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.once("close", (code, termSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      stdout += outDec.end();
      stderr += errDec.end();
      if (aborted) {
        reject(Object.assign(new Error(`${file} aborted`), { code: "ABORT_ERR", stdout, stderr }));
        return;
      }
      if (timedOut) {
        reject(
          Object.assign(new Error(`${file} timed out after ${timeout}ms`), {
            code: "ETIMEDOUT",
            stdout,
            stderr,
          }),
        );
        return;
      }
      if (maxBufExceeded) {
        reject(
          Object.assign(new Error(`${file} stdout maxBuffer (${maxBuffer}) exceeded`), {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            stdout,
            stderr,
          }),
        );
        return;
      }
      if (code !== 0) {
        reject(
          Object.assign(new Error(`${file} failed (exit ${code ?? termSignal})`), {
            status: code,
            signal: termSignal,
            stdout,
            stderr,
          }),
        );
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}
