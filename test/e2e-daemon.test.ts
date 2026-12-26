import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { loadConfig } from "../src/config.js";
import {
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  MAX_DAEMON_CLIENTS,
  readDaemonMeta,
  readOneNdjsonLine,
  writeDaemonMeta,
  writeNdjsonLine,
} from "../src/daemon-protocol.js";
import { connectOrStartDaemon, queryDaemonStatus, stopDaemon } from "../src/daemon-client.js";
import { currentProcessStartToken } from "../src/process-identity.js";
import { faultsFile } from "../src/fault-log.js";

const ROOT = path.join(import.meta.dirname, "..");
const SERVER = path.join(ROOT, "dist", "index.js");
const FAKE_AGY = path.join(ROOT, "test", "fixtures", "fake-agy.mjs");

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(cond: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return await cond();
}

function textOf(result: { content?: unknown }): string {
  const items = Array.isArray(result.content) ? result.content : [];
  return items
    .map((c) =>
      typeof c === "object" && c && "text" in c ? String((c as { text: unknown }).text) : "",
    )
    .join("\n");
}

/** Takes the first handshake step only. The socket does not close when the daemon ends its side. */
function rawAttach(s: { env: Record<string, string>; work: string }) {
  const configDigest = daemonConfigDigest(loadConfig(s.env), s.env);
  const meta = readDaemonMeta(daemonPaths(configDigest, s.env).metaFile)!;
  return async () => {
    const socket = net.createConnection({ path: meta.socketPath, allowHalfOpen: true });
    socket.on("error", () => {});
    await writeNdjsonLine(socket, {
      type: "attach",
      proto: DAEMON_PROTO_VERSION,
      token: meta.token,
      version: meta.version,
      entryHash: meta.entryHash,
      configDigest,
      clientCwd: s.work,
      clientDepth: 0,
    });
    const { line } = await readOneNdjsonLine(socket);
    const reply = JSON.parse(line) as { kind?: string; code?: string };
    return { socket, answer: reply.kind ?? reply.code };
  };
}

function makeSandbox(extraEnv: Record<string, string> = {}) {
  // Keep TMPDIR short (/tmp/agy-d-XXXXXX) so POSIX sun_path stays < 96 bytes
  // and each test's daemon socket lives strictly inside its own temp dir.
  const dir = realpathSync(mkdtempSync(path.join("/tmp", "agy-d-")));
  const pids = path.join(dir, "pids");
  const work = path.join(dir, "work");
  const tmp = path.join(dir, "tmp");
  mkdirSync(pids, { recursive: true });
  mkdirSync(work, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const inherited: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("AGY_")) inherited[k] = v;
  }
  const env: Record<string, string> = {
    ...inherited,
    AGY_DELEGATION_DEPTH: "0",
    AGY_PATH: FAKE_AGY,
    AGY_ASK_MODEL: "false",
    AGY_WARM_SESSIONS: "false",
    AGY_UPDATE_CHECK: "off",
    AGY_READ_ONLY_ENFORCEMENT: "off",
    AGY_DAEMON: "auto",
    AGY_DAEMON_IDLE_SEC: "60",
    TMPDIR: tmp,
    XDG_CONFIG_HOME: path.join(dir, "config"),
    XDG_CACHE_HOME: path.join(dir, "cache"),
    FAKE_AGY_PIDS: pids,
    ...extraEnv,
  };
  const agyPids = () =>
    existsSync(pids)
      ? readdirSync(pids)
          .map(Number)
          .filter((p) => Number.isFinite(p))
      : [];
  /** Lets every run with `@@HOLD` in its prompt finish. */
  const release = () => writeFileSync(path.join(pids, "release"), "");
  const cleanup = async () => {
    await stopDaemon("force", env, work).catch(() => {});
    await stopDaemon("force", env).catch(() => {});
    for (const pid of agyPids()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, work, tmp, env, agyPids, release, cleanup };
}

async function openClient(env: Record<string, string>, cwd?: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env,
    ...(cwd ? { cwd } : {}),
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-daemon", version: "0" });
  await client.connect(transport);
  return {
    client,
    transport,
    close: async () => {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
    },
  };
}

