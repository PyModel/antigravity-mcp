import { randomBytes } from "node:crypto";
import { chmodSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import { loadConfig, type Config } from "./config.js";
import {
  acquireStartupLock,
  clientRunEnv,
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  entryFileHash,
  isBenignDisconnectError,
  isProcessAlive,
  MAX_CLIENT_ENV_BYTES,
  MAX_DAEMON_CLIENTS,
  readDaemonMeta,
  readOneNdjsonLine,
  resolveAgyExecutable,
  sweepStaleDaemonFiles,
  verifyDaemonToken,
  writeDaemonMeta,
  writeNdjsonLine,
  type DaemonClientEnv,
  type DaemonClientHello,
  type DaemonMeta,
  type DaemonRuntimeSummary,
  type DaemonServerReply,
  type DaemonStatusPayload,
} from "./daemon-protocol.js";
import type { ClientSession } from "./delegation-types.js";
import { SERVER_NAME } from "./identity.js";
import { currentProcessStartToken } from "./process-identity.js";
import { PROCESS_BOOT_ID } from "./run-store.js";
import { createServerRuntime, VERSION, type ServerRuntime } from "./server.js";

export interface DaemonServerOptions {
  env?: Record<string, string | undefined>;
  /** Caller's pre-normalization env (original PATH) for legacy proto-1/2 retirement. */
  rawEnv?: Record<string, string | undefined>;
  entryPath: string;
  cfg?: Config;
  /** Override for unit tests. */
  idleCheckMs?: number;
  /** True when the caller (`connectOrStartDaemon`) already holds `paths.lockDir`. */
  startupLockHeld?: boolean;
  /** Called once the daemon finishes shutting down (default: process exits naturally). */
  onStopped?: () => void;
}

export interface RunningDaemon {
  readonly meta: DaemonMeta;
  readonly socketPath: string;
  readonly metaFile: string;
  status(): DaemonStatusPayload;
  close(opts?: { force?: boolean }): Promise<void>;
}

/**
 * Starts the persistent multiplexed local MCP daemon (`AG-21`).
 *
 * Accepts multiple thin stdio-proxy connections over an owner-only Unix domain
 * socket (POSIX) or Windows named pipe, authenticates each with a 256-bit
 * per-daemon token via `timingSafeEqual`, and multiplexes native MCP sessions
 * (`2026-07-28` and `2025-11-25`) onto one shared `ServerRuntime` so runs
 * survive client disconnects and restarts.
 */
function isSocketListening(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createConnection(socketPath);
    let settled = false;
    const done = (listening: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      resolve(listening);
    };
    const timer = setTimeout(() => done(true), 300);
    timer.unref?.();
    probe.once("connect", () => done(true));
    probe.once("error", () => done(false));
  });
}

const DRAINING_REPLY: DaemonServerReply = {
  ok: false,
  code: "draining_closing",
  message: "Daemon is draining to shut down.",
};

function sendRetireAttach(
  meta: DaemonMeta,
  proto: number,
  configDigest: string,
  entryHash: string,
): Promise<void> {
  return new Promise((resolve) => {
    const socket = net.createConnection(meta.socketPath);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve();
    };
    const timer = setTimeout(finish, 2_000);
    timer.unref?.();
    socket.on("error", finish);
    socket.once("connect", () => {
      void writeNdjsonLine(socket, {
        type: "attach",
        proto,
        token: meta.token,
        version: VERSION,
        configDigest,
        clientDepth: 0,
        entryHash,
        clientCwd: process.cwd(),
      })
        .then(() => readOneNdjsonLine(socket, { timeoutMs: 2_000 }))
        .catch(() => {})
        .finally(finish);
    });
  });
}

