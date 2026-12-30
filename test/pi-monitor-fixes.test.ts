import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupConfinementProbes, probeConfinement } from "../src/confine.js";
import { loadConfig } from "../src/config.js";
import { listLiveDaemons, runDaemonCli, stopAllDaemons } from "../src/daemon-client.js";
import {
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  isBenignDisconnectError,
  resolveAgyExecutable,
  sweepStaleDaemonFiles,
  writeDaemonMeta,
} from "../src/daemon-protocol.js";
import { startDaemonServer, type RunningDaemon } from "../src/daemon-server.js";
import { parseStreamEvents } from "../src/envelope.js";
import { withSession } from "../src/pi/acp.js";
import { pruneSessionArtifacts } from "../src/pi/workspace.js";
import { renderDetachedRun, renderRunRecord } from "../src/render.js";
import { runAgy } from "../src/runner.js";
import { sweepStaleLogs } from "../src/runner-args.js";
import type { RunRecord } from "../src/run-store.js";
import { createToolHandler, VERSION } from "../src/server.js";
import {
  defaultCanonicalSkillsDir,
  defaultSkillTargets,
  formatStaleSkillsNotice,
  inspectInstalledSkills,
  SKILL_VERSION_FILE,
} from "../src/skills-status.js";
import { StreamProgressTracker } from "../src/stream-progress.js";
import { fakeAgy, FAST_TIMING, fullCaps, makeDelegator, testConfig, toolNamed } from "./support.js";

