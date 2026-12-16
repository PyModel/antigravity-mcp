import { randomBytes } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import net from "node:net";
import {
  serveStdio,
  StdioServerTransport,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import { loadConfig, type Config } from "./config.js";
import {
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  entryFileHash,
  MAX_DAEMON_CLIENTS,
  readDaemonMeta,
  readOneNdjsonLine,
  verifyDaemonToken,
  writeDaemonMeta,
  writeNdjsonLine,
  type DaemonClientHello,
  type DaemonMeta,
  type DaemonRuntimeSummary,
  type DaemonServerReply,
  type DaemonStatusPayload,
} from "./daemon-protocol.js";
import { SERVER_NAME } from "./identity.js";
import { currentProcessStartToken } from "./process-identity.js";
import { PROCESS_BOOT_ID } from "./run-store.js";
import { createServerRuntime, VERSION, type ServerRuntime } from "./server.js";

export interface DaemonServerOptions {
  env?: Record<string, string | undefined>;
  entryPath: string;
  cfg?: Config;
  /** Override for unit tests. */
  idleCheckMs?: number;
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
export async function startDaemonServer(opts: DaemonServerOptions): Promise<RunningDaemon> {
  const env = opts.env ?? process.env;
  const cfg = opts.cfg ?? loadConfig(env);
  const configDigest = daemonConfigDigest(cfg, env);
  const entryHash = entryFileHash(opts.entryPath, VERSION);
  const paths = daemonPaths(configDigest, env);
  const token = randomBytes(32).toString("hex");
  const startedAt = Date.now();
  const pidStart = currentProcessStartToken();

  if (paths.socketDir) {
    ensureSafeOwnerDir(paths.socketDir);
    try {
      rmSync(paths.socketPath, { force: true });
    } catch {
      // ignore missing stale socket
    }
  }
  ensureSafeOwnerDir(paths.metaDir);

  const runtime: ServerRuntime = createServerRuntime(env, { installSignalHandlers: false });
  const ignoreSighup = () => {};
  if (process.platform !== "win32") process.on("SIGHUP", ignoreSighup);
  const clients = new Map<net.Socket, StdioServerHandle>();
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
    }
  };

  const server = net.createServer();

  const close = async (closeOpts: { force?: boolean } = {}) => {
    if (closed) return;
    closed = true;
    clearInterval(idleTimer);
    if (process.platform !== "win32") process.off("SIGHUP", ignoreSighup);
    unsubEvents?.();
    unsubEvents = undefined;
    cleanupFiles();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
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
    if (closeOpts.force !== false) {
      runtime.shutdown();
    }
    opts.onStopped?.();
  };

  const maybeStopIfIdleOrDrained = () => {
    if (closed) return;
    const dc = drainCounts();
    const busy = clients.size > 0 || dc.inFlight > 0 || dc.queued > 0;
    if (busy) {
      lastBusyAt = Date.now();
      if (stopWhenDrained && dc.inFlight === 0 && dc.queued === 0) {
        void close({ force: true });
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
        const dc = drainCounts();
        const mode = hello.mode === "force" ? "force" : "drain";
        if (mode === "drain") {
          const d = await runtime.ready;
          d.setDraining(true);
          stopWhenDrained = true;
        }
        await replyAndEnd(socket, {
          ok: true,
          kind: "stopping",
          mode,
          inFlight: dc.inFlight,
          queued: dc.queued,
        });
        if (mode === "force" || (dc.inFlight === 0 && dc.queued === 0)) {
          setImmediate(() => void close({ force: true }));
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
        await replyAndEnd(socket, {
          ok: false,
          code: "draining_closing",
          message: "Daemon is draining to shut down.",
        });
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

      if (clients.size >= MAX_DAEMON_CLIENTS) {
        await replyAndEnd(socket, {
          ok: false,
          code: "busy_limit",
          message: `Daemon client limit reached (${MAX_DAEMON_CLIENTS}).`,
        });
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

      const transport = new StdioServerTransport(socket, socket);
      const handle = serveStdio(
        ({ era }) =>
          runtime.createMcpServer(era, {
            clientCwd,
            clientDepth,
            keepAliveOnDisconnect: true,
            isDisconnected: () => disconnected || socket.destroyed || socket.readableEnded,
            daemonInfo: runtimeSummary,
          }),
        {
          transport,
          onerror: (err) => {
            console.error(`${SERVER_NAME} daemon transport error:`, err);
          },
        },
      );
      clients.set(socket, handle);
      lastBusyAt = Date.now();
      socket.resume();

      const onDetach = () => {
        if (!clients.has(socket)) return;
        clients.delete(socket);
        lastBusyAt = Date.now();
        void handle.close().catch(() => {});
        maybeStopIfIdleOrDrained();
      };
      socket.once("close", onDetach);
      socket.once("end", onDetach);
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

  return {
    meta,
    socketPath: paths.socketPath,
    metaFile: paths.metaFile,
    status: buildStatus,
    close,
  };
}
