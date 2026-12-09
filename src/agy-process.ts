import { type ChildProcess, spawn } from "node:child_process";
import {
  killChild,
  resolveWindowsSystemRoot,
} from "../skills/antigravity-mcp/scripts/kill-tree.mjs";

/** One implementation, shared with the standalone relay; see kill-tree.mjs. */
export { resolveWindowsSystemRoot };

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

export type SignalAgyProcessDeps = NonNullable<Parameters<typeof killChild>[2]>;

/**
 * Stops an agy child and its descendants; synchronous, so the `exit` shutdown
 * hook can call it. The logic lives in the relay's kill-tree.mjs, because the
 * relay is installed standalone and cannot import from the bridge.
 */
export function signalAgyProcess(
  child: ChildProcess,
  signal: NodeJS.Signals,
  deps: SignalAgyProcessDeps = {},
): boolean {
  return killChild(child, signal, deps);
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
      ...agyProcessOptionsFor(platform),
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
    const killTree = (): boolean => {
      const stopped = signalAgyProcess(child, "SIGKILL", {
        platform,
        ...(opts.env ? { env: opts.env } : {}),
        ...(deps.runTaskkill ? { runTaskkill: deps.runTaskkill } : {}),
      });
      child.stdout?.destroy();
      child.stderr?.destroy();
      return stopped;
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
          const stopped = killTree();
          failWith(`${name} maxBuffer length exceeded`, {
            code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
            killed: stopped,
            ...(stopped ? {} : { treeKillUnconfirmed: true }),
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
        // Closing our ends of the pipes is not a kill: when the leader already
        // exited on Windows, a descendant holding them may still be running.
        const stopped = killTree();
        failWith(`Command timed out after ${timeoutMs}ms: ${label}`, {
          code: "ETIMEDOUT",
          killed: stopped,
          ...(stopped ? {} : { treeKillUnconfirmed: true }),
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
