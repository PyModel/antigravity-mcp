import { type ChildProcess, spawnSync } from "node:child_process";
import { join } from "node:path";

const windows = process.platform === "win32";

export const agyProcessOptions = {
  detached: !windows,
  windowsHide: true,
};

export function signalAgyProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;

  if (windows) {
    // Negative PIDs address POSIX process groups only. Windows can stop this
    // child and its descendants while its PID is still live.
    if (child.exitCode !== null || child.signalCode !== null || child.killed) return;
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    const result = spawnSync(
      join(systemRoot, "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"],
      { stdio: "ignore", windowsHide: true, timeout: 5000 },
    );
    if (result.status === 0) return;
  } else {
    try {
      process.kill(-child.pid, signal);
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
