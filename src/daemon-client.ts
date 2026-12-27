import { spawn } from "node:child_process";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { delegationDepth, loadConfig, parseRoots, type Config } from "./config.js";
import { cacheDir } from "./cooldown-store.js";
import {
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  entryFileHash,
  isProcessAlive,
  MAX_DAEMON_LOG_BYTES,
  readAnySupportedDaemonMeta,
  readDaemonMeta,
  readOneNdjsonLine,
  readUnsupportedNewerDaemonMeta,
  sweepStaleDaemonFiles,
  writeNdjsonLine,
  type DaemonClientEnv,
  type DaemonClientHello,
  type DaemonMeta,
  type DaemonServerReply,
  type DaemonStatusPayload,
} from "./daemon-protocol.js";
import { startDaemonServer } from "./daemon-server.js";
import { SERVER_NAME } from "./identity.js";
import { VERSION } from "./server.js";

const LOCK_STALE_MS = 15_000;
const LOCK_WAIT_MS = 8_000;
const SPAWN_READY_TIMEOUT_MS = 8_000;
const HANDOFF_EXIT_WAIT_MS = 2_500;
const RELATIVE_STORAGE_ENV_KEYS = [
  "AGY_RUN_STORE_DIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
] as const;

function resolveAgyPath(agyPath: string, baseCwd: string): string {
  // Bare executable names still use PATH lookup.
  if (path.isAbsolute(agyPath) || (!agyPath.includes("/") && !agyPath.includes(path.sep))) {
    return agyPath;
  }
  return path.resolve(baseCwd, agyPath);
}

function resolveRoots(roots: string[], baseCwd: string): string[] {
  return roots.map((root) => (path.isAbsolute(root) ? root : path.resolve(baseCwd, root)));
}

/**
 * Resolves relative daemon env paths against `baseCwd` once so the proxy and
 * the detached daemon (started in `os.homedir()`) always compute the exact same
 * config digest and storage directories.
 */
export function normalizeDaemonEnv(
  env: Record<string, string | undefined>,
  baseCwd: string = process.cwd(),
): Record<string, string | undefined> {
  let copy: Record<string, string | undefined> | undefined;
  for (const key of RELATIVE_STORAGE_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (!raw || path.isAbsolute(raw)) continue;
    copy ??= { ...env };
    copy[key] = path.resolve(baseCwd, raw);
  }
  if (env.AGY_PATH) {
    const executable = resolveAgyPath(env.AGY_PATH, baseCwd);
    if (executable !== env.AGY_PATH) {
      copy ??= { ...env };
      copy.AGY_PATH = executable;
    }
  }
  const pathKey =
    process.platform === "win32" && env.PATH === undefined && env.Path !== undefined
      ? "Path"
      : "PATH";
  const rawPath = env[pathKey];
  if (rawPath) {
    const segs = rawPath.split(path.delimiter);
    if (segs.some((seg) => seg !== "" && !path.isAbsolute(seg))) {
      copy ??= { ...env };
      copy[pathKey] = segs
        .map((seg) => (seg !== "" && !path.isAbsolute(seg) ? path.resolve(baseCwd, seg) : seg))
        .join(path.delimiter);
    }
  }
  const roots = parseRoots(env.AGY_ALLOWED_ROOTS);
  if (roots.some((root) => !path.isAbsolute(root))) {
    const resolved = resolveRoots(roots, baseCwd);
    const encoded = resolved.join(path.delimiter);
    const decoded = parseRoots(encoded);
    if (decoded.length !== resolved.length || decoded.some((root, i) => root !== resolved[i])) {
      throw new Error("Cannot represent the resolved launch directory in AGY_ALLOWED_ROOTS.");
    }
    copy ??= { ...env };
    copy.AGY_ALLOWED_ROOTS = encoded;
  }
  return copy ?? env;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForDaemonExit(meta: DaemonMeta, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(meta.pid, meta.pidStart)) {
    if (Date.now() >= deadline) return false;
    await sleep(40);
  }
  return true;
}

