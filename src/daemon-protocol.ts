import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Config } from "./config.js";
import { cacheDir, renameAtomicSync } from "./cooldown-store.js";
import { configDir } from "./preferences.js";
import { currentProcessStartToken, readProcessStartToken } from "./process-identity.js";
import { runsDir } from "./run-store.js";

/**
 * 2: an attaching client also sends its environment.
 * 3: partition digest hashes the resolved agy executable (not raw PATH) and
 *    the daemon pins AGY_PATH to that resolved binary.
 */
export const DAEMON_PROTO_VERSION = 3;
export const MAX_HANDSHAKE_BYTES = 16 * 1024;
/** Above what an OS lets a process start with, also after JSON escaping. */
export const MAX_CLIENT_ENV_BYTES = 16 * 1024 * 1024;
export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const MAX_DAEMON_CLIENTS = 64;
export const MAX_DAEMON_LOG_BYTES = 256 * 1024;
/** macOS/BSD `sockaddr_un.sun_path` limit is 104 bytes; keep a safety margin. */
const MAX_POSIX_SOCKET_BYTES = 96;

export interface DaemonPaths {
  key12: string;
  key16: string;
  metaDir: string;
  metaFile: string;
  lockDir: string;
  logFile: string;
  socketDir?: string;
  socketPath: string;
}

export interface DaemonMeta {
  proto: typeof DAEMON_PROTO_VERSION;
  pid: number;
  pidStart?: string;
  bootId: string;
  version: string;
  entryHash: string;
  configDigest: string;
  socketPath: string;
  token: string;
  startedAt: number;
}

export interface DaemonRuntimeSummary {
  mode: "daemon" | "direct";
  pid: number;
  bootId: string;
  clients: number;
  idleSec: number;
  startedAt: number;
  socketPath?: string;
  pendingRestart?: boolean;
}

export interface DaemonStatusPayload extends DaemonRuntimeSummary {
  version: string;
  entryHash: string;
  inFlight: number;
  queued: number;
  draining: boolean;
  safeToUpdate: boolean;
}

export type DaemonClientHello =
  | {
      type: "attach";
      proto: number;
      token: string;
      version: string;
      entryHash: string;
      configDigest: string;
      clientCwd: string;
      clientDepth: number;
    }
  | { type: "status"; proto: number; token: string }
  | { type: "ping"; proto: number; token: string }
  | {
      type: "stop";
      proto: number;
      token: string;
      mode: "drain" | "force";
    };

/** The second line of an attach, sent only after the daemon accepted the first. */
export interface DaemonClientEnv {
  env: Record<string, string>;
}

export type DaemonErrorCode =
  | "bad_token"
  | "bad_proto"
  | "config_mismatch"
  | "version_mismatch_idle"
  | "busy_limit"
  | "draining_closing"
  | "bad_request";

export type DaemonServerReply =
  | { ok: true; kind: "send_env" }
  | {
      ok: true;
      kind: "attached";
      pid: number;
      bootId: string;
      version: string;
      entryHash: string;
      draining: boolean;
      mismatchedVersion?: boolean;
    }
  | { ok: true; kind: "status"; status: DaemonStatusPayload }
  | { ok: true; kind: "pong"; pid: number; version: string }
  | { ok: true; kind: "stopping"; mode: "drain" | "force"; inFlight: number; queued: number }
  | { ok: false; code: DaemonErrorCode; message: string };

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = sortKeysDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

const BENIGN_DISCONNECT_CODES: ReadonlySet<string> = new Set([
  "EPIPE",
  "ECONNRESET",
  "ECONNABORTED",
  "ECANCELED",
  "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END",
]);

/** True when a stdio/socket write failed only because the peer already disconnected. */
export function isBenignDisconnectError(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const e = err as { code?: unknown; cause?: unknown };
  if (typeof e.code === "string" && BENIGN_DISCONNECT_CODES.has(e.code)) return true;
  return e.cause !== undefined && e.cause !== err
    ? isBenignDisconnectError(e.cause, depth + 1)
    : false;
}

/**
 * Resolves `command` (either a path or bare executable name) to its canonical
 * realpath on disk when executable, so daemons share a partition across hosts
 * whose `PATH` strings differ while resolving to the same `agy` binary.
 */