export async function startDaemonServer(opts: DaemonServerOptions): Promise<RunningDaemon> {
  const env = opts.env ?? process.env;
  const baseCfg = opts.cfg ?? loadConfig(env);
  // Resolve the canonical `agy` executable once up front so the published
  // partition digest and the pinned runtime `AGY_PATH` cannot diverge mid-startup.
  const resolvedAgy = resolveAgyExecutable(baseCfg.agyPath, env);
  const pinnedAgy = path.isAbsolute(resolvedAgy) ? resolvedAgy : undefined;
  const runtimeEnv =
    pinnedAgy && pinnedAgy !== env.AGY_PATH ? { ...env, AGY_PATH: pinnedAgy } : env;
  const cfg =
    pinnedAgy && pinnedAgy !== baseCfg.agyPath ? { ...baseCfg, agyPath: pinnedAgy } : baseCfg;
  const configDigest = daemonConfigDigest(cfg, runtimeEnv);
  const entryHash = entryFileHash(opts.entryPath, VERSION);
  const paths = daemonPaths(configDigest, runtimeEnv);
  const token = randomBytes(32).toString("hex");
  const startedAt = Date.now();
  const pidStart = currentProcessStartToken();

  ensureSafeOwnerDir(paths.metaDir);
  const releaseStartupLock = opts.startupLockHeld
    ? undefined
    : await acquireStartupLock(paths.lockDir);
  try {
    try {
      sweepStaleDaemonFiles(paths.metaDir, { skipKey16: paths.key16 });
    } catch {
      // Best-effort sweep of dead daemon files from previous runs.
    }
    const existing = readDaemonMeta(paths.metaFile);
    if (
      existing &&
      existing.configDigest === configDigest &&
      existing.pid !== process.pid &&
      isProcessAlive(existing.pid, existing.pidStart)
    ) {
      throw new Error(
        `Refusing to start daemon: pid ${existing.pid} already owns this configuration partition.`,
      );
    }
    if (paths.socketDir) {
      ensureSafeOwnerDir(paths.socketDir);
      if (await isSocketListening(paths.socketPath)) {
        throw new Error(
          `Refusing to start daemon: another process is already listening on ${paths.socketPath}.`,
        );
      }
      try {
        rmSync(paths.socketPath, { force: true });
      } catch {
        // ignore missing stale socket
      }
    }

    const retiredLegacyDigests = new Set<string>();
    const retirePreviousForEnv = async (
      callerEnv: Record<string, string | undefined>,
    ): Promise<void> => {
      const candidateEnvs =
        callerEnv.PATH === env.PATH && callerEnv.Path === env.Path
          ? [env]
          : [{ ...env, PATH: callerEnv.PATH, Path: callerEnv.Path }, env];
      for (let proto = DAEMON_PROTO_VERSION - 1; proto >= 1; proto -= 1) {
        for (const candidateEnv of candidateEnvs) {
          try {
            const legacyDigest = daemonConfigDigest(baseCfg, candidateEnv, proto);
            const dedupeKey = `${proto}:${legacyDigest}`;
            if (retiredLegacyDigests.has(dedupeKey)) continue;
            retiredLegacyDigests.add(dedupeKey);
            const legacyMeta = readDaemonMeta(daemonPaths(legacyDigest, env).metaFile, proto);
            if (!legacyMeta || !isProcessAlive(legacyMeta.pid, legacyMeta.pidStart)) continue;
            await sendRetireAttach(legacyMeta, proto, legacyDigest, entryHash);
          } catch {
            // Best-effort retirement of each prior protocol generation.
          }
        }
      }
    };

    const runtime: ServerRuntime = createServerRuntime(runtimeEnv, {
      installSignalHandlers: false,
    });
    const ignoreSighup = () => {};
    if (process.platform !== "win32") process.on("SIGHUP", ignoreSighup);
    const clients = new Map<net.Socket, StdioServerHandle>();
    const sessions = new Set<ClientSession>();
    const pendingSockets = new Set<net.Socket>();
    let closed = false;
    let pendingRestart = false;
    let stopWhenDrained = false;
    let lastBusyAt = Date.now();
    let unsubEvents: (() => void) | undefined;

    const drainCounts = () => {
      const d = runtime.delegator();
      if (!d) return { inFlight: 0, queued: 0, draining: false, safeToUpdate: true };
      const st = d.drainState();
      return {
        inFlight: st.inFlight,
        queued: st.queued,
        draining: st.draining,
        safeToUpdate: st.safeToUpdate,
      };
    };

    const runtimeSummary = (): DaemonRuntimeSummary => ({
      mode: "daemon",
      pid: process.pid,
      bootId: PROCESS_BOOT_ID,
      clients: clients.size,
      idleSec: cfg.daemonIdleSec,
      startedAt,
      socketPath: paths.socketPath,
      ...(pendingRestart ? { pendingRestart: true } : {}),
    });

    const buildStatus = (): DaemonStatusPayload => {
      const dc = drainCounts();
      return {
        ...runtimeSummary(),
        version: VERSION,
        entryHash,
        ...dc,
      };
    };

    const meta: DaemonMeta = {
      proto: DAEMON_PROTO_VERSION,
      pid: process.pid,
      ...(pidStart ? { pidStart } : {}),
      bootId: PROCESS_BOOT_ID,
      version: VERSION,
      entryHash,
      configDigest,
      socketPath: paths.socketPath,
      token,
      startedAt,
    };

    const cleanupFiles = () => {
      const current = readDaemonMeta(paths.metaFile);
      if (!current || current.bootId === PROCESS_BOOT_ID) {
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
        // Remove empty logs on clean shutdown; keep non-empty logs for crash inspection.
        try {
          if (statSync(paths.logFile).size === 0) rmSync(paths.logFile, { force: true });
        } catch {
          // ignore
        }
      }
    };

    let attaching = 0;
    const server = net.createServer();
    const DRAIN_CLIENT_GRACE_MS = 500;
    let drainGraceTimer: NodeJS.Timeout | undefined;

    const close = async (closeOpts: { force?: boolean } = {}) => {
      if (closed) return;
      closed = true;
      clearInterval(idleTimer);
      if (drainGraceTimer) {
        clearTimeout(drainGraceTimer);
        drainGraceTimer = undefined;
      }
      if (process.platform !== "win32") process.off("SIGHUP", ignoreSighup);
      unsubEvents?.();
      unsubEvents = undefined;
      cleanupFiles();
      const serverClosed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      const pending = [...pendingSockets];
      pendingSockets.clear();
      for (const sock of pending) {
        try {
          sock.destroy();
        } catch {
          // ignore
        }
      }
      const handles = [...clients.entries()];
      clients.clear();
      await Promise.all(
        handles.map(async ([sock, handle]) => {
          try {
            await handle.close();
          } catch {
            // ignore
          }
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }),
      );
      await serverClosed;
      if (closeOpts.force !== false) {
        runtime.shutdown();
      }
      opts.onStopped?.();
    };

    const scheduleDrainClose = () => {
      if (closed || drainGraceTimer) return;
      if (clients.size === 0) {
        void close({ force: true });
        return;
      }
      // Give connected clients a brief window to receive final in-flight responses
      // (e.g., get_run / delegate replies) before closing remaining idle sockets.
      drainGraceTimer = setTimeout(() => {
        drainGraceTimer = undefined;
        void close({ force: true });
      }, DRAIN_CLIENT_GRACE_MS);
      drainGraceTimer.unref?.();
    };

    const maybeStopIfIdleOrDrained = () => {
      if (closed) return;
      const dc = drainCounts();
      const busy = clients.size > 0 || dc.inFlight > 0 || dc.queued > 0;
      if (busy) {
        lastBusyAt = Date.now();
        if (stopWhenDrained && dc.inFlight === 0 && dc.queued === 0) {
          scheduleDrainClose();
        }
        return;
      }
      if (stopWhenDrained || pendingRestart) {
        void close({ force: true });
        return;
      }
      // If our metadata file was removed or replaced (e.g., temp-dir test cleanup),
      // exit once idle so no orphan daemon lingers.
      const onDisk = readDaemonMeta(paths.metaFile);
      if (!onDisk || onDisk.bootId !== PROCESS_BOOT_ID) {
        void close({ force: true });
        return;
      }
      if (cfg.daemonIdleSec > 0 && Date.now() - lastBusyAt >= cfg.daemonIdleSec * 1000) {
        void close({ force: true });
      }
    };

    void runtime.ready.then(
      (delegator) => {
        if (closed) return;
        unsubEvents = delegator.runEvents.subscribe((evt) => {
          if (evt.kind === "run_settled" || evt.kind === "run_paused") {
            lastBusyAt = Date.now();
            maybeStopIfIdleOrDrained();
          } else if (evt.kind === "run_started") {
            lastBusyAt = Date.now();
          }
        });
      },
      () => {},
    );

    const checkMs =
      opts.idleCheckMs ??
      (cfg.daemonIdleSec > 0 ? Math.max(250, Math.min(5_000, cfg.daemonIdleSec * 500)) : 5_000);
    const idleTimer = setInterval(maybeStopIfIdleOrDrained, checkMs);
    idleTimer.unref?.();

    const replyAndEnd = async (socket: net.Socket, payload: DaemonServerReply) => {
      try {
        await writeNdjsonLine(socket, payload);
      } catch {
        // ignore broken pipe
      } finally {
        socket.end();
      }
    };

    server.on("connection", (socket) => {
      if (closed) {
        socket.destroy();
        return;
      }
      pendingSockets.add(socket);
      // Between two handshake steps no other listener is there to take a broken pipe.
      socket.on("error", () => {});
      socket.once("close", () => pendingSockets.delete(socket));
      socket.setNoDelay?.(true);
      void (async () => {
        let line: string;
        let leftover: Buffer;
        try {
          ({ line, leftover } = await readOneNdjsonLine(socket));
        } catch {
          socket.destroy();
          return;
        }

        let hello: DaemonClientHello;
        try {
          hello = JSON.parse(line) as DaemonClientHello;
        } catch {
          await replyAndEnd(socket, {
            ok: false,
            code: "bad_request",
            message: "Malformed daemon handshake JSON.",
          });
          return;
        }

        if (!hello || typeof hello !== "object" || hello.proto !== DAEMON_PROTO_VERSION) {
          await replyAndEnd(socket, {
            ok: false,
            code: "bad_proto",
            message: `Unsupported daemon protocol version (expected ${DAEMON_PROTO_VERSION}).`,
          });
          return;
        }

        if (!verifyDaemonToken(token, hello.token)) {
          await replyAndEnd(socket, {
            ok: false,
            code: "bad_token",
            message: "Invalid daemon authentication token.",
          });
          return;
        }

        if (hello.type === "ping") {
          await replyAndEnd(socket, { ok: true, kind: "pong", pid: process.pid, version: VERSION });
          return;
        }

        if (hello.type === "status") {
          await replyAndEnd(socket, { ok: true, kind: "status", status: buildStatus() });
          return;
        }

        if (hello.type === "stop") {
          const mode = hello.mode === "force" ? "force" : "drain";
          if (mode === "drain") {
            const d = await runtime.ready;
            d.setDraining(true, { lock: true });
            stopWhenDrained = true;
          }
          const dc = drainCounts();
          await replyAndEnd(socket, {
            ok: true,
            kind: "stopping",
            mode,
            inFlight: dc.inFlight,
            queued: dc.queued,
          });
          if (mode === "force") {
            setImmediate(() => void close({ force: true }));
          } else if (dc.inFlight === 0 && dc.queued === 0) {
            setImmediate(() => scheduleDrainClose());
          }
          return;
        }

        if (hello.type !== "attach") {
          await replyAndEnd(socket, {
            ok: false,
            code: "bad_request",
            message: "Unknown daemon handshake type.",
          });
          return;
        }

        if (hello.configDigest !== configDigest) {
          await replyAndEnd(socket, {
            ok: false,
            code: "config_mismatch",
            message: "Daemon configuration digest mismatch.",
          });
          return;
        }

        if (stopWhenDrained) {
          await replyAndEnd(socket, DRAINING_REPLY);
          return;
        }

        const versionMismatch = hello.version !== VERSION || hello.entryHash !== entryHash;
        const dc = drainCounts();
        if (versionMismatch) {
          if (clients.size === 0 && dc.inFlight === 0 && dc.queued === 0) {
            await replyAndEnd(socket, {
              ok: false,
              code: "version_mismatch_idle",
              message: `Idle daemon v${VERSION} (${entryHash}) handing off to client v${hello.version} (${hello.entryHash}).`,
            });
            setImmediate(() => void close({ force: true }));
            return;
          }
          pendingRestart = true;
        }

        if (clients.size + attaching >= MAX_DAEMON_CLIENTS) {
          await replyAndEnd(socket, {
            ok: false,
            code: "busy_limit",
            message: `Daemon client limit reached (${MAX_DAEMON_CLIENTS}).`,
          });
          return;
        }

        // Hold the place while the environment is on its way, or a burst passes the limit.
        attaching++;
        let holdsPlace = true;
        const releasePlace = () => {
          if (holdsPlace) attaching--;
          holdsPlace = false;
        };
        socket.once("close", releasePlace);

        let runEnv: Record<string, string> | undefined;
        try {
          if (leftover.length > 0) socket.unshift(leftover);
          await writeNdjsonLine(socket, { ok: true, kind: "send_env" });
          const second = await readOneNdjsonLine(socket, { maxBytes: MAX_CLIENT_ENV_BYTES });
          leftover = second.leftover;
          runEnv = clientRunEnv((JSON.parse(second.line) as Partial<DaemonClientEnv> | null)?.env);
        } catch {
          socket.destroy();
          return;
        }
        // A refused peer can keep its end open, so its place does not wait for the close.
        if (!runEnv) {
          releasePlace();
          await replyAndEnd(socket, {
            ok: false,
            code: "bad_request",
            message: "Malformed client environment.",
          });
          return;
        }
        // A stop can arrive while the environment is on its way.
        if (stopWhenDrained) {
          releasePlace();
          await replyAndEnd(socket, DRAINING_REPLY);
          return;
        }

        try {
          await writeNdjsonLine(socket, {
            ok: true,
            kind: "attached",
            pid: process.pid,
            bootId: PROCESS_BOOT_ID,
            version: VERSION,
            entryHash,
            draining: dc.draining,
            ...(versionMismatch ? { mismatchedVersion: true } : {}),
          });
        } catch {
          socket.destroy();
          return;
        }
        // Retire any pre-upgrade proto-1/2 daemon that matches this attaching
        // client's original PATH (deduplicated per proto+digest for this boot).
        void retirePreviousForEnv(runEnv).catch(() => {});

        // Mark disconnected synchronously BEFORE StdioServerTransport's close handler
        // triggers Protocol._onclose, so in-flight runs survive disconnect while
        // explicit notifications/cancelled still aborts them!
        let disconnected = false;
        const markDisconnected = () => {
          disconnected = true;
        };
        socket.once("end", markDisconnected);
        socket.once("close", markDisconnected);
        socket.once("error", markDisconnected);

        if (leftover.length > 0) socket.unshift(leftover);

        const clientCwd =
          typeof hello.clientCwd === "string" && hello.clientCwd ? hello.clientCwd : undefined;
        const clientDepth =
          typeof hello.clientDepth === "number" &&
          Number.isInteger(hello.clientDepth) &&
          hello.clientDepth >= 0
            ? hello.clientDepth
            : 0;

        const client: ClientSession = {
          env: runEnv,
          othersAccept: () =>
            [...sessions].some((s) => s !== client && s.drainingSince === undefined),
        };
        const transport = new StdioServerTransport(socket, socket);
        let handle: StdioServerHandle | undefined;
        const onDetach = () => {
          if (!clients.has(socket)) return;
          clients.delete(socket);
          sessions.delete(client);
          lastBusyAt = Date.now();
          void handle?.close().catch(() => {});
          maybeStopIfIdleOrDrained();
        };
        handle = serveStdio(
          ({ era }) =>
            runtime.createMcpServer(era, {
              clientCwd,
              clientDepth,
              client,
              keepAliveOnDisconnect: true,
              isDisconnected: () => disconnected || socket.destroyed || socket.readableEnded,
              daemonInfo: runtimeSummary,
            }),
          {
            transport,
            onerror: (err) => {
              if (
                disconnected ||
                socket.destroyed ||
                socket.writableEnded ||
                isBenignDisconnectError(err)
              ) {
                disconnected = true;
                onDetach();
                if (!socket.destroyed) socket.destroy();
                return;
              }
              const detail = err instanceof Error ? err.message : String(err);
              console.error(`${SERVER_NAME} daemon transport error: ${detail}`);
            },
          },
        );
        pendingSockets.delete(socket);
        clients.set(socket, handle);
        sessions.add(client);
        releasePlace();
        lastBusyAt = Date.now();
        socket.resume();

        socket.once("close", onDetach);
        socket.once("end", onDetach);
        socket.once("error", onDetach);
      })();
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        server.off("listening", onListen);
        reject(err);
      };
      const onListen = () => {
        server.off("error", onErr);
        resolve();
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      server.listen(paths.socketPath);
    });

    if (process.platform !== "win32") {
      try {
        chmodSync(paths.socketPath, 0o600);
      } catch {
        // best effort
      }
    }
    writeDaemonMeta(paths.metaFile, meta);
    void retirePreviousForEnv(opts.rawEnv ?? env).catch(() => {});

    return {
      meta,
      socketPath: paths.socketPath,
      metaFile: paths.metaFile,
      status: buildStatus,
      close,
    };
  } finally {
    releaseStartupLock?.();
  }
}