function connectSocket(socketPath: string, timeoutMs = 2_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("connect", onConnect);
      sock.off("error", onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.setNoDelay?.(true);
      resolve(sock);
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      sock.destroy();
      reject(err);
    };
    const timer = setTimeout(() => {
      onError(new Error(`Timed out connecting to daemon socket ${socketPath}.`));
    }, timeoutMs);
    timer.unref?.();
    sock.once("connect", onConnect);
    sock.once("error", onError);
  });
}

async function sendControl(
  meta: DaemonMeta,
  hello: DaemonClientHello,
  clientEnv: Record<string, string | undefined> = {},
): Promise<{ socket: net.Socket; reply: DaemonServerReply; leftover: Buffer }> {
  const socket = await connectSocket(meta.socketPath);
  // Between two handshake steps no other listener is there to take a broken pipe.
  socket.on("error", () => {});
  const exchange = async (message: DaemonClientHello | DaemonClientEnv) => {
    await writeNdjsonLine(socket, message);
    const { line, leftover } = await readOneNdjsonLine(socket);
    return { reply: JSON.parse(line) as DaemonServerReply, leftover };
  };
  try {
    let answer = await exchange(hello);
    if (answer.reply.ok && answer.reply.kind === "send_env") {
      const env = Object.fromEntries(
        Object.entries(clientEnv).filter((e): e is [string, string] => e[1] !== undefined),
      );
      answer = await exchange({ env });
    }
    return { socket, ...answer };
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function acquireStartupLock(lockDir: string): Promise<() => void> {
  ensureSafeOwnerDir(path.dirname(lockDir));
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      try {
        writeFileSync(
          path.join(lockDir, "owner.json"),
          JSON.stringify({ pid: process.pid, at: Date.now() }),
          { mode: 0o600 },
        );
      } catch {
        // best effort owner note
      }
      return () => {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Check for stale lock from a dead process or aged > LOCK_STALE_MS.
      let stale = false;
      try {
        const ownerRaw = readFileSync(path.join(lockDir, "owner.json"), "utf8");
        const owner = JSON.parse(ownerRaw) as { pid?: number; at?: number };
        if (
          (typeof owner.pid === "number" && !isProcessAlive(owner.pid)) ||
          (typeof owner.at === "number" && Date.now() - owner.at > LOCK_STALE_MS)
        ) {
          stale = true;
        }
      } catch {
        try {
          const st = lstatSync(lockDir);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) stale = true;
        } catch {
          // lock vanished while checking
        }
      }
      if (stale) {
        try {
          rmSync(lockDir, { recursive: true, force: true });
        } catch {
          // ignore race
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for daemon startup lock (${lockDir}).`);
      }
      await sleep(50);
    }
  }
}

function openBoundedLogFd(logFile: string): number {
  ensureSafeOwnerDir(path.dirname(logFile));
  try {
    const st = statSync(logFile);
    if (st.size > MAX_DAEMON_LOG_BYTES) {
      rmSync(logFile, { force: true });
    }
  } catch {
    // file does not exist yet
  }
  return openSync(logFile, "a", 0o600);
}

function spawnDetachedDaemon(
  entryPath: string,
  logFile: string,
  env: Record<string, string | undefined>,
): void {
  const logFd = openBoundedLogFd(logFile);
  // Reset AGY_DELEGATION_DEPTH to 0 for the shared daemon process so a depth>=1
  // client cannot pin the daemon's base depth; per-connection clientDepth enforces
  // the caller's actual depth!
  const daemonEnv: Record<string, string | undefined> = {
    ...env,
    AGY_DELEGATION_DEPTH: "0",
  };
  try {
    const child = spawn(process.execPath, [entryPath, "daemon", "run"], {
      detached: true,
      cwd: os.homedir(),
      stdio: ["ignore", logFd, logFd],
      windowsHide: true,
      env: daemonEnv as NodeJS.ProcessEnv,
    });
    child.unref();
  } finally {
    try {
      closeSync(logFd);
    } catch {
      // ignore
    }
  }
}

/**
 * Restores the caller's original PATH on top of a normalized daemon environment
 * so protocol-1 and protocol-2 digest lookups still match pre-upgrade daemons
 * launched with relative PATH entries (which hashed literal PATH).
 */
function legacyDaemonEnv(
  normalized: Record<string, string | undefined>,
  rawEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  if (rawEnv.PATH === normalized.PATH && rawEnv.Path === normalized.Path) return normalized;
  return {
    ...normalized,
    PATH: rawEnv.PATH,
    Path: rawEnv.Path,
  };
}

/**
 * Tells daemons of earlier protocols that a newer version took over. No client
 * attaches to them any more, and only an attach says so: an idle one exits at
 * once, a busy one after its last client and run. Without this it stays for its
 * idle time, which `AGY_DAEMON_IDLE_SEC=0` makes endless.
 */
async function retirePreviousDaemon(
  env: Record<string, string | undefined>,
  entryPath: string,
  rawEnv: Record<string, string | undefined> = env,
): Promise<void> {
  const cfg = loadConfig(env);
  const entryHash = entryFileHash(entryPath, VERSION);
  const legacyEnv = legacyDaemonEnv(env, rawEnv);
  const envs = legacyEnv === env ? [env] : [legacyEnv, env];
  for (let proto = DAEMON_PROTO_VERSION - 1; proto >= 1; proto -= 1) {
    const seen = new Set<string>();
    for (const candidateEnv of envs) {
      try {
        const configDigest = daemonConfigDigest(cfg, candidateEnv, proto);
        if (seen.has(configDigest)) continue;
        seen.add(configDigest);
        const meta = readDaemonMeta(daemonPaths(configDigest, env).metaFile, proto);
        if (!meta || !isProcessAlive(meta.pid, meta.pidStart)) continue;
        const { socket } = await sendControl(meta, {
          type: "attach",
          proto,
          token: meta.token,
          version: VERSION,
          configDigest,
          clientDepth: 0,
          entryHash,
          clientCwd: process.cwd(),
        });
        socket.destroy();
      } catch {
        // Best-effort retirement of each prior protocol generation.
      }
    }
  }
}

export interface AttachDaemonOptions {
  env?: Record<string, string | undefined>;
  entryPath: string;
  cfg?: Config;
  clientCwd?: string;
  clientDepth?: number;
}

export interface AttachedDaemon {
  socket: net.Socket;
  leftover: Buffer;
  pid: number;
  bootId: string;
  version: string;
  mismatchedVersion?: boolean;
}

/**
 * Connects to the matching persistent local daemon, spawning one cleanly under
 * an atomic startup lock if none is running (or handing off cleanly when an
 * idle daemon runs an older version/entryHash).
 */
export async function connectOrStartDaemon(opts: AttachDaemonOptions): Promise<AttachedDaemon> {
  const clientCwd = path.resolve(opts.clientCwd ?? process.cwd());
  const entryPath = path.resolve(clientCwd, opts.entryPath);
  const rawEnv = opts.env ?? process.env;
  const env = normalizeDaemonEnv(rawEnv, clientCwd);
  const cfg = opts.cfg
    ? {
        ...opts.cfg,
        agyPath: resolveAgyPath(opts.cfg.agyPath, clientCwd),
        allowedRoots: resolveRoots(opts.cfg.allowedRoots, clientCwd),
        ...(opts.cfg.runStoreDir && !path.isAbsolute(opts.cfg.runStoreDir)
          ? { runStoreDir: path.resolve(clientCwd, opts.cfg.runStoreDir) }
          : {}),
      }
    : loadConfig(env);
  const configDigest = daemonConfigDigest(cfg, env);
  const entryHash = entryFileHash(entryPath, VERSION);
  const paths = daemonPaths(configDigest, env);
  const clientDepth = opts.clientDepth ?? delegationDepth(env);

  if (paths.socketDir) ensureSafeOwnerDir(paths.socketDir);

  const tryAttach = async (): Promise<
    | { ok: true; attached: AttachedDaemon }
    | { ok: false; retryAfterExit?: DaemonMeta; error?: string }
  > => {
    const meta = readDaemonMeta(paths.metaFile);
    if (!meta || meta.configDigest !== configDigest) return { ok: false };
    if (!isProcessAlive(meta.pid, meta.pidStart)) return { ok: false };
    try {
      const { socket, reply, leftover } = await sendControl(
        meta,
        {
          type: "attach",
          proto: DAEMON_PROTO_VERSION,
          token: meta.token,
          version: VERSION,
          entryHash,
          configDigest,
          clientCwd,
          clientDepth,
        },
        opts.env ?? process.env,
      );
      if (reply.ok && reply.kind === "attached") {
        return {
          ok: true,
          attached: {
            socket,
            leftover,
            pid: reply.pid,
            bootId: reply.bootId,
            version: reply.version,
            ...(reply.mismatchedVersion ? { mismatchedVersion: true } : {}),
          },
        };
      }
      socket.destroy();
      if (
        !reply.ok &&
        (reply.code === "version_mismatch_idle" || reply.code === "draining_closing")
      ) {
        return { ok: false, retryAfterExit: meta };
      }
      return {
        ok: false,
        error: !reply.ok ? `${reply.code}: ${reply.message}` : "Unexpected daemon reply.",
      };
    } catch {
      return { ok: false };
    }
  };

  const first = await tryAttach();
  if (first.ok) return first.attached;
  if (first.error) throw new Error(`Daemon attach refused (${first.error}).`);

  const releaseLock = await acquireStartupLock(paths.lockDir);
  try {
    if (first.retryAfterExit) await waitForDaemonExit(first.retryAfterExit, HANDOFF_EXIT_WAIT_MS);
    const second = await tryAttach();
    if (second.ok) return second.attached;
    if (second.error) throw new Error(`Daemon attach refused (${second.error}).`);
    if (second.retryAfterExit) await waitForDaemonExit(second.retryAfterExit, HANDOFF_EXIT_WAIT_MS);

    // Never unlink or replace a daemon that is still alive and owns this partition.
    const ownerMeta = readDaemonMeta(paths.metaFile);
    if (
      ownerMeta &&
      ownerMeta.configDigest === configDigest &&
      isProcessAlive(ownerMeta.pid, ownerMeta.pidStart)
    ) {
      throw new Error(
        `Existing daemon pid ${ownerMeta.pid} is still alive and unavailable for attach; wait for it to finish draining or run \`${SERVER_NAME} daemon stop --force\`.`,
      );
    }

    // Clean up any stale metadata/socket left by a crashed daemon before spawning.
    try {
      rmSync(paths.metaFile, { force: true });
    } catch {
      // ignore
    }
    if (process.platform !== "win32") {
      try {
        rmSync(paths.socketPath, { force: true });
      } catch {
        // ignore
      }
    }

    spawnDetachedDaemon(entryPath, paths.logFile, env);

    const deadline = Date.now() + SPAWN_READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const attempt = await tryAttach();
      if (attempt.ok) {
        if (rawEnv.PATH !== env.PATH || rawEnv.Path !== env.Path) {
          await retirePreviousDaemon(env, entryPath, rawEnv).catch(() => {});
        }
        return attempt.attached;
      }
      if (attempt.error) throw new Error(`Daemon attach refused (${attempt.error}).`);
      await sleep(50);
    }
    throw new Error(
      `Timed out waiting ${SPAWN_READY_TIMEOUT_MS}ms for local daemon to start (see ${paths.logFile}).`,
    );
  } finally {
    releaseLock();
  }
}