export function resolveAgyExecutable(
  command: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  baseCwd: string = process.cwd(),
): string {
  const trimmed = command.trim();
  if (!trimmed) return "";
  const hasSep = trimmed.includes("/") || (platform === "win32" && trimmed.includes("\\"));
  if (hasSep) {
    const abs = path.resolve(baseCwd, trimmed);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }
  const delim = platform === "win32" ? ";" : ":";
  const rawPath = platform === "win32" ? (env.PATH ?? env.Path ?? "") : (env.PATH ?? "");
  const pathDirs = rawPath.split(delim).filter(Boolean);
  let candidates: string[];
  if (platform === "win32" && !path.extname(trimmed)) {
    const exts = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .filter(Boolean)
      .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
    candidates = [
      ...new Set(exts.flatMap((ext) => [`${trimmed}${ext}`, `${trimmed}${ext.toLowerCase()}`])),
    ];
  } else {
    candidates = [trimmed];
  }
  for (const dir of pathDirs) {
    const resolvedDir = path.isAbsolute(dir) ? dir : path.resolve(baseCwd, dir);
    for (const name of candidates) {
      const full = path.join(resolvedDir, name);
      try {
        if (!statSync(full).isFile()) continue;
        if (platform !== "win32") accessSync(full, fsConstants.X_OK);
        try {
          return realpathSync(full);
        } catch {
          return full;
        }
      } catch {
        // not executable or absent here
      }
    }
  }
  return trimmed;
}

/**
 * Canonical digest partitioning daemons by effective security/runtime config and
 * storage roots. Excludes per-client `AGY_DELEGATION_DEPTH` and `AGY_DAEMON` so
 * nested children share the matching daemon while enforcing per-connection depth.
 *
 * Protocol >= 3 hashes the resolved `agy` executable rather than raw `PATH` so
 * hosts with different shell `PATH` ordering still share one daemon (each client
 * sends its own run environment on attach via `clientRunEnv`, while the daemon
 * pins `AGY_PATH` to the resolved executable). Protocols 1 and 2 retain their
 * historical shapes so upgrades retire pre-upgrade daemons cleanly.
 */