describe("AG-21 persistent local daemon (end-to-end)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("keeps background and in-flight sync runs alive across client disconnect and serves results to a reconnecting client", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    const c1 = await openClient(s.env, s.work);
    const st1 = (await c1.client.callTool({
      name: "agy_status",
      arguments: { detail: "live" },
    })) as { structuredContent?: { daemon?: { mode: string; pid: number } } };
    const daemonPid = st1.structuredContent?.daemon?.pid;
    expect(st1.structuredContent?.daemon?.mode).toBe("daemon");
    expect(typeof daemonPid).toBe("number");

    // 1. Background run
    const bgRes = await c1.client.callTool({
      name: "delegate",
      arguments: { prompt: "@@HOLD bg-survive", cwd: s.work, background: true },
    });
    const bgText = textOf(bgRes);
    const bgRunId = /\brun:\s*(\S+)/.exec(bgText)?.[1];
    expect(bgRunId).toBeTruthy();

    // 2. Synchronous in-flight run (not awaited before disconnect)
    const syncPromise = c1.client
      .callTool({
        name: "delegate",
        arguments: { prompt: "@@HOLD sync-survive", cwd: s.work },
      })
      .catch(() => null);

    // Wait until both fake-agy children have actually spawned, then abruptly drop Client 1.
    expect(await until(() => s.agyPids().length >= 2, 10_000)).toBe(true);
    await c1.close();
    await syncPromise;

    // Daemon must still be alive; Client 2 attaches to the SAME daemon PID.
    expect(alive(daemonPid!)).toBe(true);
    const c2 = await openClient(s.env, s.work);
    try {
      const st2 = (await c2.client.callTool({
        name: "agy_status",
        arguments: { detail: "live" },
      })) as { structuredContent?: { daemon?: { pid: number } } };
      expect(st2.structuredContent?.daemon?.pid).toBe(daemonPid);
      s.release();

      // Fetch the background run to completion.
      const bgDone = await c2.client.callTool({
        name: "get_run",
        arguments: { run_id: bgRunId!, wait_sec: 10 },
      });
      expect(textOf(bgDone)).toContain("held:");
      expect(textOf(bgDone)).toContain("bg-survive");

      // Find and fetch the surviving sync run via list_runs + get_run.
      const listed = await c2.client.callTool({
        name: "list_runs",
        arguments: { limit: 10 },
      });
      const listText = textOf(listed);
      const allIds = [...listText.matchAll(/\b(run_[a-z0-9_]+)\b/g)].map((m) => m[1]!);
      const syncRunId = allIds.find((id) => id !== bgRunId);
      expect(syncRunId).toBeTruthy();

      const syncDone = await c2.client.callTool({
        name: "get_run",
        arguments: { run_id: syncRunId!, wait_sec: 10 },
      });
      expect(textOf(syncDone)).toContain("held:");
      expect(textOf(syncDone)).toContain("sync-survive");
    } finally {
      await c2.close();
    }
  }, 30_000);

  it("still cancels and reaps agy on explicit notifications/cancelled from a connected client", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    const c = await openClient(s.env, s.work);
    try {
      const ac = new AbortController();
      const pending = c.client
        .callTool(
          { name: "delegate", arguments: { prompt: "@@SLEEP cancel-me", cwd: s.work } },
          { signal: ac.signal },
        )
        .catch(() => "aborted");

      expect(await until(() => s.agyPids().length === 1, 10_000)).toBe(true);
      const [agyPid] = s.agyPids();
      ac.abort();
      await pending;

      // Explicit cancellation must kill the agy child, unlike silent socket disconnect.
      expect(await until(() => !alive(agyPid!), 10_000)).toBe(true);
    } finally {
      await c.close();
    }
  }, 25_000);

  it("isolates per-connection clientCwd and clientDepth on one shared daemon", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const workA = path.join(s.dir, "work-a");
    const workB = path.join(s.dir, "work-b");
    mkdirSync(workA, { recursive: true });
    mkdirSync(workB, { recursive: true });

    const cA = await openClient(s.env, workA);
    const cB = await openClient(s.env, workB);
    const cDeep = await openClient({ ...s.env, AGY_DELEGATION_DEPTH: "1" }, workA);
    try {
      const [stA, stB, stDeep] = (await Promise.all([
        cA.client.callTool({ name: "agy_status", arguments: { detail: "live" } }),
        cB.client.callTool({ name: "agy_status", arguments: { detail: "live" } }),
        cDeep.client.callTool({ name: "agy_status", arguments: { detail: "live" } }),
      ])) as Array<{ structuredContent?: { daemon?: { pid: number } } }>;
      const pid = stA.structuredContent?.daemon?.pid;
      expect(pid).toBeGreaterThan(0);
      expect(stB.structuredContent?.daemon?.pid).toBe(pid);
      expect(stDeep.structuredContent?.daemon?.pid).toBe(pid);

      const resA = await cA.client.callTool({ name: "delegate", arguments: { prompt: "@@CWD" } });
      const resB = await cB.client.callTool({ name: "delegate", arguments: { prompt: "@@CWD" } });
      expect(textOf(resA)).toContain(`cwd:${workA}`);
      expect(textOf(resB)).toContain(`cwd:${workB}`);

      for (const [client, work] of [
        [cA.client, workA],
        [cB.client, workB],
      ] as const) {
        const result = await client.callTool({
          name: "delegate",
          arguments: { prompt: "@@CWD", cwd: "." },
        });
        expect(textOf(result)).toContain(`cwd:${work}`);
        const listed = await client.callTool({ name: "list_runs", arguments: { cwd: "." } });
        expect(listed.structuredContent).toMatchObject({ runs: [{ cwd: work }, { cwd: work }] });
      }

      // Depth-1 client must be refused against maxDelegationDepth=1, while depth-0 still succeeds.
      const resDeep = (await cDeep.client.callTool({
        name: "delegate",
        arguments: { prompt: "depth check", cwd: workA },
      })) as { isError?: boolean; content?: unknown };
      expect(resDeep.isError).toBe(true);
      expect(textOf(resDeep)).toMatch(/depth/i);
    } finally {
      await Promise.all([cA.close(), cB.close(), cDeep.close()]);
    }
  }, 25_000);

  it("keeps bulk cancel, broadcast steer and drain inside the session that asked", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const a = await openClient(s.env, s.work);
    const b = await openClient(s.env, s.work);
    const call = (c: typeof a, name: string, args: Record<string, unknown>) =>
      c.client.callTool({ name, arguments: args });
    const stateOf = async (runId: string) =>
      /state: (\w+)/.exec(textOf(await call(a, "get_run", { run_id: runId })))?.[1];
    try {
      const started = await call(a, "delegate", { prompt: "@@SLEEP a-works", background: true });
      const runId = /\brun:\s*(\S+)/.exec(textOf(started))![1]!;
      expect(await until(async () => (await stateOf(runId)) === "running", 10_000)).toBe(true);

      const steered = await call(b, "steer_run", { all_active: true, message: "from b" });
      expect(steered.structuredContent).toMatchObject({ total: 0, accepted: 0 });
      const cancelled = await call(b, "cancel_run", { all: true });
      expect(textOf(cancelled)).toContain("left alone: 1 active run(s)");
      expect(await stateOf(runId)).toBe("running");

      await call(b, "cancel_run", { drain: true });
      const more = await call(a, "delegate", { prompt: "a goes on", background: true });
      expect(more.isError).toBeFalsy();
      const refused = await call(b, "delegate", { prompt: "b is drained" });
      expect(textOf(refused)).toContain("Bridge is draining");

      await call(a, "cancel_run", { all: true });
      expect(await until(async () => (await stateOf(runId)) === "cancelled", 10_000)).toBe(true);

      // Idle now, but `a` can still start runs until it drains too.
      const drainOf = async (c: typeof a) => {
        const st = await call(c, "agy_status", { detail: "live" });
        return (st.structuredContent as { drain?: { inFlight: number; safeToUpdate: boolean } })
          .drain;
      };
      expect(await until(async () => (await drainOf(b))?.inFlight === 0, 10_000)).toBe(true);
      expect(await drainOf(b)).toMatchObject({ safeToUpdate: false });
      await call(a, "cancel_run", { drain: true });
      expect(await drainOf(b)).toMatchObject({ safeToUpdate: true });
      await call(a, "cancel_run", { drain: false });
      expect(await drainOf(b)).toMatchObject({ safeToUpdate: false });
      // A session that left does not count.
      await a.close();
      expect(await until(async () => (await drainOf(b))?.safeToUpdate === true, 10_000)).toBe(true);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }, 40_000);

  it("gives agy the environment of the session that asked, and writes it nowhere", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    // Larger than the first handshake line may be, as a real environment can be.
    const bulk = "x".repeat(100_000);
    const hidden = "value-that-no-file-may-hold";
    const otherTmp = path.join(s.dir, "tmp2");
    mkdirSync(otherTmp);
    const open = (extra: Record<string, string>) =>
      openClient({ ...s.env, BULK: bulk, HIDDEN: hidden, ...extra }, s.work);
    const seen = async (c: Awaited<ReturnType<typeof open>>) => {
      const res = await c.client.callTool({
        name: "delegate",
        arguments: { prompt: "@@ENV:PROJECT_VALUE,ONLY_FIRST,TMPDIR,AGY_DELEGATION_DEPTH" },
      });
      const found = /env:(\{.*\})/.exec(textOf(res))?.[1];
      return JSON.parse(found ?? "null") as Record<string, string | null> | null;
    };
    const daemonPid = async (c: Awaited<ReturnType<typeof open>>) =>
      (
        (await c.client.callTool({ name: "agy_status", arguments: { detail: "live" } })) as {
          structuredContent?: { daemon?: { pid: number } };
        }
      ).structuredContent?.daemon?.pid;

    const first = await open({ PROJECT_VALUE: "first", ONLY_FIRST: "yes" });
    const second = await open({ PROJECT_VALUE: "second", TMPDIR: otherTmp });
    const own = { TMPDIR: s.tmp, AGY_DELEGATION_DEPTH: "1" };
    try {
      expect(await daemonPid(second)).toBe(await daemonPid(first));
      expect(await seen(first)).toEqual({ PROJECT_VALUE: "first", ONLY_FIRST: "yes", ...own });
      expect(await seen(second)).toEqual({ PROJECT_VALUE: "second", ONLY_FIRST: null, ...own });
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    // The everyday shape: a changed value and a restarted host, on the same daemon.
    const later = await open({ PROJECT_VALUE: "changed" });
    try {
      expect(await seen(later)).toEqual({ PROJECT_VALUE: "changed", ONLY_FIRST: null, ...own });
    } finally {
      await later.close();
    }

    const files = readdirSync(s.dir, { recursive: true, withFileTypes: true }).filter((e) =>
      e.isFile(),
    );
    expect(files.length).toBeGreaterThan(3);
    const holders = files
      .map((e) => path.join(e.parentPath, e.name))
      .filter((file) => readFileSync(file, "utf8").includes(hidden));
    expect(holders).toEqual([]);
  }, 40_000);

  it("looks for git hooks where the git of the session that asked finds them", async () => {
    const s = makeSandbox({ GIT_CONFIG_NOSYSTEM: "1" });
    cleanups.push(s.cleanup);
    const hooks = path.join(".git", "team-hooks");
    execFileSync("git", ["init", "-q"], { cwd: s.work });
    mkdirSync(path.join(s.work, hooks));
    const plain = path.join(s.dir, "plain");
    const team = path.join(s.dir, "team");
    writeFileSync(plain, "");
    writeFileSync(team, "[core]\n\thooksPath = .git/team-hooks\n");

    const first = await openClient({ ...s.env, GIT_CONFIG_GLOBAL: plain }, s.work);
    const second = await openClient({ ...s.env, GIT_CONFIG_GLOBAL: team }, s.work);
    const touch = async (c: typeof first, name: string) =>
      textOf(
        await c.client.callTool({
          name: "delegate",
          arguments: { prompt: `@@TOUCH:${path.join(hooks, name)}`, write: true },
        }),
      );
    try {
      expect(await touch(first, "pre-push")).toContain("changed files: none");
      expect(await touch(second, "pre-commit")).toContain(`A ${path.join(hooks, "pre-commit")}`);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }, 40_000);

  it("spawns exactly one daemon under parallel cold-start contention and rejects wrong tokens", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    const clients = await Promise.all([
      openClient(s.env, s.work),
      openClient(s.env, s.work),
      openClient(s.env, s.work),
      openClient(s.env, s.work),
    ]);
    try {
      const statuses = (await Promise.all(
        clients.map((c) =>
          c.client.callTool({ name: "agy_status", arguments: { detail: "live" } }),
        ),
      )) as Array<{ structuredContent?: { daemon?: { pid: number } } }>;
      const pids = new Set(statuses.map((st) => st.structuredContent?.daemon?.pid));
      expect(pids.size).toBe(1);

      // Raw socket with wrong token must be rejected with bad_token.
      const cfg = loadConfig(s.env);
      const paths = daemonPaths(daemonConfigDigest(cfg, s.env), s.env);
      const meta = readDaemonMeta(paths.metaFile);
      expect(meta).not.toBeNull();

      const sock = net.createConnection(meta!.socketPath);
      await new Promise<void>((r) => sock.once("connect", r));
      await writeNdjsonLine(sock, {
        type: "ping",
        proto: DAEMON_PROTO_VERSION,
        token: "0".repeat(64),
      });
      const { line } = await readOneNdjsonLine(sock, { timeoutMs: 2000 });
      sock.destroy();
      expect(JSON.parse(line)).toMatchObject({ ok: false, code: "bad_token" });
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  }, 25_000);

  it("counts clients that still send their environment toward the client limit", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const first = await openClient(s.env, s.work);
    const attach = rawAttach(s);
    try {
      // One place is taken by `first`; no socket below ever gets past the handshake.
      const burst = await Promise.all(Array.from({ length: MAX_DAEMON_CLIENTS + 5 }, attach));
      const answers = burst.map((b) => b.answer);
      expect(answers.filter((a) => a === "send_env")).toHaveLength(MAX_DAEMON_CLIENTS - 1);
      expect(answers.filter((a) => a === "busy_limit")).toHaveLength(6);

      for (const { socket } of burst) socket.destroy();
      const free = await until(async () => {
        const again = await attach();
        again.socket.destroy();
        return again.answer === "send_env";
      }, 5_000);
      expect(free).toBe(true);
    } finally {
      await first.close();
    }
  }, 25_000);

  it("gives the place of a refused client back, also when that client stays connected", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const first = await openClient(s.env, s.work);
    const attach = rawAttach(s);
    const refused: net.Socket[] = [];
    try {
      await Promise.all(
        Array.from({ length: MAX_DAEMON_CLIENTS - 1 }, async () => {
          const { socket, answer } = await attach();
          refused.push(socket);
          expect(answer).toBe("send_env");
          await writeNdjsonLine(socket, { env: "not an environment" });
          const { line } = await readOneNdjsonLine(socket);
          expect(JSON.parse(line)).toMatchObject({ ok: false, code: "bad_request" });
        }),
      );
      expect(refused.filter((socket) => socket.writable)).toHaveLength(MAX_DAEMON_CLIENTS - 1);
      const next = await attach();
      refused.push(next.socket);
      expect(next.answer).toBe("send_env");
    } finally {
      for (const socket of refused) socket.destroy();
      await first.close();
    }
  }, 25_000);

  it("tells a daemon of the previous protocol once that a newer version took over", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const proto = DAEMON_PROTO_VERSION - 1;
    const configDigest = daemonConfigDigest(loadConfig(s.env), s.env, proto);
    const paths = daemonPaths(configDigest, s.env);
    ensureSafeOwnerDir(path.dirname(paths.socketPath));
    const hellos: Record<string, unknown>[] = [];
    const old = net.createServer((socket) => {
      socket.on("error", () => {});
      void readOneNdjsonLine(socket).then(async ({ line }) => {
        hellos.push(JSON.parse(line) as Record<string, unknown>);
        await writeNdjsonLine(socket, { ok: false, code: "version_mismatch_idle", message: "bye" });
        socket.end();
      });
    });
    await new Promise<void>((r) => old.listen(paths.socketPath, r));
    const token = "b".repeat(64);
    writeDaemonMeta(paths.metaFile, {
      proto: proto as typeof DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "old",
      version: "0.0.1",
      entryHash: "old",
      configDigest,
      socketPath: paths.socketPath,
      token,
      startedAt: Date.now(),
    });
    try {
      const attached = await connectOrStartDaemon({ env: s.env, entryPath: SERVER });
      attached.socket.destroy();
      expect(attached.pid).not.toBe(process.pid);
      expect(await until(() => hellos.length > 0, 5_000)).toBe(true);
      const again = await connectOrStartDaemon({ env: s.env, entryPath: SERVER });
      again.socket.destroy();
      expect(hellos).toHaveLength(1);
      // Never the client's environment: that protocol does not ask for it.
      expect(hellos[0]).toEqual({
        type: "attach",
        proto,
        token,
        version: attached.version,
        entryHash: expect.any(String),
        configDigest,
        clientCwd: expect.any(String),
        clientDepth: 0,
      });
    } finally {
      await new Promise<void>((r) => old.close(() => r()));
    }
  }, 25_000);

  it("exits by itself after AGY_DAEMON_IDLE_SEC without clients and runs", async () => {
    const s = makeSandbox({ AGY_DAEMON_IDLE_SEC: "1" });
    cleanups.push(s.cleanup);
    const out = execFileSync(process.execPath, [SERVER, "daemon", "start"], {
      env: s.env,
      encoding: "utf8",
    });
    const pid = Number(/daemon: running \(pid (\d+)/.exec(out)?.[1]);
    expect(pid).toBeGreaterThan(1);
    expect(await until(() => !alive(pid), 8_000)).toBe(true);
  }, 25_000);

  it("supports daemon CLI start, status and stop", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    const startOut = execFileSync(process.execPath, [SERVER, "daemon", "start"], {
      env: s.env,
      encoding: "utf8",
    });
    expect(startOut).toMatch(/daemon: running \(pid \d+/);

    const statusOut = execFileSync(process.execPath, [SERVER, "daemon", "status"], {
      env: s.env,
      encoding: "utf8",
    });
    expect(statusOut).toMatch(/daemon: running \(pid \d+/);

    const st = await queryDaemonStatus(s.env);
    expect(st).not.toBeNull();
    const stopOut = execFileSync(process.execPath, [SERVER, "daemon", "stop", "--force"], {
      env: s.env,
      encoding: "utf8",
    });
    expect(stopOut).toMatch(/Stopped daemon pid/);
    expect(await until(() => !alive(st!.pid), 5_000)).toBe(true);
  }, 25_000);

  it("drains active runs cleanly on `daemon stop --drain` before exiting", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    const c = await openClient(s.env, s.work);
    const st = (await c.client.callTool({
      name: "agy_status",
      arguments: { detail: "live" },
    })) as { structuredContent?: { daemon?: { pid: number } } };
    const daemonPid = st.structuredContent?.daemon?.pid!;
    expect(daemonPid).toBeGreaterThan(0);

    const bgRes = await c.client.callTool({
      name: "delegate",
      arguments: { prompt: "@@HOLD drain-finish", cwd: s.work, background: true },
    });
    const runId = /\brun:\s*(\S+)/.exec(textOf(bgRes))?.[1];
    expect(runId).toBeTruthy();
    expect(await until(() => s.agyPids().length === 1, 10_000)).toBe(true);

    // Issue graceful drain stop while the run is active.
    const drainOut = execFileSync(process.execPath, [SERVER, "daemon", "stop", "--drain"], {
      env: s.env,
      encoding: "utf8",
    });
    expect(drainOut).toMatch(/is draining \(1 running/);
    expect(alive(daemonPid)).toBe(true);

    // Connected client must NOT be able to clear daemon-shutdown drain via cancel_run({ drain: false }).
    const unlockRes = (await c.client.callTool({
      name: "cancel_run",
      arguments: { drain: false },
    })) as { isError?: boolean; content?: unknown };
    expect(unlockRes.isError).toBe(true);
    expect(textOf(unlockRes)).toContain("cannot be cleared");

    // The active run must still complete, and the daemon must exit cleanly once idle. Ask for
    // the result first: the daemon leaves soon after its last run.
    const done = c.client.callTool({
      name: "get_run",
      arguments: { run_id: runId!, wait_sec: 10 },
    });
    s.release();
    expect(textOf(await done)).toContain("drain-finish");
    await c.close();
    expect(await until(() => !alive(daemonPid), 5_000)).toBe(true);
  }, 25_000);

  it("fails loudly under AGY_DAEMON=on and falls back to direct stdio with a fault entry under AGY_DAEMON=auto when IPC dir is unsafe", async () => {
    const s = makeSandbox();
    cleanups.push(s.cleanup);

    // Place a symlink where the daemon expects its owner-only socket dir.
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const decoy = path.join(s.dir, "decoy");
    mkdirSync(decoy);
    symlinkSync(decoy, path.join(s.tmp, `agy-${uid}`));

    // AGY_DAEMON=on must fail closed with non-zero exit.
    const strictRes = spawnSync(process.execPath, [SERVER], {
      env: { ...s.env, AGY_DAEMON: "on" },
      encoding: "utf8",
      timeout: 5_000,
    });
    expect(strictRes.status).toBe(1);
    expect(strictRes.stderr).toContain("AGY_DAEMON=on requires the local daemon");

    // AGY_DAEMON=auto must fall back cleanly to direct stdio and record a daemon_fallback fault.
    const c = await openClient({ ...s.env, AGY_DAEMON: "auto" }, s.work);
    try {
      const res = await c.client.callTool({
        name: "delegate",
        arguments: { prompt: "fallback-check", cwd: s.work },
      });
      expect(textOf(res)).toContain("echo: fallback-check");
      const faultsPath = faultsFile(s.env);
      expect(existsSync(faultsPath)).toBe(true);
      expect(readFileSync(faultsPath, "utf8")).toContain('"daemon_fallback"');
    } finally {
      await c.close();
    }
  }, 25_000);

  it("replaces stale daemon metadata after another process reuses the PID", async ({ skip }) => {
    const start = currentProcessStartToken();
    if (!start) return skip("Process start identity unavailable");
    const s = makeSandbox();
    cleanups.push(s.cleanup);
    const configDigest = daemonConfigDigest(loadConfig(s.env), s.env);
    const paths = daemonPaths(configDigest, s.env);
    writeDaemonMeta(paths.metaFile, {
      proto: DAEMON_PROTO_VERSION,
      pid: process.pid,
      pidStart: `${start}-old`,
      bootId: "old",
      version: "0",
      entryHash: "old",
      configDigest,
      socketPath: paths.socketPath,
      token: "a".repeat(64),
      startedAt: 0,
    });
    const attached = await connectOrStartDaemon({ env: s.env, entryPath: SERVER });
    attached.socket.destroy();
    expect(attached.pid).not.toEqual(process.pid);
    expect(readDaemonMeta(paths.metaFile)?.pid).toEqual(attached.pid);
  }, 15_000);

  it("anchors relative allowed roots to the launching client before daemon startup", async () => {
    const s = makeSandbox({ AGY_DAEMON: "on", AGY_ALLOWED_ROOTS: "." });
    cleanups.push(s.cleanup);
    const c = await openClient(s.env, s.work);
    try {
      const result = await c.client.callTool({
        name: "delegate",
        arguments: { prompt: "@@CWD", cwd: s.work },
      });
      expect(textOf(result)).toContain(`cwd:${s.work}`);
      const outside = await c.client.callTool({
        name: "delegate",
        arguments: { prompt: "@@CWD", cwd: s.dir },
      });
      expect(outside.isError).toBe(true);
      expect(await queryDaemonStatus(s.env, s.work)).not.toBeNull();
      expect(await queryDaemonStatus(s.env, s.dir)).toBeNull();
    } finally {
      await c.close();
    }
  }, 25_000);

  it("attaches cleanly with relative AGY_RUN_STORE_DIR from a non-home launch directory", async () => {
    const s = makeSandbox({ AGY_DAEMON: "on", AGY_RUN_STORE_DIR: ".agy-rel-runs" });
    cleanups.push(s.cleanup);

    const c = await openClient(s.env, s.work);
    try {
      const st = (await c.client.callTool({
        name: "agy_status",
        arguments: { detail: "live" },
      })) as { structuredContent?: { daemon?: { mode: string; pid: number } } };
      expect(st.structuredContent?.daemon?.mode).toBe("daemon");
      expect(st.structuredContent?.daemon?.pid).toBeGreaterThan(0);
    } finally {
      await c.close();
    }
  }, 25_000);
});