/**
 * Pipes raw MCP JSON-RPC bytes between process stdio and the attached daemon
 * socket. Closing stdin or signaling the proxy closes ONLY the proxy socket so
 * in-flight runs survive inside the persistent daemon (`AG-21`).
 */
export function bridgeStdioToSocket(
  attached: AttachedDaemon,
  stdin: NodeJS.ReadableStream = process.stdin,
  stdout: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  const { socket, leftover } = attached;
  return new Promise((resolve) => {
    let done = false;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (closeTimer) clearTimeout(closeTimer);
      stdin.off("end", onStdinClose);
      stdin.off("close", onStdinClose);
      stdin.off("error", onStdinClose);
      socket.off("close", finish);
      socket.off("end", finish);
      socket.off("error", finish);
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      try {
        stdin.unpipe?.(socket);
      } catch {
        // ignore
      }
      try {
        socket.unpipe(stdout);
      } catch {
        // ignore
      }
      if (!socket.destroyed) socket.destroy();
      resolve();
    };
    const onStdinClose = () => {
      if (done) return;
      try {
        if (!socket.writableEnded) socket.end();
      } catch {
        // ignore
      }
      closeTimer ??= setTimeout(finish, 1_000);
      closeTimer.unref?.();
    };
    const onSignal = () => {
      finish();
    };

    if (leftover.length > 0) stdout.write(leftover);
    socket.pipe(stdout, { end: false });
    stdin.pipe(socket, { end: true });
    socket.resume();

    stdin.once("end", onStdinClose);
    stdin.once("close", onStdinClose);
    stdin.once("error", onStdinClose);
    socket.once("close", finish);
    socket.once("end", finish);
    socket.once("error", finish);
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
}

export interface DiscoveredDaemon {
  key16: string;
  metaFile: string;
  meta: DaemonMeta;
  matchesCurrentConfig: boolean;
  status: DaemonStatusPayload | null;
}

async function queryStatusForMeta(meta: DaemonMeta): Promise<DaemonStatusPayload | null> {
  try {
    const { socket, reply } = await sendControl(meta, {
      type: "status",
      proto: meta.proto,
      token: meta.token,
    });
    socket.destroy();
    return reply.ok && reply.kind === "status" ? reply.status : null;
  } catch {
    return null;
  }
}

export async function queryDaemonStatus(
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Promise<DaemonStatusPayload | null> {
  const normalized = normalizeDaemonEnv(env, cwd);
  const cfg = loadConfig(normalized);
  const digest = daemonConfigDigest(cfg, normalized);
  const paths = daemonPaths(digest, normalized);
  const meta = readDaemonMeta(paths.metaFile);
  if (!meta || !isProcessAlive(meta.pid, meta.pidStart)) return null;
  return queryStatusForMeta(meta);
}

export interface UnsupportedDaemonPartition {
  key16: string;
  proto: number;
  pid?: number;
  version?: string;
}

export interface DaemonPartitionInventory {
  daemons: DiscoveredDaemon[];
  unsupported: UnsupportedDaemonPartition[];
  readError?: string;
}

/**
 * Inspects all daemon partitions under `cacheDir(env)/daemon/`, returning
 * live supported daemons, live/unverified newer-protocol partitions that this
 * CLI cannot control, and any non-ENOENT directory read failure.
 */
export async function inspectDaemonPartitions(
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Promise<DaemonPartitionInventory> {
  const normalized = normalizeDaemonEnv(env, cwd);
  const cfg = loadConfig(normalized);
  const currentDigest = daemonConfigDigest(cfg, normalized);
  const metaDir = path.join(cacheDir(normalized), "daemon");
  sweepStaleDaemonFiles(metaDir);
  let names: string[];
  try {
    names = readdirSync(metaDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { daemons: [], unsupported: [] };
    }
    return { daemons: [], unsupported: [], readError: (err as Error).message };
  }
  const found: DiscoveredDaemon[] = [];
  const unsupported: UnsupportedDaemonPartition[] = [];
  for (const name of names) {
    const m = /^([0-9a-f]{16})\.json$/.exec(name);
    if (!m) continue;
    const key16 = m[1]!;
    const metaFile = path.join(metaDir, name);
    const newer = readUnsupportedNewerDaemonMeta(metaFile);
    if (newer) {
      if (newer.pid === undefined || isProcessAlive(newer.pid, newer.pidStart)) {
        unsupported.push({
          key16,
          proto: newer.proto,
          ...(newer.pid !== undefined ? { pid: newer.pid } : {}),
          ...(newer.version ? { version: newer.version } : {}),
        });
      }
      continue;
    }
    const meta = readAnySupportedDaemonMeta(metaFile);
    if (!meta || !isProcessAlive(meta.pid, meta.pidStart)) continue;
    const status = await queryStatusForMeta(meta);
    found.push({
      key16,
      metaFile,
      meta,
      matchesCurrentConfig:
        meta.proto === DAEMON_PROTO_VERSION && meta.configDigest === currentDigest,
      status,
    });
  }
  found.sort(
    (a, b) =>
      Number(b.matchesCurrentConfig) - Number(a.matchesCurrentConfig) ||
      a.meta.startedAt - b.meta.startedAt,
  );
  return { daemons: found, unsupported };
}

/**
 * Lists all live supported daemons registered under `cacheDir(env)/daemon/`,
 * across both the current config partition and any other partitions, and sweeps
 * dead metadata files.
 */
export async function listLiveDaemons(
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Promise<DiscoveredDaemon[]> {
  return (await inspectDaemonPartitions(env, cwd)).daemons;
}

export interface StopDaemonResult {
  status: "stopped" | "draining" | "failed";
  stopped: boolean;
  inFlight: number;
  queued: number;
  pid?: number;
  message: string;
}

async function stopDaemonMeta(
  meta: DaemonMeta,
  mode: "drain" | "force",
): Promise<StopDaemonResult> {
  try {
    const { socket, reply } = await sendControl(meta, {
      type: "stop",
      proto: meta.proto,
      token: meta.token,
      mode,
    });
    socket.destroy();
    if (!reply.ok || reply.kind !== "stopping") {
      return {
        status: "failed",
        stopped: false,
        inFlight: 0,
        queued: 0,
        pid: meta.pid,
        message: !reply.ok ? reply.message : "Unexpected response from daemon.",
      };
    }
    if (mode === "force" || (reply.inFlight === 0 && reply.queued === 0)) {
      const exited = await waitForDaemonExit(meta, 3_000);
      return {
        status: exited ? "stopped" : "failed",
        stopped: exited,
        inFlight: reply.inFlight,
        queued: reply.queued,
        pid: meta.pid,
        message: exited
          ? `Stopped daemon pid ${meta.pid} (${mode}).`
          : `Daemon pid ${meta.pid} did not exit within 3000ms (${mode}).`,
      };
    }
    return {
      status: "draining",
      stopped: false,
      inFlight: reply.inFlight,
      queued: reply.queued,
      pid: meta.pid,
      message: `Daemon pid ${meta.pid} is draining (${reply.inFlight} running, ${reply.queued} queued) and will exit once idle.`,
    };
  } catch (err) {
    return {
      status: "failed",
      stopped: false,
      inFlight: 0,
      queued: 0,
      pid: meta.pid,
      message: `Failed to stop daemon pid ${meta.pid}: ${(err as Error).message}`,
    };
  }
}

export async function stopDaemon(
  mode: "drain" | "force",
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Promise<StopDaemonResult> {
  const normalized = normalizeDaemonEnv(env, cwd);
  const legacyEnv = legacyDaemonEnv(normalized, env);
  const cfg = loadConfig(normalized);
  for (let proto = DAEMON_PROTO_VERSION; proto >= 1; proto -= 1) {
    const candidateEnvs =
      proto >= 3 || legacyEnv === normalized ? [normalized] : [legacyEnv, normalized];
    const seen = new Set<string>();
    for (const candidateEnv of candidateEnvs) {
      const digest = daemonConfigDigest(cfg, candidateEnv, proto);
      if (seen.has(digest)) continue;
      seen.add(digest);
      const paths = daemonPaths(digest, normalized);
      const meta = readDaemonMeta(paths.metaFile, proto);
      if (meta && isProcessAlive(meta.pid, meta.pidStart)) {
        return stopDaemonMeta(meta, mode);
      }
    }
  }
  return {
    status: "stopped",
    stopped: true,
    inFlight: 0,
    queued: 0,
    message: "No running daemon for this config.",
  };
}

export async function stopAllDaemons(
  mode: "drain" | "force",
  env: Record<string, string | undefined> = process.env,
  cwd = process.cwd(),
): Promise<Array<{ key16: string; result: StopDaemonResult }>> {
  const daemons = await listLiveDaemons(env, cwd);
  const outcomes: Array<{ key16: string; result: StopDaemonResult }> = [];
  for (const d of daemons) {
    outcomes.push({ key16: d.key16, result: await stopDaemonMeta(d.meta, mode) });
  }
  return outcomes;
}

function formatStatusLine(st: DaemonStatusPayload): string {
  const uptimeSec = Math.max(0, Math.round((Date.now() - st.startedAt) / 1000));
  return (
    `pid ${st.pid}, v${st.version}, clients=${st.clients}, ` +
    `in_flight=${st.inFlight}, queued=${st.queued}, draining=${st.draining}, uptime=${uptimeSec}s, ` +
    `idle_timeout=${st.idleSec}s${st.pendingRestart ? ", pending_restart=true" : ""}`
  );
}

function formatUnsupportedLine(u: UnsupportedDaemonPartition): string {
  const parts = [`unsupported protocol v${u.proto}`];
  if (u.pid !== undefined) parts.push(`pid ${u.pid}`);
  if (u.version) parts.push(`v${u.version}`);
  return `${parts.join(", ")} (use a newer ${SERVER_NAME} CLI to manage it)`;
}

export async function runDaemonCli(
  args: readonly string[],
  opts: {
    entryPath: string;
    env?: Record<string, string | undefined>;
    out?: (line: string) => void;
    errOut?: (line: string) => void;
  },
): Promise<number> {
  const out = opts.out ?? console.log;
  const errOut = opts.errOut ?? console.error;
  const rawEnv = opts.env ?? process.env;
  const env = normalizeDaemonEnv(rawEnv);
  const [sub, ...rest] = args;

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    out(
      [
        `Usage: ${SERVER_NAME} daemon <command>`,
        "",
        "Commands:",
        "  status                       Show running daemon PID, clients, active runs, and drain state",
        "  start                        Start the persistent local daemon if not already running",
        "  stop [--drain|--force] [--all]  Drain and stop the daemon (--force immediate; --all every partition)",
        "  run                          Run the daemon in the foreground (used by detached startup / launchd)",
      ].join("\n"),
    );
    return 0;
  }

  if (sub === "run") {
    let resolveStop!: () => void;
    const stopped = new Promise<void>((r) => {
      resolveStop = r;
    });
    const running = await startDaemonServer({
      env,
      entryPath: opts.entryPath,
      onStopped: () => resolveStop(),
    });
    void retirePreviousDaemon(env, opts.entryPath, rawEnv).catch(() => {});
    const stopNow = () => {
      void running.close({ force: true });
    };
    process.once("SIGINT", stopNow);
    process.once("SIGTERM", stopNow);
    try {
      await stopped;
    } finally {
      process.off("SIGINT", stopNow);
      process.off("SIGTERM", stopNow);
    }
    return 0;
  }

  if (sub === "status") {
    const { daemons: all, unsupported, readError } = await inspectDaemonPartitions(rawEnv);
    if (readError) {
      errOut(`${SERVER_NAME} daemon: failed to inspect daemon directory: ${readError}`);
      return 1;
    }
    const matching = all.find((d) => d.matchesCurrentConfig);
    const others = all.filter((d) => !d.matchesCurrentConfig);
    const otherTotal = others.length + unsupported.length;
    if (matching) {
      const detail = matching.status
        ? formatStatusLine(matching.status)
        : `pid ${matching.meta.pid}, v${matching.meta.version}, status=unresponsive`;
      out(`${SERVER_NAME} daemon: running (${detail})`);
    } else if (otherTotal === 0) {
      out(`${SERVER_NAME} daemon: not running`);
      return 0;
    } else {
      out(
        `${SERVER_NAME} daemon: not running for this config (${otherTotal} running in other config partition(s))`,
      );
    }
    for (const o of others) {
      const detail = o.status
        ? formatStatusLine(o.status)
        : `pid ${o.meta.pid}, v${o.meta.version}, status=unresponsive`;
      out(`  other partition ${o.key16}: ${detail}`);
    }
    for (const u of unsupported) {
      out(`  other partition ${u.key16}: ${formatUnsupportedLine(u)}`);
    }
    if (others.length > 0) {
      out(`  hint: run \`${SERVER_NAME} daemon stop --all\` to stop all partitions`);
    }
    return 0;
  }

  if (sub === "start") {
    const attached = await connectOrStartDaemon({ env: rawEnv, entryPath: opts.entryPath });
    attached.socket.destroy();
    out(`${SERVER_NAME} daemon: running (pid ${attached.pid}, v${attached.version})`);
    return 0;
  }

  if (sub === "stop") {
    const force = rest.includes("--force");
    const stopAll = rest.includes("--all");
    const mode = force ? "force" : "drain";
    if (stopAll) {
      const { daemons, unsupported, readError } = await inspectDaemonPartitions(rawEnv);
      if (readError) {
        errOut(`${SERVER_NAME} daemon: failed to inspect daemon directory: ${readError}`);
        return 1;
      }
      if (daemons.length === 0 && unsupported.length === 0) {
        out(`${SERVER_NAME} daemon: No running daemons.`);
        return 0;
      }
      let failed = false;
      for (const d of daemons) {
        const result = await stopDaemonMeta(d.meta, mode);
        if (result.status === "failed") {
          failed = true;
          errOut(`${SERVER_NAME} daemon [${d.key16}]: ${result.message}`);
        } else {
          out(`${SERVER_NAME} daemon [${d.key16}]: ${result.message}`);
        }
      }
      for (const u of unsupported) {
        failed = true;
        errOut(`${SERVER_NAME} daemon [${u.key16}]: cannot stop ${formatUnsupportedLine(u)}`);
      }
      return failed ? 1 : 0;
    }
    const res = await stopDaemon(mode, rawEnv);
    if (res.status === "failed") {
      errOut(`${SERVER_NAME} daemon: ${res.message}`);
      return 1;
    }
    out(`${SERVER_NAME} daemon: ${res.message}`);
    if (res.pid === undefined) {
      const inv = await inspectDaemonPartitions(rawEnv);
      if (inv.readError) {
        errOut(`${SERVER_NAME} daemon: failed to inspect other partitions: ${inv.readError}`);
        return 1;
      }
      const others = inv.daemons.filter((d) => !d.matchesCurrentConfig);
      if (others.length > 0) {
        out(
          `${SERVER_NAME} daemon: ${others.length} daemon(s) running in other config partition(s) ` +
            `(pids: ${others.map((o) => o.meta.pid).join(", ")}); pass \`--all\` to stop them.`,
        );
      }
      for (const u of inv.unsupported) {
        errOut(`${SERVER_NAME} daemon [${u.key16}]: ${formatUnsupportedLine(u)}`);
      }
    }
    return 0;
  }

  errOut(
    `${SERVER_NAME} daemon: unknown subcommand "${sub}". Run \`${SERVER_NAME} daemon --help\`.`,
  );
  return 2;
}