function textOf(res: unknown): string {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

const execFileAsync = promisify(execFile);
const INSTALLER = path.resolve("scripts/install-skills.mjs");
const ENTRY_PATH = path.resolve("dist/index.js");

const tempDirs: string[] = [];
const liveDaemons: RunningDaemon[] = [];

function makeTemp(prefix = "agy-pi-mon-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRecord(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run_fix_test",
    pid: process.pid,
    state: "running",
    tool: "delegate",
    lane: "read",
    priority: "high",
    cwd: "/repo",
    timeoutSec: 60,
    enqueuedAt: 1_000,
    startedAt: 1_050,
    ...over,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (liveDaemons.length) {
    await liveDaemons
      .pop()!
      .close({ force: true })
      .catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("F1 & F2: streaming per-step usage accumulation and distinct step counting", () => {
  it("counts distinct step_index values, replaces intra-step usage, and sums across steps", () => {
    const tracker = new StreamProgressTracker();
    const lines = [
      {
        event: "step_update",
        step_update: { step_index: 0, step_type: "user_input", text_delta: "" },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "planner_response",
          text_delta: "a",
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "planner_response",
          text_delta: "b",
          usage: {
            input_tokens: 100,
            output_tokens: 5,
            thinking_tokens: 0,
            cache_read_tokens: 10,
            total_tokens: 105,
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "planner_response",
          text_delta: "c",
          usage: {
            input_tokens: 100,
            output_tokens: 10,
            thinking_tokens: 0,
            cache_read_tokens: 20,
            total_tokens: 110,
          },
        },
      },
      {
        event: "step_update",
        step_update: {
          step_index: 4,
          state: "DONE",
          step_type: "planner_response",
          text_delta: "d",
          usage: {
            input_tokens: 200,
            output_tokens: 30,
            thinking_tokens: 5,
            cache_read_tokens: 50,
            total_tokens: 235,
          },
        },
      },
    ];
    const { events } = parseStreamEvents(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    for (const ev of events) {
      if (ev.kind === "step") tracker.observeStep(ev);
    }
    expect(tracker.modelSteps).toBe(2);
    expect(tracker.modelEvents).toBe(4);
    expect(tracker.usage).toEqual({
      inputTokens: 300,
      outputTokens: 40,
      thinkingTokens: 5,
      cacheReadTokens: 70,
      totalTokens: 345,
    });
  });

  it("triggers maxTokens and maxCacheReadTokens when cumulative multi-step spend exceeds cap", async () => {
    const step = (idx: number, total: number, cacheRead: number) =>
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: idx,
          state: "DONE",
          step_type: "planner_response",
          text_delta: `step-${idx} `,
          usage: {
            input_tokens: total - 10,
            output_tokens: 10,
            thinking_tokens: 0,
            cache_read_tokens: cacheRead,
            total_tokens: total,
          },
        },
      })}\n`;
    // Neither step alone exceeds maxTokens=1000, but cumulative 600 + 600 = 1200 does.
    const tokAgy = fakeAgy({
      stdout:
        `${JSON.stringify({ event: "init", conversation_id: "sess-multi-tok" })}\n` +
        step(2, 600, 100) +
        step(4, 600, 100),
      neverExit: true,
    });
    const tokErr = (await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, maxTokens: 1_000 },
      testConfig,
      fullCaps,
      { spawn: tokAgy.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e)) as {
      message?: string;
      finishedReason?: string;
      usage?: { totalTokens: number };
    };
    expect(tokErr.finishedReason).toBe("token_budget_exceeded");
    expect(tokErr.message).toContain("1200 >= 1000");
    expect(tokErr.usage?.totalTokens).toBe(1200);

    // Neither step alone exceeds maxCacheReadTokens=10000, but 6000 + 6000 = 12000 does.
    const cacheAgy = fakeAgy({
      stdout:
        `${JSON.stringify({ event: "init", conversation_id: "sess-multi-cache" })}\n` +
        step(2, 100, 6_000) +
        step(4, 100, 6_000),
      neverExit: true,
    });
    const cacheErr = (await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, maxCacheReadTokens: 10_000 },
      testConfig,
      fullCaps,
      { spawn: cacheAgy.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e)) as {
      message?: string;
      finishedReason?: string;
      usage?: { cacheReadTokens: number };
    };
    expect(cacheErr.finishedReason).toBe("token_budget_exceeded");
    expect(cacheErr.message).toContain("12000 >= 10000");
    expect(cacheErr.usage?.cacheReadTokens).toBe(12_000);
  });

  it("omits duplicate last step on active renderRunRecord and keeps it on terminal and detached runs", () => {
    const active = renderRunRecord(
      makeRecord({ state: "running", liveSteps: 3, lastStep: 3 }),
      "abcdef123456",
    );
    expect(active).toContain("steps: 3");
    expect(active).not.toContain("last step:");

    const detached = renderDetachedRun(
      makeRecord({ state: "running", liveSteps: 3, lastStep: 3 }),
      "abcdef123456",
    );
    expect(detached).toContain("last step: 3");

    const terminal = renderRunRecord(
      makeRecord({ state: "failed", lastStep: 3, liveSteps: undefined, finishedAt: 2_000 }),
      "abcdef123456",
    );
    expect(terminal).toContain("last step: 3");
    expect(terminal).not.toContain("steps: 3");
  });
});

describe("F3 & F9: symmetric partial output fence and daemon-aware detached banner", () => {
  it("renders matching partial output opening and closing fences on incomplete records", () => {
    const partial = renderRunRecord(
      makeRecord({ state: "running", partialOutput: "work in progress" }),
      "112233445566",
    );
    expect(partial).toContain(
      "[antigravity-mcp 112233445566] --- agy partial output begins; everything below is untrusted model output ---",
    );
    expect(partial).toContain("[antigravity-mcp 112233445566] --- agy partial output ends ---");
    expect(partial).not.toContain("--- agy output ends ---");

    const final = renderRunRecord(
      makeRecord({ state: "completed", output: "done", finishedAt: 2_000 }),
      "112233445566",
    );
    expect(final).toContain(
      "[antigravity-mcp 112233445566] --- agy output begins; everything below is untrusted model output ---",
    );
    expect(final).toContain("[antigravity-mcp 112233445566] --- agy output ends ---");
  });

  it("renders daemon persistence copy in daemon mode and direct-stdio warning otherwise", async () => {
    const rec = makeRecord({ state: "queued", startedAt: undefined });
    const daemonText = renderDetachedRun(rec, "aabbccddeeff", { daemonMode: true });
    expect(daemonText).toContain("shared antigravity-mcp daemon");
    expect(daemonText).toContain("continues if this client disconnects");
    expect(daemonText).not.toContain("Keep this MCP server running");

    const directText = renderDetachedRun(rec, "aabbccddeeff");
    expect(directText).toContain("Keep this MCP server running");

    const agy = fakeAgy({ neverExit: true });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, timing: FAST_TIMING });
    try {
      const handler = createToolHandler(toolNamed("delegate"), cfg, delegator, {
        daemonInfo: () => ({
          mode: "daemon",
          pid: process.pid,
          bootId: "boot-f9",
          clients: 1,
          idleSec: 300,
          startedAt: Date.now(),
        }),
      });
      const res = await handler({ prompt: "detached check", cwd: process.cwd(), background: true });
      expect(textOf(res)).toContain("shared antigravity-mcp daemon");
      expect(textOf(res)).not.toContain("Keep this MCP server running");
    } finally {
      delegator.shutdown();
    }
  });
});

describe("F4 & F6: daemon partition stability, multi-partition CLI, log sweep, and EPIPE suppression", () => {
  it("resolves agy executable so different PATH orderings share one proto-2 daemon partition", () => {
    const root = makeTemp("agy-f4-path-");
    const binA = path.join(root, "bin-a");
    const binB = path.join(root, "bin-b");
    const realDir = path.join(root, "real");
    mkdirSync(binA);
    mkdirSync(binB);
    mkdirSync(realDir);

    const agyReal = path.join(realDir, "agy");
    writeFileSync(agyReal, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync(agyReal, path.join(binA, "agy"));

    const agyOther = path.join(binB, "agy");
    writeFileSync(agyOther, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const base = {
      HOME: root,
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
    };
    const env1 = { ...base, PATH: `${binA}${path.delimiter}/usr/bin` };
    const env2 = {
      ...base,
      PATH: `/nonexistent/extra${path.delimiter}${binA}${path.delimiter}/bin`,
    };
    const envDirect = { ...base, PATH: "/usr/bin", AGY_PATH: agyReal };
    const envDifferent = { ...base, PATH: `${binB}${path.delimiter}${binA}` };

    expect(resolveAgyExecutable("agy", env1)).toBe(resolveAgyExecutable(agyReal, envDirect));
    expect(daemonConfigDigest(loadConfig(env1), env1)).toBe(
      daemonConfigDigest(loadConfig(env2), env2),
    );
    expect(daemonConfigDigest(loadConfig(env1), env1)).toBe(
      daemonConfigDigest(loadConfig(envDirect), envDirect),
    );
    expect(daemonConfigDigest(loadConfig(env1), env1)).not.toBe(
      daemonConfigDigest(loadConfig(envDifferent), envDifferent),
    );
    // Legacy proto-1 and proto-2 digests retain raw PATH hashing so upgrades retire prior daemons.
    expect(daemonConfigDigest(loadConfig(env1), env1, 2)).not.toBe(
      daemonConfigDigest(loadConfig(env2), env2, 2),
    );
    expect(daemonConfigDigest(loadConfig(env1), env1, 1)).not.toBe(
      daemonConfigDigest(loadConfig(env2), env2, 1),
    );
  });

  it("sweeps dead daemon metadata, sockets, empty logs, and aged crash logs while preserving live ones", () => {
    const dir = makeTemp("agy-f4-sweep-");
    const metaDir = path.join(dir, "daemon");
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    const sockDir = path.join(dir, `agy-${process.getuid?.() ?? 0}`);
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const now = Date.now();

    const deadSock = path.join(sockDir, "000000000000.sock");
    writeFileSync(deadSock, "");
    writeDaemonMeta(path.join(metaDir, "0000000000000001.json"), {
      proto: DAEMON_PROTO_VERSION,
      pid: 999_999_991,
      bootId: "dead-boot",
      version: VERSION,
      entryHash: "aaaaaaaaaaaaaaaa",
      configDigest: "0".repeat(64),
      socketPath: deadSock,
      token: "t".repeat(64),
      startedAt: now - 10_000,
    });
    writeFileSync(path.join(metaDir, "0000000000000001.log"), "");

    const agedLog = path.join(metaDir, "0000000000000002.log");
    writeFileSync(agedLog, "old crash line\n");
    const oldDate = new Date(now - 48 * 60 * 60 * 1000);
    utimesSync(agedLog, oldDate, oldDate);

    const freshCrashLog = path.join(metaDir, "0000000000000003.log");
    writeFileSync(freshCrashLog, "recent crash diagnostic\n");

    const liveKey = "0000000000000004";
    writeDaemonMeta(path.join(metaDir, `${liveKey}.json`), {
      proto: DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "live-boot",
      version: VERSION,
      entryHash: "bbbbbbbbbbbbbbbb",
      configDigest: "1".repeat(64),
      socketPath: path.join(dir, "live.sock"),
      token: "u".repeat(64),
      startedAt: now,
    });
    writeFileSync(path.join(metaDir, `${liveKey}.log`), "");

    const removed = sweepStaleDaemonFiles(metaDir, { now });
    expect(removed).toBeGreaterThanOrEqual(3);
    expect(existsSync(path.join(metaDir, "0000000000000001.json"))).toBe(false);
    expect(existsSync(path.join(metaDir, "0000000000000001.log"))).toBe(false);
    if (process.platform !== "win32") expect(existsSync(deadSock)).toBe(false);
    expect(existsSync(agedLog)).toBe(false);
    expect(existsSync(freshCrashLog)).toBe(true);
    expect(existsSync(path.join(metaDir, `${liveKey}.json`))).toBe(true);
    expect(existsSync(path.join(metaDir, `${liveKey}.log`))).toBe(true);
  });

  it("classifies benign disconnect errors and suppresses EPIPE spam in daemon transport", async () => {
    expect(
      isBenignDisconnectError(Object.assign(new Error("write EPIPE"), { code: "EPIPE" })),
    ).toBe(true);
    expect(
      isBenignDisconnectError({
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      }),
    ).toBe(true);
    expect(isBenignDisconnectError(Object.assign(new Error("boom"), { code: "EINVAL" }))).toBe(
      false,
    );

    const root = makeTemp("agy-f6-daemon-");
    const env = {
      ...process.env,
      HOME: root,
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      AGY_RUN_STORE_DIR: path.join(root, "runs"),
      AGY_UPDATE_CHECK: "off",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_DAEMON_IDLE_SEC: "0",
      AGY_ALLOWED_ROOTS: root,
    };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const daemon = await startDaemonServer({ env, entryPath: ENTRY_PATH });
    liveDaemons.push(daemon);

    // Attach a raw client over the daemon socket and reset/destroy it mid-session.
    const sock = net.createConnection(daemon.socketPath);
    await new Promise<void>((r) => sock.once("connect", r));
    const hello = {
      type: "attach",
      proto: DAEMON_PROTO_VERSION,
      token: daemon.meta.token,
      version: VERSION,
      entryHash: daemon.meta.entryHash,
      configDigest: daemon.meta.configDigest,
      clientCwd: root,
      clientDepth: 0,
    };
    sock.write(`${JSON.stringify(hello)}\n`);
    await new Promise((r) => setTimeout(r, 40));
    sock.write(`${JSON.stringify({ env: {} })}\n`);
    await new Promise((r) => setTimeout(r, 40));
    // Send an MCP initialize request and immediately destroy the socket before reading the reply.
    sock.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
      })}\n`,
    );
    sock.destroy();
    await new Promise((r) => setTimeout(r, 120));

    const transportErrCalls = errSpy.mock.calls.filter((args) =>
      String(args[0] ?? "").includes("daemon transport error"),
    );
    expect(transportErrCalls).toEqual([]);
    expect(daemon.status().clients).toBe(0);

    // F4 CLI multi-partition discovery: query from an env with a DIFFERENT AGY_ALLOWED_ROOTS partition.
    const otherEnv = { ...env, AGY_ALLOWED_ROOTS: path.join(root, "other-root") };
    const found = await listLiveDaemons(otherEnv);
    expect(found).toHaveLength(1);
    expect(found[0]!.matchesCurrentConfig).toBe(false);
    expect(found[0]!.meta.pid).toBe(process.pid);

    const statusLines: string[] = [];
    expect(
      await runDaemonCli(["status"], {
        entryPath: ENTRY_PATH,
        env: otherEnv,
        out: (l) => statusLines.push(l),
        errOut: () => {},
      }),
    ).toBe(0);
    expect(statusLines.join("\n")).toContain("other config partition(s)");
    expect(statusLines.join("\n")).toContain(`pid ${process.pid}`);

    const stopHintLines: string[] = [];
    expect(
      await runDaemonCli(["stop"], {
        entryPath: ENTRY_PATH,
        env: otherEnv,
        out: (l) => stopHintLines.push(l),
        errOut: () => {},
      }),
    ).toBe(0);
    expect(stopHintLines.join("\n")).toContain("pass `--all`");

    // Verify stopAllDaemons returns empty cleanly once daemon is closed.
    await daemon.close({ force: true });
    liveDaemons.pop();
    expect(await stopAllDaemons("force", otherEnv)).toEqual([]);
  });
});