export function daemonConfigDigest(
  cfg: Config,
  env: Record<string, string | undefined> = process.env,
  proto: number = DAEMON_PROTO_VERSION,
): string {
  const { daemon: _d, ...cfgWithoutMode } = cfg;
  const canonical =
    proto >= 3
      ? sortKeysDeep({
          // A client never attaches to a daemon of another protocol. Protocol 1 had no field.
          proto,
          cfg: {
            ...cfgWithoutMode,
            agyPath: resolveAgyExecutable(cfgWithoutMode.agyPath, env),
          },
          cacheDir: path.resolve(cacheDir(env)),
          configDir: path.resolve(configDir(env)),
          runsDir: path.resolve(cfg.runStoreDir ?? runsDir(env)),
          home: env.HOME ?? env.USERPROFILE ?? "",
          agyBin: env.AGY_BIN ? resolveAgyExecutable(env.AGY_BIN, env) : "",
        })
      : sortKeysDeep({
          ...(proto > 1 ? { proto } : {}),
          cfg: cfgWithoutMode,
          cacheDir: path.resolve(cacheDir(env)),
          configDir: path.resolve(configDir(env)),
          runsDir: path.resolve(cfg.runStoreDir ?? runsDir(env)),
          home: env.HOME ?? env.USERPROFILE ?? "",
          pathEnv: env.PATH ?? "",
          agyBin: env.AGY_BIN ?? "",
        });
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

const TEMP_ENV_KEYS: ReadonlySet<string> = new Set(["TMPDIR", "TMP", "TEMP"]);

/**
 * The environment agy gets for a client's runs: the client's own, never merged
 * with the daemon's, which is that of whichever client started the daemon. Only
 * the temp directory stays the daemon's, because the run log and the sandbox
 * rules are set up with it. Returns undefined when `raw` is not an environment.
 */
export function clientRunEnv(
  raw: unknown,
  daemonEnv: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (!entries.every((e): e is [string, string] => typeof e[1] === "string")) return undefined;
  const temp = Object.entries(daemonEnv).filter(
    (e): e is [string, string] => TEMP_ENV_KEYS.has(e[0].toUpperCase()) && e[1] !== undefined,
  );
  return Object.fromEntries([
    ...entries.filter(([key]) => !TEMP_ENV_KEYS.has(key.toUpperCase())),
    ...temp,
  ]);
}

/** Short SHA-256 digest of the loaded entrypoint file bytes + version for drift detection. */
export function entryFileHash(entryPath: string, version: string): string {
  const hash = createHash("sha256").update(version).update("\0");
  try {
    hash.update(readFileSync(entryPath));
  } catch {
    hash.update(entryPath);
  }
  return hash.digest("hex").slice(0, 16);
}

/**
 * Resolves IPC socket/pipe and atomic metadata paths for a daemon partition.
 * Keeps POSIX Unix socket paths well below macOS's 104-byte `sun_path` limit.
 */
export function daemonPaths(
  configDigest: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): DaemonPaths {
  const key12 = configDigest.slice(0, 12);
  const key16 = configDigest.slice(0, 16);
  const metaDir = path.join(cacheDir(env), "daemon");
  const metaFile = path.join(metaDir, `${key16}.json`);
  const lockDir = path.join(metaDir, `${key16}.lock`);
  const logFile = path.join(metaDir, `${key16}.log`);

  if (platform === "win32") {
    const userTag = createHash("sha256")
      .update(env.USERNAME ?? env.USER ?? os.userInfo().username ?? "user")
      .digest("hex")
      .slice(0, 8);
    return {
      key12,
      key16,
      metaDir,
      metaFile,
      lockDir,
      logFile,
      socketPath: `\\\\.\\pipe\\antigravity-mcp-${userTag}-${key16}`,
    };
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const rawTmp = env.TMPDIR || env.TMP || env.TEMP || os.tmpdir();
  const baseTmp = rawTmp.replace(/\/+$/, "") || "/tmp";
  const primaryDir = path.join(baseTmp, `agy-${uid}`);
  const primarySock = path.join(primaryDir, `${key12}.sock`);
  if (Buffer.byteLength(primarySock, "utf8") <= MAX_POSIX_SOCKET_BYTES) {
    return {
      key12,
      key16,
      metaDir,
      metaFile,
      lockDir,
      logFile,
      socketDir: primaryDir,
      socketPath: primarySock,
    };
  }
  const shortDir = path.join("/tmp", `agy-${uid}`);
  return {
    key12,
    key16,
    metaDir,
    metaFile,
    lockDir,
    logFile,
    socketDir: shortDir,
    socketPath: path.join(shortDir, `${key12}.sock`),
  };
}

/**
 * Ensures `dir` is an owner-only (`0700`) real directory (never a symlink) owned
 * by the current UID on POSIX. Fails closed on symlink or foreign ownership.
 */
export function ensureSafeOwnerDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing unsafe daemon directory (not a real directory): ${dir}`);
  }
  if (process.platform !== "win32" && typeof process.getuid === "function") {
    if (st.uid !== process.getuid()) {
      throw new Error(`Refusing daemon directory owned by uid ${st.uid}: ${dir}`);
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
      // best effort on non-POSIX filesystems
    }
  }
}

/** Constant-time verification of the 256-bit daemon attach token. */
export function verifyDaemonToken(expected: string, actual: unknown): boolean {
  if (typeof actual !== "string" || !expected) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Writes `DaemonMeta` atomically with `0600` permissions inside a `0700` dir. */
export function writeDaemonMeta(metaFile: string, meta: DaemonMeta): void {
  const dir = path.dirname(metaFile);
  ensureSafeOwnerDir(dir);
  const tmp = `${metaFile}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(meta), { encoding: "utf8", mode: 0o600 });
    renameAtomicSync(tmp, metaFile);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Reads and validates `DaemonMeta`, returning null if missing or malformed. */
export function readDaemonMeta(
  metaFile: string,
  proto: number = DAEMON_PROTO_VERSION,
): DaemonMeta | null {
  try {
    const raw = JSON.parse(readFileSync(metaFile, "utf8")) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== "object" ||
      raw.proto !== proto ||
      typeof raw.pid !== "number" ||
      !Number.isInteger(raw.pid) ||
      raw.pid <= 0 ||
      typeof raw.bootId !== "string" ||
      typeof raw.version !== "string" ||
      typeof raw.entryHash !== "string" ||
      typeof raw.configDigest !== "string" ||
      typeof raw.socketPath !== "string" ||
      typeof raw.token !== "string" ||
      raw.token.length < 32 ||
      typeof raw.startedAt !== "number"
    ) {
      return null;
    }
    return raw as unknown as DaemonMeta;
  } catch {
    return null;
  }
}

