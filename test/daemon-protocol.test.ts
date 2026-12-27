import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { normalizeDaemonEnv } from "../src/daemon-client.js";
import { loadConfig } from "../src/config.js";
import {
  acquireStartupLock,
  clientRunEnv,
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  entryFileHash,
  readDaemonMeta,
  readOneNdjsonLine,
  verifyDaemonToken,
  writeDaemonMeta,
  writeNdjsonLine,
  type DaemonMeta,
} from "../src/daemon-protocol.js";
import { currentProcessStartToken } from "../src/process-identity.js";

describe("daemon-protocol", () => {
  const dirs: string[] = [];
  const makeTmp = () => {
    const d = mkdtempSync(path.join(tmpdir(), "agy-dp-"));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("builds a client's run environment from the client alone, except the temp directory", () => {
    const daemonEnv = { TMPDIR: "/daemon/tmp", SECRET_OF_ANOTHER: "a", SHARED: "daemon" };
    expect(
      clientRunEnv({ SHARED: "client", TMPDIR: "/client/tmp", temp: "/t" }, daemonEnv),
    ).toEqual({ SHARED: "client", TMPDIR: "/daemon/tmp" });
    expect(clientRunEnv({ A: "1", TMP: "/client/tmp" }, {})).toEqual({ A: "1" });
    expect(clientRunEnv({}, {})).toEqual({});
  });

  it("refuses a client environment that is not a map of strings", () => {
    for (const raw of [undefined, null, "PATH=/bin", ["PATH"], { PATH: 1 }, { PATH: null }]) {
      expect(clientRunEnv(raw, {})).toBeUndefined();
    }
  });

  it("reads two handshake lines in a row, also when they arrive in one chunk", async () => {
    const server = net.createServer((sock) => {
      sock.write('{"n":1}\n{"n":2}\nrest');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as net.AddressInfo;
    const sock = net.createConnection(port, "127.0.0.1");
    try {
      const first = await readOneNdjsonLine(sock, { timeoutMs: 2_000 });
      sock.unshift(first.leftover);
      const second = await readOneNdjsonLine(sock, { timeoutMs: 2_000 });
      expect([first.line, second.line]).toEqual(['{"n":1}', '{"n":2}']);
      expect(second.leftover.toString()).toBe("rest");
    } finally {
      sock.destroy();
      server.close();
    }
  });

  it("partitions daemonConfigDigest by security/storage settings but excludes per-client depth and daemon mode", () => {
    const baseEnv = {
      HOME: "/tmp/home-a",
      PATH: "/usr/bin",
      XDG_CACHE_HOME: "/tmp/cache-a",
      XDG_CONFIG_HOME: "/tmp/cfg-a",
    };
    const baseCfg = loadConfig(baseEnv);
    const d0 = daemonConfigDigest(baseCfg, baseEnv);

    // Per-client depth and AGY_DAEMON mode must NOT split the daemon partition.
    const dDepth = daemonConfigDigest(loadConfig({ ...baseEnv, AGY_DELEGATION_DEPTH: "2" }), {
      ...baseEnv,
      AGY_DELEGATION_DEPTH: "2",
    });
    const dMode = daemonConfigDigest(loadConfig({ ...baseEnv, AGY_DAEMON: "on" }), {
      ...baseEnv,
      AGY_DAEMON: "on",
    });
    expect(dDepth).toBe(d0);
    expect(dMode).toBe(d0);

    // Security/storage settings MUST partition into separate daemons.
    const dRoots = daemonConfigDigest(loadConfig({ ...baseEnv, AGY_ALLOWED_ROOTS: "/tmp/repo" }), {
      ...baseEnv,
      AGY_ALLOWED_ROOTS: "/tmp/repo",
    });
    const dAgy = daemonConfigDigest(loadConfig({ ...baseEnv, AGY_PATH: "/opt/agy" }), {
      ...baseEnv,
      AGY_PATH: "/opt/agy",
    });
    const dCache = daemonConfigDigest(loadConfig({ ...baseEnv, XDG_CACHE_HOME: "/tmp/cache-b" }), {
      ...baseEnv,
      XDG_CACHE_HOME: "/tmp/cache-b",
    });
    expect(dRoots).not.toBe(d0);
    expect(dAgy).not.toBe(d0);
    expect(dCache).not.toBe(d0);
  });

  it("anchors daemon paths once and preserves executable names for PATH lookup", () => {
    const base = makeTmp();
    const absolute = path.join(base, "absolute");
    const env = {
      AGY_ALLOWED_ROOTS: `.,../shared${path.delimiter}${absolute}`,
      AGY_PATH: "./bin/agy",
      TMPDIR: "tmp",
      XDG_CACHE_HOME: ".cache",
      AGY_RUN_STORE_DIR: ".runs",
    };
    const normalized = normalizeDaemonEnv(env, base);
    expect(loadConfig(normalized).allowedRoots).toEqual([
      base,
      path.resolve(base, "../shared"),
      absolute,
    ]);
    expect(normalized.AGY_PATH).toBe(path.join(base, "bin", "agy"));
    expect(normalized.TMPDIR).toBe(path.join(base, "tmp"));
    expect(normalized.XDG_CACHE_HOME).toBe(path.join(base, ".cache"));
    expect(normalized.AGY_RUN_STORE_DIR).toBe(path.join(base, ".runs"));
    expect(normalizeDaemonEnv(normalized, absolute)).toEqual(normalized);
    expect(normalizeDaemonEnv({ AGY_PATH: "agy" }, base).AGY_PATH).toBe("agy");
    expect(env.AGY_ALLOWED_ROOTS).toBe(`.,../shared${path.delimiter}${absolute}`);
  });

  it("never splits a relative allowed root into extra entries when the launch path contains a comma", () => {
    expect(() =>
      normalizeDaemonEnv({ AGY_ALLOWED_ROOTS: "." }, path.join(makeTmp(), "a,b")),
    ).toThrow(/AGY_ALLOWED_ROOTS/);
  });

  it("keeps POSIX sun_path under 96 bytes and builds Windows named pipes cleanly", () => {
    const digest = "abcdef0123456789".repeat(4);
    const posixLong = daemonPaths(
      digest,
      {
        XDG_CACHE_HOME: "/tmp/c",
        TMPDIR:
          "/var/folders/very/deep/nested/path/that/would/definitely/overflow/mac/sun_path/limit",
      },
      "darwin",
    );
    expect(Buffer.byteLength(posixLong.socketPath, "utf8")).toBeLessThanOrEqual(96);
    expect(posixLong.socketPath.startsWith("/tmp/agy-")).toBe(true);

    const win = daemonPaths(digest, { XDG_CACHE_HOME: "C:\\cache", USERNAME: "alice" }, "win32");
    expect(win.socketPath).toMatch(/^\\\\\.\\pipe\\antigravity-mcp-[0-9a-f]{8}-[0-9a-f]{16}$/);
    expect(win.socketDir).toBeUndefined();
  });

  it("rejects symlinks in ensureSafeOwnerDir", () => {
    const dir = makeTmp();
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    mkdirSync(real);
    symlinkSync(real, link);
    expect(() => ensureSafeOwnerDir(link)).toThrow(/unsafe daemon directory/i);
  });

  it("verifies tokens in constant time and round-trips 0600 atomic DaemonMeta", () => {
    const token = "a".repeat(64);
    expect(verifyDaemonToken(token, token)).toBe(true);
    expect(verifyDaemonToken(token, "b".repeat(64))).toBe(false);
    expect(verifyDaemonToken(token, "short")).toBe(false);
    expect(verifyDaemonToken(token, 123)).toBe(false);

    const dir = makeTmp();
    const metaFile = path.join(dir, "daemon", "abc.json");
    const meta: DaemonMeta = {
      proto: DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "boot-1",
      version: "2.12.0",
      entryHash: entryFileHash(path.join(dir, "missing.js"), "2.12.0"),
      configDigest: "0".repeat(64),
      socketPath: path.join(dir, "s.sock"),
      token,
      startedAt: Date.now(),
    };
    writeDaemonMeta(metaFile, meta);
    expect(readDaemonMeta(metaFile)).toEqual(meta);
    if (process.platform !== "win32") {
      expect(statSync(metaFile).mode & 0o777).toBe(0o600);
    }

    writeFileSync(metaFile, '{"proto":999}');
    expect(readDaemonMeta(metaFile)).toBeNull();
  });

  it("reads one bounded NDJSON line while preserving leftover bytes on the socket", async () => {
    // Deterministic shared-chunk check via PassThrough.
    const stream = new PassThrough();
    const pending = readOneNdjsonLine(stream as unknown as net.Socket, {
      maxBytes: 1024,
      timeoutMs: 2000,
    });
    stream.write('{"hello":1}\n{"jsonrpc":"2.0"}\n');
    const shared = await pending;
    expect(shared.line).toBe('{"hello":1}');
    expect(shared.leftover.toString("utf8")).toBe('{"jsonrpc":"2.0"}\n');
    stream.destroy();

    // Live Unix socket check: reconstruct second frame across leftover + subsequent reads.
    const dir = makeTmp();
    const sockPath = path.join(dir, "ndjson.sock");
    let serverReceived: { first: string; second: string } | undefined;
    const srv = net.createServer((sock) => {
      void readOneNdjsonLine(sock, { maxBytes: 1024, timeoutMs: 2000 }).then(async (res) => {
        if (res.leftover.length > 0) sock.unshift(res.leftover);
        sock.resume();
        const next = await readOneNdjsonLine(sock, { maxBytes: 1024, timeoutMs: 2000 });
        serverReceived = { first: res.line, second: next.line };
        await writeNdjsonLine(sock, { ok: true });
        sock.end();
      });
    });
    await new Promise<void>((r) => srv.listen(sockPath, r));
    let client: net.Socket | undefined;
    try {
      client = net.createConnection(sockPath);
      await new Promise<void>((r) => client!.once("connect", r));
      client.write('{"hello":1}\n{"jsonrpc":"2.0"}\n');
      const reply = await readOneNdjsonLine(client, { timeoutMs: 2000 });
      expect(JSON.parse(reply.line)).toEqual({ ok: true });
      expect(serverReceived).toEqual({
        first: '{"hello":1}',
        second: '{"jsonrpc":"2.0"}',
      });
    } finally {
      client?.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("never steals a live sweep lock by age, while reclaiming dead or recycled sweep locks", async () => {
    const dir = makeTmp();
    const lockDir = path.join(dir, "0123456789abcdef.lock");
    const ownerFile = path.join(lockDir, "owner.json");
    const oldMs = Date.now() - 60_000;
    const selfStart = currentProcessStartToken();

    // Live sweep lock older than staleMs must NOT be reclaimed.
    mkdirSync(lockDir, { mode: 0o700 });
    writeFileSync(
      ownerFile,
      JSON.stringify({
        pid: process.pid,
        ...(selfStart ? { pidStart: selfStart } : {}),
        kind: "sweep",
        token: "sweep-live",
        at: oldMs,
      }),
      { mode: 0o600 },
    );
    utimesSync(lockDir, new Date(oldMs), new Date(oldMs));
    await expect(acquireStartupLock(lockDir, { waitMs: 120, staleMs: 50 })).rejects.toThrow(
      /Timed out waiting for daemon startup lock/i,
    );
    expect(existsSync(lockDir)).toBe(true);
    expect((JSON.parse(readFileSync(ownerFile, "utf8")) as { token?: string }).token).toBe(
      "sweep-live",
    );

    // Dead sweep lock with a fresh timestamp IS reclaimed immediately.
    writeFileSync(
      ownerFile,
      JSON.stringify({ pid: 999_999_995, kind: "sweep", token: "sweep-dead", at: Date.now() }),
      { mode: 0o600 },
    );
    const releaseAfterDead = await acquireStartupLock(lockDir, { waitMs: 500, staleMs: 60_000 });
    const reclaimed = JSON.parse(readFileSync(ownerFile, "utf8")) as {
      pid?: number;
      kind?: string;
    };
    expect(reclaimed.pid).toBe(process.pid);
    expect(reclaimed.kind).toBe("startup");
    releaseAfterDead();
    expect(existsSync(lockDir)).toBe(false);

    // Recycled PID sweep lock (live PID, mismatched pidStart) IS reclaimed immediately.
    if (selfStart) {
      mkdirSync(lockDir, { mode: 0o700 });
      writeFileSync(
        ownerFile,
        JSON.stringify({
          pid: process.pid,
          pidStart: "recycled:0",
          kind: "sweep",
          token: "sweep-recycled",
          at: Date.now(),
        }),
        { mode: 0o600 },
      );
      const releaseAfterRecycled = await acquireStartupLock(lockDir, {
        waitMs: 500,
        staleMs: 60_000,
      });
      expect((JSON.parse(readFileSync(ownerFile, "utf8")) as { kind?: string }).kind).toBe(
        "startup",
      );
      releaseAfterRecycled();
      expect(existsSync(lockDir)).toBe(false);
    }

    // Reclaimed startup lock: stale owner's late release must not remove the replacement lock.
    const releaseFirst = await acquireStartupLock(lockDir, { waitMs: 500, staleMs: 50 });
    const firstOwner = JSON.parse(readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
    writeFileSync(ownerFile, JSON.stringify({ ...firstOwner, at: oldMs }), { mode: 0o600 });
    const releaseSecond = await acquireStartupLock(lockDir, { waitMs: 500, staleMs: 50 });
    releaseFirst();
    expect(existsSync(lockDir)).toBe(true);
    releaseSecond();
    expect(existsSync(lockDir)).toBe(false);
  });
});