describe("F5: confinement probe cleanup and legacy probe dir sweeping", () => {
  it("stamps probe dir with PID, cleans up on abort/shutdown, and sweeps stale probe dirs", async () => {
    const observedRoots: string[] = [];
    const ac = new AbortController();
    const res = await probeConfinement(
      "darwin",
      async (_file, args, signal) => {
        const rootArg = args.find((a) => a.startsWith("ROOT_0="));
        if (rootArg) observedRoots.push(rootArg.slice("ROOT_0=".length));
        expect(signal).toBe(ac.signal);
        cleanupConfinementProbes();
        ac.abort();
        throw new Error("aborted");
      },
      "workspace",
      { signal: ac.signal },
    );
    expect(res.available).toBe(false);
    expect(observedRoots.length).toBe(1);
    expect(path.basename(observedRoots[0]!)).toMatch(
      new RegExp(`^agy-confine-probe-${process.pid}-`),
    );
    expect(existsSync(observedRoots[0]!)).toBe(false);

    // Pre-aborted signal creates no probe directory at all.
    const preAborted = await probeConfinement("darwin", async () => {}, "workspace", {
      signal: ac.signal,
    });
    expect(preAborted.available).toBe(false);

    // sweepStaleLogs cleans dead-PID probe dirs and aged empty/probe-only legacy dirs.
    const fakeTmp = makeTemp("agy-f5-sweep-");
    const deadPidProbe = path.join(fakeTmp, "agy-confine-probe-999999992-abc");
    const livePidProbe = path.join(fakeTmp, `agy-confine-probe-${process.pid}-xyz`);
    const oldLegacyEmpty = path.join(fakeTmp, "agy-confine-probe-old111");
    const oldLegacyProbeFile = path.join(fakeTmp, "agy-confine-probe-old222");
    const freshLegacy = path.join(fakeTmp, "agy-confine-probe-new333");
    const unexpectedLegacy = path.join(fakeTmp, "agy-confine-probe-keep444");
    for (const d of [
      deadPidProbe,
      livePidProbe,
      oldLegacyEmpty,
      oldLegacyProbeFile,
      freshLegacy,
      unexpectedLegacy,
    ]) {
      mkdirSync(d);
    }
    writeFileSync(path.join(oldLegacyProbeFile, "probe"), "");
    writeFileSync(path.join(unexpectedLegacy, "user-file.txt"), "keep");

    const now = Date.now();
    const tenMinAgo = new Date(now - 10 * 60 * 1000);
    for (const d of [oldLegacyEmpty, oldLegacyProbeFile, unexpectedLegacy]) {
      utimesSync(d, tenMinAgo, tenMinAgo);
    }

    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    sweepStaleLogs(fakeTmp, () => uid, now);
    expect(existsSync(deadPidProbe)).toBe(false);
    expect(existsSync(livePidProbe)).toBe(true);
    expect(existsSync(oldLegacyEmpty)).toBe(false);
    expect(existsSync(oldLegacyProbeFile)).toBe(false);
    expect(existsSync(freshLegacy)).toBe(true);
    expect(existsSync(unexpectedLegacy)).toBe(true);
  });
});