/** Reads `DaemonMeta` for the highest supported protocol (`1..DAEMON_PROTO_VERSION`). */
export function readAnySupportedDaemonMeta(metaFile: string): DaemonMeta | null {
  for (let proto = DAEMON_PROTO_VERSION; proto >= 1; proto -= 1) {
    const meta = readDaemonMeta(metaFile, proto);
    if (meta) return meta;
  }
  return null;
}

export interface UnsupportedNewerDaemonMeta {
  proto: number;
  pid?: number;
  pidStart?: string;
  version?: string;
}

/**
 * Returns summary info when `metaFile` records a daemon protocol newer than
 * this binary understands, so sweeps preserve it and CLI discovery reports it.
 */
export function readUnsupportedNewerDaemonMeta(
  metaFile: string,
): UnsupportedNewerDaemonMeta | null {
  try {
    const raw = JSON.parse(readFileSync(metaFile, "utf8")) as Record<string, unknown>;
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.proto !== "number" ||
      !Number.isInteger(raw.proto) ||
      raw.proto <= DAEMON_PROTO_VERSION
    ) {
      return null;
    }
    return {
      proto: raw.proto,
      ...(typeof raw.pid === "number" && Number.isInteger(raw.pid) && raw.pid > 0
        ? { pid: raw.pid }
        : {}),
      ...(typeof raw.pidStart === "string" && raw.pidStart ? { pidStart: raw.pidStart } : {}),
      ...(typeof raw.version === "string" && raw.version ? { version: raw.version } : {}),
    };
  } catch {
    return null;
  }
}

const HEX16_META_RE = /^([0-9a-f]{16})\.json$/;
const HEX16_LOG_RE = /^([0-9a-f]{16})\.log$/;
const META_TMP_RE = /^[0-9a-f]{16}\.json\.\d+\.[0-9a-f]+\.tmp$/;

type PartitionLockKind = "startup" | "sweep";

interface PartitionLockOwner {
  pid?: number;
  pidStart?: string;
  kind?: PartitionLockKind;
  token?: string;
  at?: number;
}