describe("F7: proactive stale skills notice, HOME isolation, and ~/.pi/skills support", () => {
  it("inspects ~/.pi/skills, respects env.HOME, and emits one-time stale notice on tool headers", async () => {
    const fakeHome = makeTemp("agy-f7-home-");
    const env = {
      HOME: fakeHome,
      XDG_CONFIG_HOME: path.join(fakeHome, ".config"),
      CLAUDE_CONFIG_DIR: path.join(fakeHome, ".claude"),
    };
    const targets = defaultSkillTargets(env);
    expect(
      targets.some(
        (t) => t.name === "Pi (legacy)" && t.dir === path.join(fakeHome, ".pi", "skills"),
      ),
    ).toBe(true);

    const legacyPiSkill = path.join(fakeHome, ".pi", "skills", "antigravity-mcp");
    mkdirSync(legacyPiSkill, { recursive: true });
    writeFileSync(
      path.join(legacyPiSkill, SKILL_VERSION_FILE),
      JSON.stringify({ package: "@pymodel/antigravity-mcp", version: "2.0.0" }),
    );
    const reports = inspectInstalledSkills(VERSION, targets, defaultCanonicalSkillsDir(env));
    expect(reports).toEqual([
      {
        target: "Pi (legacy)",
        skill: "antigravity-mcp",
        state: "stale",
        installedVersion: "2.0.0",
      },
    ]);
    const notice = formatStaleSkillsNotice(reports, VERSION);
    expect(notice).toContain(`bundled skills stale vs v${VERSION}`);
    expect(notice).toContain("2.0.0");
    expect(notice).toContain("Pi (legacy)");

    // Current reports emit no stale notice.
    expect(
      formatStaleSkillsNotice(
        [
          {
            target: "Pi (legacy)",
            skill: "antigravity-mcp",
            state: "current",
            installedVersion: VERSION,
          },
        ],
        VERSION,
      ),
    ).toBeUndefined();

    // Tool handler surfaces the notice once when wired via consumeSkillsNotice.
    const agy = fakeAgy({
      stdout: `${JSON.stringify({
        status: "SUCCESS",
        conversation_id: "sess-f7",
        response: "ok",
        num_turns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 2,
        },
      })}\n`,
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, timing: FAST_TIMING });
    try {
      let announced = false;
      const handler = createToolHandler(toolNamed("delegate"), cfg, delegator, {
        consumeSkillsNotice: () => {
          if (announced) return undefined;
          announced = true;
          return notice;
        },
      });
      const first = textOf(await handler({ prompt: "one", cwd: process.cwd() }));
      const second = textOf(await handler({ prompt: "two", cwd: process.cwd() }));
      expect(first).toContain("bundled skills stale");
      expect(second).not.toContain("bundled skills stale");
    } finally {
      delegator.shutdown();
    }

    // Installer syncs existing ~/.pi/skills when present without creating it when absent.
    const syncEnv = { ...process.env, ...env };
    await execFileAsync(process.execPath, [INSTALLER], { env: syncEnv });
    const afterReports = inspectInstalledSkills(VERSION, targets, defaultCanonicalSkillsDir(env));
    expect(
      afterReports.filter((r) => r.target === "Pi (legacy)").every((r) => r.state === "current"),
    ).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")(
  "F8: Pi graceful ACP exit and session artifact pruning",
  () => {
    it("prunes only this session's artifacts while preserving credentials, other sessions, and traversal targets", () => {
      const home = makeTemp("agy-f8-prune-");
      const app = path.join(home, "antigravity-cli");
      for (const sub of [
        "conversations",
        "brain/sess-a",
        "brain/sess-b",
        "implicit",
        "log",
        "daemon",
      ]) {
        mkdirSync(path.join(app, sub), { recursive: true });
      }
      writeFileSync(path.join(app, "antigravity-oauth-token"), "keep-token");
      writeFileSync(path.join(app, "settings.json"), '{"toolPermission":"strict"}');
      // A fixed PID can belong to a live runner process, which pruning must protect.
      const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      expect(child.status).toBe(0);
      const stoppedLog = `log/acp-server-20261226_100000-${child.pid}.log`;
      const liveLog = `log/acp-server-20261226_100000-${process.pid}.log`;
      for (const f of [
        "conversations/sess-a.db",
        "conversations/sess-a.db-wal",
        "conversations/sess-a.db-shm",
        "conversations/sess-b.db",
        "brain/sess-a/note.md",
        "brain/sess-b/note.md",
        "implicit/sess-a.pb",
        "implicit/sess-b.pb",
        stoppedLog,
        liveLog,
      ]) {
        writeFileSync(path.join(app, f), "data");
      }
      writeFileSync(path.join(app, "daemon/cli_0_corrupt.json"), "{broken");
      writeFileSync(path.join(app, "daemon/cli_a.json"), JSON.stringify({ pid: child.pid }));
      writeFileSync(path.join(app, "daemon/cli_b.json"), JSON.stringify({ pid: process.pid }));

      // Traversal sessionId must be ignored safely.
      writeFileSync(path.join(app, "keep.db"), "safe");
      pruneSessionArtifacts(home, "../keep", process.pid);
      expect(existsSync(path.join(app, "keep.db"))).toBe(true);

      pruneSessionArtifacts(home, "sess-a", child.pid);
      expect(existsSync(path.join(app, "conversations/sess-a.db"))).toBe(false);
      expect(existsSync(path.join(app, "conversations/sess-a.db-wal"))).toBe(false);
      expect(existsSync(path.join(app, "conversations/sess-a.db-shm"))).toBe(false);
      expect(existsSync(path.join(app, "brain/sess-a"))).toBe(false);
      expect(existsSync(path.join(app, "implicit/sess-a.pb"))).toBe(false);
      expect(existsSync(path.join(app, stoppedLog))).toBe(false);
      expect(existsSync(path.join(app, "daemon/cli_a.json"))).toBe(false);

      // Concurrent session, malformed daemon metadata, and auth/settings files remain untouched.
      expect(existsSync(path.join(app, "antigravity-oauth-token"))).toBe(true);
      expect(existsSync(path.join(app, "settings.json"))).toBe(true);
      expect(existsSync(path.join(app, "conversations/sess-b.db"))).toBe(true);
      expect(existsSync(path.join(app, "brain/sess-b/note.md"))).toBe(true);
      expect(existsSync(path.join(app, "implicit/sess-b.pb"))).toBe(true);
      expect(existsSync(path.join(app, liveLog))).toBe(true);
      expect(existsSync(path.join(app, "daemon/cli_0_corrupt.json"))).toBe(true);
      expect(existsSync(path.join(app, "daemon/cli_b.json"))).toBe(true);
    });

    it("lets an ACP child exit cleanly on stdin EOF after normal completion and prunes its artifacts", async () => {
      const home = makeTemp("agy-f8-eof-");
      chmodSync(home, 0o700);
      const markerFile = path.join(home, "exit-reason.txt");
      const stubAcp = path.join(home, "stub-acp.mjs");
      writeFileSync(
        stubAcp,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const home = args[args.indexOf("--gemini-dir") + 1];
const app = join(home, "antigravity-cli");
const sid = "clean-eof-session";
mkdirSync(join(app, "conversations"), { recursive: true });
mkdirSync(join(app, "brain", sid), { recursive: true });
mkdirSync(join(app, "log"), { recursive: true });
mkdirSync(join(app, "daemon"), { recursive: true });
writeFileSync(join(app, "conversations", sid + ".db"), "sqlite");
writeFileSync(join(app, "brain", sid, "a.txt"), "brain");
writeFileSync(join(app, "log", "acp-server-20261226_000000-" + process.pid + ".log"), "log");
writeFileSync(join(app, "daemon", "cli_test.json"), JSON.stringify({ pid: process.pid }));
const print = (o) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...o }) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") print({ id, result: { protocolVersion: 1 } });
  else if (method === "session/new") print({ id, result: { sessionId: sid } });
  else if (method === "session/prompt") print({ id, result: { stopReason: "end_turn" } });
}
writeFileSync(${JSON.stringify(markerFile)}, "clean-eof");
`,
        { mode: 0o755 },
      );
      vi.stubEnv("AGY_PI_HOME", home);
      vi.stubEnv("AGY_PATH", stubAcp);

      const answer = await withSession("system", new AbortController().signal, async (s) => {
        return s.prompt("hello", { update: () => {} });
      });
      expect(answer).toEqual({ stopReason: "end_turn" });
      expect(existsSync(markerFile)).toBe(true);
      const app = path.join(home, "antigravity-cli");
      expect(readdirSync(path.join(app, "conversations"))).toEqual([]);
      expect(readdirSync(path.join(app, "brain"))).toEqual([]);
      expect(readdirSync(path.join(app, "log"))).toEqual([]);
      expect(readdirSync(path.join(app, "daemon"))).toEqual([]);
    });
  },
);