function writePartitionLockOwner(
  lockDir: string,
  kind: PartitionLockKind,
  requireOwner: boolean,
): (() => void) | null {
  const ownerFile = path.join(lockDir, "owner.json");
  const token = randomBytes(8).toString("hex");
  const pidStart = currentProcessStartToken();
  const tmp = path.join(lockDir, `owner.${process.pid}.${token}.tmp`);
  let wroteOwner = false;
  try {
    writeFileSync(
      tmp,
      JSON.stringify({
        pid: process.pid,
        ...(pidStart ? { pidStart } : {}),
        kind,
        token,
        at: Date.now(),
      }),
      { encoding: "utf8", mode: 0o600 },
    );
    renameAtomicSync(tmp, ownerFile);
    wroteOwner = true;
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    if (requireOwner) {
      try {
        rmSync(lockDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      return null;
    }
  }
  return () => {
    if (wroteOwner) {
      try {
        const current = JSON.parse(readFileSync(ownerFile, "utf8")) as { token?: unknown };
        if (typeof current.token === "string" && current.token !== token) return;
      } catch {
        // unreadable or already removed
      }
    }
    try {
      rmSync(lockDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  };
}

/**
 * Acquires the per-partition startup lock directory with bounded waiting and
 * stale-lock recovery. Shared by detached launcher startup and foreground
 * `startDaemonServer` so neither can race with `sweepStaleDaemonFiles` or a
 * concurrent replacement startup.
 *
 * A live `sweep` lock is never reclaimed by age alone so a slow or paused sweep
 * cannot wake up and unlink a newly started replacement daemon's files.
 */
export async function acquireStartupLock(
  lockDir: string,
  opts: { waitMs?: number; staleMs?: number } = {},
): Promise<() => void> {
  const waitMs = opts.waitMs ?? 8_000;
  const staleMs = opts.staleMs ?? 15_000;
  ensureSafeOwnerDir(path.dirname(lockDir));
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      mkdirSync(lockDir, { mode: 0o700 });
      return writePartitionLockOwner(lockDir, "startup", false)!;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        const ownerRaw = readFileSync(path.join(lockDir, "owner.json"), "utf8");
        const owner = JSON.parse(ownerRaw) as PartitionLockOwner;
        const hasPid =
          typeof owner.pid === "number" && Number.isInteger(owner.pid) && owner.pid > 0;
        if (hasPid && !isProcessAlive(owner.pid!, owner.pidStart)) {
          stale = true;
        } else if (
          !(owner.kind === "sweep" && hasPid) &&
          typeof owner.at === "number" &&
          Date.now() - owner.at > staleMs
        ) {
          stale = true;
        } else if (!hasPid && typeof owner.at !== "number") {
          const st = lstatSync(lockDir);
          if (Date.now() - st.mtimeMs > staleMs) stale = true;
        }
      } catch {
        try {
          const st = lstatSync(lockDir);
          if (Date.now() - st.mtimeMs > staleMs) stale = true;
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

/**
 * Acquires the per-partition startup lock directory without blocking. Returns a
 * release callback on success or `null` when a startup or another sweep already
 * holds the partition lock (or when owner metadata cannot be persisted).
 */
function tryAcquirePartitionLockSync(lockDir: string): (() => void) | null {
  try {
    mkdirSync(lockDir, { mode: 0o700 });
  } catch {
    return null;
  }
  return writePartitionLockOwner(lockDir, "sweep", true);
}

/**
 * Best-effort cleanup of dead daemon metadata, stale POSIX sockets, empty
 * orphan logs, and aged non-empty orphan logs in `metaDir`.
 *
 * Acquires each partition's startup lock before unlinking stale files and
 * re-verifies metadata under the lock so concurrent replacement startup cannot
 * lose its newly published metadata, socket, or log.
 */
export function sweepStaleDaemonFiles(
  metaDir: string,
  opts: {
    skipKey16?: string;
    now?: number;
    orphanLogAgeMs?: number;
    lockStaleMs?: number;
  } = {},
): number {
  const now = opts.now ?? Date.now();
  const orphanLogAgeMs = opts.orphanLogAgeMs ?? 24 * 60 * 60 * 1000;
  const lockStaleMs = opts.lockStaleMs ?? 15_000;
  try {
    const dirSt = lstatSync(metaDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return 0;
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (dirSt.uid !== process.getuid() || (dirSt.mode & 0o022) !== 0) return 0;
    }
  } catch {
    return 0;
  }
  let entries: string[];
  try {
    entries = readdirSync(metaDir);
  } catch {
    return 0;
  }
  const liveKeys = new Set<string>();
  if (opts.skipKey16) liveKeys.add(opts.skipKey16);
  let removed = 0;

  for (const name of entries) {
    const full = path.join(metaDir, name);
    if (META_TMP_RE.test(name)) {
      try {
        const st = lstatSync(full);
        if (st.isFile() && now - st.mtimeMs >= lockStaleMs) {
          rmSync(full, { force: true });
          removed += 1;
        }
      } catch {
        // ignore
      }
      continue;
    }
    const m = HEX16_META_RE.exec(name);
    if (!m) continue;
    const key16 = m[1]!;
    if (key16 === opts.skipKey16 || readUnsupportedNewerDaemonMeta(full)) {
      liveKeys.add(key16);
      continue;
    }
    const preMeta = readAnySupportedDaemonMeta(full);
    if (preMeta && isProcessAlive(preMeta.pid, preMeta.pidStart)) {
      liveKeys.add(key16);
      continue;
    }
    const release = tryAcquirePartitionLockSync(path.join(metaDir, `${key16}.lock`));
    if (!release) {
      liveKeys.add(key16);
      continue;
    }
    try {
      // Re-verify under the partition startup lock so a replacement daemon
      // published before we acquired the lock is never disturbed.
      if (!lstatSync(full, { throwIfNoEntry: false })) continue;
      if (readUnsupportedNewerDaemonMeta(full)) {
        liveKeys.add(key16);
        continue;
      }
      const meta = readAnySupportedDaemonMeta(full);
      if (meta && isProcessAlive(meta.pid, meta.pidStart)) {
        liveKeys.add(key16);
        continue;
      }
      try {
        rmSync(full, { force: true });
        removed += 1;
      } catch {
        // ignore
      }
      if (process.platform !== "win32" && meta?.socketPath) {
        try {
          const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
          const expectedSocketName = `${key16.slice(0, 12)}.sock`;
          const sockDir = path.dirname(meta.socketPath);
          const sockDirSt = lstatSync(sockDir, { throwIfNoEntry: false });
          const sockDirValid =
            Boolean(sockDirSt) &&
            !sockDirSt!.isSymbolicLink() &&
            sockDirSt!.isDirectory() &&
            (uid === undefined ||
              (sockDirSt!.uid === uid && path.basename(sockDir) === `agy-${uid}`));
          if (path.basename(meta.socketPath) === expectedSocketName && sockDirValid) {
            const sockSt = lstatSync(meta.socketPath, { throwIfNoEntry: false });
            if (
              sockSt &&
              !sockSt.isSymbolicLink() &&
              (sockSt.isSocket() || sockSt.isFile()) &&
              (uid === undefined || sockSt.uid === uid)
            ) {
              rmSync(meta.socketPath, { force: true });
              removed += 1;
            }
          }
        } catch {
          // ignore
        }
      }
    } finally {
      release();
    }
  }

  for (const name of entries) {
    const m = HEX16_LOG_RE.exec(name);
    if (!m) continue;
    const key16 = m[1]!;
    if (liveKeys.has(key16)) continue;
    const release = tryAcquirePartitionLockSync(path.join(metaDir, `${key16}.lock`));
    if (!release) continue;
    try {
      if (lstatSync(path.join(metaDir, `${key16}.json`), { throwIfNoEntry: false })) continue;
      const full = path.join(metaDir, name);
      try {
        const st = lstatSync(full);
        if (!st.isFile()) continue;
        if (st.size === 0 || now - st.mtimeMs >= orphanLogAgeMs) {
          rmSync(full, { force: true });
          removed += 1;
        }
      } catch {
        // ignore
      }
    } finally {
      release();
    }
  }
  return removed;
}

export function isProcessAlive(pid: number, pidStart?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  // A recycled PID is not the owner. Keep the partition occupied on uncertain identity.
  if (typeof pidStart !== "string" || !pidStart) return true;
  const current = readProcessStartToken(pid);
  return current === undefined || current === pidStart;
}

/**
 * Reads exactly one NDJSON line (`<= maxBytes`) from `socket` with a bounded
 * timeout, returning the line and any buffered leftover bytes so the caller can
 * `socket.unshift(leftover)` before handing the stream to `StdioServerTransport`.
 */
export function readOneNdjsonLine(
  socket: net.Socket,
  opts: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<{ line: string; leftover: Buffer }> {
  const maxBytes = opts.maxBytes ?? MAX_HANDSHAKE_BYTES;
  const timeoutMs = opts.timeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
      socket.off("close", onEnd);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error("Socket closed before completing daemon handshake."));
    const onData = (chunk: Buffer) => {
      if (settled) return;
      const nl = chunk.indexOf(0x0a);
      if (nl === -1) {
        total += chunk.length;
        if (total > maxBytes) {
          fail(new Error(`Daemon handshake line exceeded ${maxBytes} bytes.`));
          return;
        }
        chunks.push(chunk);
        return;
      }
      const linePart = chunk.subarray(0, nl);
      if (total + linePart.length > maxBytes) {
        fail(new Error(`Daemon handshake line exceeded ${maxBytes} bytes.`));
        return;
      }
      chunks.push(linePart);
      const leftover = chunk.subarray(nl + 1);
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      settled = true;
      cleanup();
      socket.pause();
      resolve({ line, leftover });
    };

    const timer = setTimeout(() => {
      fail(new Error(`Daemon handshake timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();

    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("end", onEnd);
    socket.once("close", onEnd);
    // An earlier line left the socket paused, and a listener does not undo that.
    socket.resume();
  });
}

export function writeNdjsonLine(socket: net.Socket, payload: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${JSON.stringify(payload)}\n`, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}
