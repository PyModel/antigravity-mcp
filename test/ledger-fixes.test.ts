import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { degradedCapabilities } from "../src/capabilities.js";
import { Delegator } from "../src/delegation.js";
import { AgyFailure, classifyMessage } from "../src/failure.js";
import { FileFaultLog, MemoryFaultLog } from "../src/fault-log.js";
import { AGY_STATUS_OUTPUT_SCHEMA } from "../src/live-runs.js";
import { ModelRegistry } from "../src/models.js";
import {
  currentProcessStartToken,
  parseLinuxProcStatStart,
  readProcessStartToken,
} from "../src/process-identity.js";
import { runAgy } from "../src/runner.js";
import { FileRunStore, MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { reapStaleChildren } from "../src/stale-reaper.js";
import { UpdateMonitor } from "../src/update.js";
import { WarmSessions, type SessionExitInfo, type SpawnSession } from "../src/warm.js";
import {
  FAST_TIMING,
  LISTING,
  envelopeJson,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const tempDirs: string[] = [];
const liveDelegators: Delegator[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;
const textOf = (r: ToolResponse): string => {
  const first = asCall(r).content[0];
  return first && first.type === "text" ? first.text : "";
};

afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("AG-01: plugin launcher prints actionable error and logs fault on non-zero exit", () => {
  it.skipIf(process.platform === "win32")(
    "prints missing-runtime message and writes 0600 faults.jsonl entry when the runtime install fails",
    () => {
      const root = tempDir("agy-ag01-");
      const plugin = path.join(root, "plugin");
      const binDir = path.join(root, "bin");
      const cacheHome = path.join(root, "cache");
      mkdirSync(path.join(plugin, "scripts"), { recursive: true });
      mkdirSync(binDir, { recursive: true });
      copyFileSync(
        path.join(REPO_ROOT, "scripts", "launch-mcp.mjs"),
        path.join(plugin, "scripts", "launch-mcp.mjs"),
      );
      writeFileSync(
        path.join(plugin, "package.json"),
        JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "9.9.9" }),
      );
      const fakeNpm = path.join(binDir, "npm");
      writeFileSync(fakeNpm, '#!/bin/sh\necho "npm error code ETARGET" >&2\nexit 1\n');
      chmodSync(fakeNpm, 0o755);

      const res = spawnSync(process.execPath, [path.join(plugin, "scripts", "launch-mcp.mjs")], {
        env: { PATH: `${binDir}:/usr/bin:/bin`, XDG_CACHE_HOME: cacheHome },
        encoding: "utf8",
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("local dist/ is missing");
      expect(res.stderr).toContain("need npm registry access once per release");
      expect(res.stderr).toContain("npm install -g @pymodel/antigravity-mcp@9.9.9");

      const faultsPath = path.join(cacheHome, "antigravity-mcp", "faults.jsonl");
      const mode = statSync(faultsPath).mode & 0o777;
      expect(mode).toBe(0o600);
      const rows = readFileSync(faultsPath, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        category: "launcher_exit",
        component: "launcher",
        code: "INSTALL_EXIT_1",
        count: 1,
      });
    },
  );
});

describe("AG-02 + Monitor linking: failureKind persisted, get_run structured recovery, list_runs filter, error _meta", () => {
  it("persists failureKind on background failures, returns structured recovery on get_run, filters in list_runs, and attaches _meta on sync failure", async () => {
    const store = new MemoryRunStore();
    const agy = fakeAgy({
      exitCode: 1,
      stdout: "",
      stderr: "dial tcp 1.2.3.4:443: connection refused",
    });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const listHandler = createToolHandler(toolNamed("list_runs"), cfg, delegator);

    // Sync failure carries _meta with runId and clientRef so Claude Code monitor never splits the row.
    const syncRes = asCall(
      await delegateHandler({
        prompt: "sync fail",
        client_ref: "toolu_sync_fail_1",
      }),
    );
    expect(syncRes.isError).toBe(true);
    const syncMeta = (syncRes._meta as Record<string, Record<string, unknown>> | undefined)?.[
      "claude/plugins"
    ]?.["antigravity-mcp"] as Record<string, unknown> | undefined;
    expect(syncMeta?.runId).toMatch(/^run_/);
    expect(syncMeta?.clientRef).toBe("toolu_sync_fail_1");
    expect(syncMeta?.failureKind).toBe("network");

    // Background failure preserves failureKind in store, get_run structuredContent, and list_runs filter.
    const bg = asCall(await delegateHandler({ prompt: "bg fail", background: true }));
    const runId = /run:\s*(run_\S+)/.exec(textOf(bg))![1]!;
    const fetched = asCall(await getHandler({ run_id: runId, wait_sec: 5 }));
    expect(fetched.isError).toBe(true);
    expect(textOf(fetched)).toContain("reason: network");
    expect(textOf(fetched)).toContain("next:");
    expect(fetched.structuredContent).toMatchObject({
      complete: false,
      reason: "network",
      run_id: runId,
      retryable: true,
      started: true,
    });

    const netList = textOf(await listHandler({ failure_kind: "network" }));
    expect(netList).toContain(runId);
    expect(netList).toContain("reason=network");
    const authList = textOf(await listHandler({ failure_kind: "unauthenticated" }));
    expect(authList).toContain("runs: none");
  });
});

describe("AG-03 + capability reprobe: degraded empty output fails and degraded caps recover", () => {
  it("classifies exit 0 with empty stdout as empty_response in degraded mode while allowing non-empty output", async () => {
    const degraded = degradedCapabilities("probe timed out");
    const emptyAgy = fakeAgy({ stdout: "   \n", exitCode: 0 });
    await expect(
      runAgy(
        { prompt: "do work", cwd: process.cwd(), mode: "accept-edits", timeoutSec: 30 },
        testConfig,
        degraded,
        { spawn: emptyAgy.spawn, timing: FAST_TIMING },
      ),
    ).rejects.toMatchObject({ kind: "empty_response" });

    const okAgy = fakeAgy({ stdout: "plain degraded answer\n", exitCode: 0 });
    const res = await runAgy(
      { prompt: "do work", cwd: process.cwd(), mode: "accept-edits", timeoutSec: 30 },
      testConfig,
      degraded,
      { spawn: okAgy.spawn, timing: FAST_TIMING },
    );
    expect(res.output).toBe("plain degraded answer");
  });

  it("re-probes capabilities after cooldown or force_refresh instead of staying stuck in notInstalled", async () => {
    let clock = 100_000;
    let probes = 0;
    const agy = fakeAgy({ answer: "recovered" });
    const { delegator } = makeDelegator({
      caps: degradedCapabilities("spawn agy ENOENT", true),
      listing: async () => LISTING,
      spawn: agy.spawn,
      timing: FAST_TIMING,
      now: () => clock,
      reprobeCapabilities: async () => {
        probes++;
        return probes >= 2 ? fullCaps : degradedCapabilities("still missing", true);
      },
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), testConfig, delegator);
    const delegateHandler = createToolHandler(toolNamed("delegate"), testConfig, delegator);

    // First dispatch probes once (still missing), fails as not_installed.
    const first = asCall(await delegateHandler({ prompt: "try 1" }));
    expect(first.isError).toBe(true);
    expect(first.structuredContent).toMatchObject({ reason: "not_installed" });
    expect(probes).toBe(1);

    // Immediate second dispatch inside 30s cooldown does NOT amplify probes.
    await delegateHandler({ prompt: "try 2" });
    expect(probes).toBe(1);

    // force_refresh bypasses cooldown and upgrades capabilities live!
    const refreshed = asCall(await statusHandler({ detail: "full", force_refresh: true }));
    expect(probes).toBe(2);
    expect(textOf(refreshed)).toContain("agy 1.2.0");

    // Subsequent delegation now succeeds without restarting the server.
    const ok = asCall(await delegateHandler({ prompt: "try 3" }));
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("recovered");
  });
});

describe("AG-04: run-store write failures retain finished runs in memory and surface in agy_status", () => {
  it("keeps finished background runs fetchable via get_run when FileRunStore.save fails and reports health in agy_status", async () => {
    const dir = tempDir("agy-ag04-");
    let failWrites = true;
    const faultLog = new MemoryFaultLog();
    const store = new FileRunStore(dir, {
      renameOpts: {
        platform: "win32",
        maxAttempts: 1,
        rename: (from, to) => {
          if (failWrites) {
            const err = Object.assign(new Error("read-only"), { code: "EROFS" });
            throw err;
          }
          // Normal fallback when recovered
          writeFileSync(to, readFileSync(from, "utf8"));
          rmSync(from, { force: true });
        },
      },
      onSaveError: (code) =>
        faultLog.record({
          category: "store_write_error",
          component: "run-store",
          version: "2.4.1",
          summary: `run records could not be saved (${code})`,
          code,
        }),
    });

    const agy = fakeAgy({ answer: "still here in memory" });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      faultLog,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator, { faultLog });

    const bg = asCall(await delegateHandler({ prompt: "bg work", background: true }));
    const runId = /run:\s*(run_\S+)/.exec(textOf(bg))![1]!;
    const fetched = asCall(await getHandler({ run_id: runId, wait_sec: 5 }));
    expect(fetched.isError).toBeUndefined();
    expect(textOf(fetched)).toContain("still here in memory");
    expect(textOf(fetched)).toContain("WARNING: run-store disk write failed");

    const statusRes = asCall(await statusHandler({ detail: "full" }));
    expect(textOf(statusRes)).toContain("run store: degraded");
    expect(textOf(statusRes)).toContain("EROFS");
    expect(statusRes.structuredContent).toMatchObject({
      runStore: { lastError: "EROFS" },
    });
    expect(faultLog.recent().some((f) => f.category === "store_write_error")).toBe(true);

    // Once disk writes recover, new runs persist normally.
    failWrites = false;
    const bg2 = asCall(await delegateHandler({ prompt: "bg work 2", background: true }));
    const runId2 = /run:\s*(run_\S+)/.exec(textOf(bg2))![1]!;
    const fetched2 = asCall(await getHandler({ run_id: runId2, wait_sec: 5 }));
    expect(textOf(fetched2)).not.toContain("WARNING: run-store disk write failed");
    expect(store.get(runId2)?.output).toContain("still here in memory");
  });
});

describe("AG-05: real agy 1.5.27 auth strings, model-list error retention, fast-fail, and OAuth stderr abort", () => {
  it("classifies real agy 1.5.27 sign-in and OAuth prompt messages as unauthenticated", () => {
    expect(
      classifyMessage(
        "Error: Please sign in to view available models. Launch the CLI without arguments to sign in.",
      ),
    ).toBe("unauthenticated");
    expect(
      classifyMessage(
        "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.",
      ),
    ).toBe("unauthenticated");
    expect(
      classifyMessage(
        "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?state=abc",
      ),
    ).toBe("unauthenticated");
  });

  it("retains agy models error, surfaces login in agy_status, and fast-fails dispatch without spawning agy -p", async () => {
    const agy = fakeAgy({ answer: "should not run" });
    const models = new ModelRegistry(async () => {
      throw Object.assign(new Error("Command failed: agy models"), {
        stderr:
          "Fetching available models...\nError: Please sign in to view available models. Launch the CLI without arguments to sign in.\n",
      });
    });
    const delegator = new Delegator(testConfig, models, fullCaps, {
      spawn: agy.spawn,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), testConfig, delegator);
    const delegateHandler = createToolHandler(toolNamed("delegate"), testConfig, delegator);

    const st = asCall(await statusHandler({ detail: "full" }));
    expect(textOf(st)).toContain("login: not signed in");
    expect(textOf(st)).toContain("Please sign in to view available models");
    expect(st.structuredContent).toMatchObject({
      login: { status: "unauthenticated" },
      modelsError: expect.stringContaining("Please sign in to view available models"),
    });

    const res = asCall(await delegateHandler({ prompt: "do work" }));
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      reason: "unauthenticated",
      started: false,
      retryable: false,
    });
    expect(agy.runs).toHaveLength(0);
  });

  it("aborts immediately on interactive OAuth stderr without waiting authStallMs or leaking OAuth URL", async () => {
    let killed = false;
    const err = await runAgy(
      { prompt: "hi", cwd: process.cwd(), timeoutSec: 30 },
      testConfig,
      fullCaps,
      {
        timing: { pollMs: 10, authStallMs: 60_000, graceMs: 50, killGraceMs: 20 },
        spawn: () => {
          let resolveWait!: (v: { code: number | null }) => void;
          const waitP = new Promise<{ code: number | null }>((r) => (resolveWait = r));
          return {
            stdout: () => "",
            stderr: () =>
              "Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?code_challenge=SECRET123\nWaiting for authentication (timeout 60s)...",
            wait: () => waitP,
            kill: () => {
              killed = true;
              resolveWait({ code: null });
            },
          };
        },
      },
    ).catch((e: unknown) => e);

    expect(killed).toBe(true);
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).kind).toBe("unauthenticated");
    expect((err as Error).message).not.toContain("SECRET123");
  });

  it("aborts a warm session turn immediately when stderr prints an interactive OAuth prompt", async () => {
    let killed = false;
    const spawnSession: SpawnSession = () => {
      let exitCb: ((info?: SessionExitInfo) => void) | undefined;
      return {
        write: () => {},
        onData: () => {},
        onExit: (cb) => {
          exitCb = cb;
        },
        stderr: () => "Authentication required. Please visit the URL to log in:\nhttps://example",
        kill: () => {
          killed = true;
          exitCb?.({ exitCode: null });
        },
      };
    };
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession,
      timing: { pollMs: 10, quotaStallMs: 10_000 },
    });
    try {
      await expect(
        warm.turn("conv-oauth", process.cwd(), "hi", { timeoutMs: 30_000 }),
      ).rejects.toMatchObject({ kind: "unauthenticated" });
      expect(killed).toBe(true);
    } finally {
      warm.shutdown();
    }
  });
});

describe("AG-06: identity-verified stale child reaping", () => {
  const makeInterrupted = (over: Partial<RunRecord>): RunRecord => ({
    runId: "run_reap_0001",
    pid: 999_999,
    state: "interrupted",
    tool: "delegate",
    lane: "write",
    priority: "normal",
    cwd: "/repo",
    timeoutSec: 300,
    enqueuedAt: 1_000_000,
    childPid: 4242,
    childPgid: 4242,
    childLogPath: "/tmp/antigravity-mcp-999999-abc/uuid-1.log",
    ...over,
  });

  it("reaps verified orphaned child once and persists cleaned record", () => {
    const store = new MemoryRunStore();
    store.save(makeInterrupted({}));
    const killGroup = vi.fn();
    const onReaped = vi.fn();

    const first = reapStaleChildren(store, {
      now: () => 1_010_000,
      platform: "darwin",
      isAlive: () => true,
      readCmdline: () => "agy --log-file /tmp/antigravity-mcp-999999-abc/uuid-1.log -p task",
      killGroup,
      onReaped,
    });
    expect(first.reaped).toEqual([{ runId: "run_reap_0001", childPid: 4242 }]);
    expect(killGroup).toHaveBeenCalledWith(4242, "SIGTERM");
    expect(killGroup).toHaveBeenCalledWith(4242, "SIGKILL");
    expect(onReaped).toHaveBeenCalledTimes(1);

    // Cleaned record has no childPid/childPgid/childLogPath so a second sweep is a no-op.
    const saved = store.get("run_reap_0001")!;
    expect(saved.childPid).toBeUndefined();
    expect(saved.childLogPath).toBeUndefined();
    expect(saved.note).toContain("Reaped orphaned agy child process");

    killGroup.mockClear();
    const second = reapStaleChildren(store, {
      now: () => 1_020_000,
      platform: "darwin",
      isAlive: () => true,
      readCmdline: () => "agy --log-file /tmp/antigravity-mcp-999999-abc/uuid-1.log -p task",
      killGroup,
    });
    expect(second.reaped).toEqual([]);
    expect(killGroup).not.toHaveBeenCalled();
  });

  it("refuses to kill when PID was recycled by an unrelated process or past timeout window", () => {
    const store = new MemoryRunStore();
    store.save(makeInterrupted({ runId: "run_recycled_1" }));
    store.save(makeInterrupted({ runId: "run_old_1", enqueuedAt: 1000, timeoutSec: 60 }));
    const killGroup = vi.fn();
    const killPid = vi.fn();

    const res = reapStaleChildren(store, {
      now: () => 1_010_000,
      platform: "darwin",
      isAlive: () => true,
      readCmdline: () => "/usr/sbin/postgres -D /var/lib/pg",
      killGroup,
      killPid,
    });
    expect(killGroup).not.toHaveBeenCalled();
    expect(killPid).not.toHaveBeenCalled();
    expect(res.skipped).toEqual(
      expect.arrayContaining([
        { runId: "run_recycled_1", reason: "identity_unverified" },
        { runId: "run_old_1", reason: "past_reap_window" },
      ]),
    );
    expect(store.get("run_recycled_1")?.childPid).toBeUndefined();
  });
});

describe("AG-08: get_run isError for interrupted/cancelled, timeout cause classification, and UpdateMonitor errors", () => {
  it("sets isError: true in get_run for interrupted and cancelled runs", async () => {
    const store = new MemoryRunStore();
    const base: Omit<RunRecord, "runId" | "state"> = {
      pid: process.pid,
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: process.cwd(),
      timeoutSec: 60,
      enqueuedAt: Date.now() - 5000,
      finishedAt: Date.now() - 1000,
    };
    store.save({ ...base, runId: "run_int_0001", state: "interrupted", error: "server exited" });
    store.save({ ...base, runId: "run_can_0001", state: "cancelled", error: "cancelled by user" });
    const { cfg, delegator } = makeDelegator({ runStore: store });
    liveDelegators.push(delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const intRes = asCall(await getHandler({ run_id: "run_int_0001" }));
    expect(intRes.isError).toBe(true);
    expect(intRes.structuredContent).toMatchObject({ complete: false, reason: "interrupted" });

    const canRes = asCall(await getHandler({ run_id: "run_can_0001" }));
    expect(canRes.isError).toBe(true);
    expect(canRes.structuredContent).toMatchObject({ complete: false, reason: "cancelled" });
  });

  it("classifies underlying network/auth cause on timed-out runs while keeping clean timeouts as timedOut", async () => {
    const netTimedOut = fakeAgy({
      stdout: envelopeJson({ response: "partial" }),
      stderr: "dial tcp 10.0.0.1:443: i/o timeout\n[agy] print timeout after 10s",
      exitCode: 0,
    });
    await expect(
      runAgy({ prompt: "x", cwd: process.cwd(), timeoutSec: 10 }, testConfig, fullCaps, {
        spawn: netTimedOut.spawn,
        timing: FAST_TIMING,
      }),
    ).rejects.toMatchObject({ kind: "network", finishedReason: "print_timeout" });

    const cleanTimedOut = fakeAgy({
      stdout: envelopeJson({ response: "partial work" }),
      stderr: "[agy] print timeout after 10s",
      exitCode: 0,
    });
    const ok = await runAgy(
      { prompt: "x", cwd: process.cwd(), timeoutSec: 10 },
      testConfig,
      fullCaps,
      { spawn: cleanTimedOut.spawn, timing: FAST_TIMING },
    );
    expect(ok.timedOut).toBe(true);
    expect(ok.output).toBe("partial work");
  });

  it("classifies underlying network cause when a warm session turn times out", async () => {
    const spawnSession: SpawnSession = () => ({
      write: () => {},
      onData: () => {},
      onExit: () => {},
      stderr: () => "dial tcp 10.0.0.1:443: connection reset by peer",
      kill: () => {},
    });
    const agy = fakeAgy({ answer: "unused" });
    const { cfg, delegator } = makeDelegator({
      cfg: { warmSessions: true },
      spawn: agy.spawn,
      spawnSession,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const followUp = createToolHandler(toolNamed("follow_up"), cfg, delegator);
    const res = asCall(
      await followUp({
        session_id: "sess-warm-net",
        question: "keep going",
        timeout_sec: 1,
      }),
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({ reason: "network" });
  });

  it("records UpdateMonitor errors and unexpected rejections in status and onError", async () => {
    const errors: string[] = [];
    let loads = 0;
    const monitor2 = new UpdateMonitor({
      currentVersion: "2.4.1",
      cooldownHours: 24,
      env: {},
      cache: {
        load: () => {
          if (++loads > 1) throw new Error("unexpected cache crash");
          return null;
        },
        save: () => {},
      } as never,
      onError: (reason) => errors.push(reason),
    });
    monitor2.start();
    await new Promise((r) => setTimeout(r, 30));
    expect(monitor2.status).toEqual({
      state: "error",
      current: "2.4.1",
      reason: "unexpected cache crash",
    });
    expect(errors).toEqual(["unexpected cache crash"]);
    monitor2.stop();
  });
});

describe("FileFaultLog: bounded, redacted, deduplicated diagnostics store", () => {
  it("deduplicates identical entries, redacts secrets, enforces entry bound, and surfaces in agy_status", async () => {
    const dir = tempDir("agy-faults-");
    const file = path.join(dir, "faults.jsonl");
    let clock = 1000;
    const log = new FileFaultLog(file, { now: () => (clock += 100) });

    expect(
      log.record({
        category: "unauthenticated",
        component: "runner",
        version: "2.4.1",
        summary: "failed with key sk-ant-api03-1234567890abcdefghij1234567890",
        code: "unauthenticated",
      }),
    ).toBe(true);
    expect(
      log.record({
        category: "unauthenticated",
        component: "runner",
        version: "2.4.1",
        summary: "failed with key sk-ant-api03-1234567890abcdefghij1234567890",
        code: "unauthenticated",
      }),
    ).toBe(true);

    const recent = log.recent(10);
    expect(recent).toHaveLength(1);
    expect(recent[0]!.count).toBe(2);
    expect(recent[0]!.summary).not.toContain("sk-ant-api03");

    const { cfg, delegator } = makeDelegator({ faultLog: log });
    liveDelegators.push(delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator, {
      faultLog: log,
    });
    const st = asCall(await statusHandler({ detail: "full" }));
    expect(textOf(st)).toContain("recent bridge diagnostics:");
    expect(textOf(st)).toContain("[unauthenticated/runner]");
    expect(textOf(st)).toContain("(x2)");
  });
});

describe("AG-09 (RUN-4): recycled server PID heals stale running records via process start token", () => {
  it("parses Linux /proc/<pid>/stat safely even when comm contains spaces and parentheses", () => {
    const stat =
      "4242 (node (worker 1)) S 1 4242 4242 0 -1 4194304 10 0 0 0 1 0 0 0 20 0 1 0 9876543 12345 100";
    expect(parseLinuxProcStatStart(stat)).toBe("linux:9876543");
    expect(parseLinuxProcStatStart("malformed")).toBeUndefined();
  });

  it("handles linux, posix, and win32 lookups with fail-safe undefined on errors", () => {
    expect(
      readProcessStartToken(555, {
        platform: "linux",
        readProcStat: () => "555 (agy) S 1 555 555 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 123456 0 0",
      }),
    ).toBe("linux:123456");
    expect(
      readProcessStartToken(555, {
        platform: "linux",
        readProcStat: () => {
          throw Object.assign(new Error("no proc"), { code: "ENOENT" });
        },
      }),
    ).toBe("gone");
    expect(
      readProcessStartToken(555, {
        platform: "linux",
        readProcStat: () => {
          throw Object.assign(new Error("denied"), { code: "EPERM" });
        },
      }),
    ).toBeUndefined();
    expect(
      readProcessStartToken(555, {
        platform: "darwin",
        execPs: () => ({ status: 0, stdout: "Wed Dec  9 18:00:00 2026\n", stderr: "" }),
      }),
    ).toBe("posix:Wed Dec 9 18:00:00 2026");
    expect(
      readProcessStartToken(555, {
        platform: "darwin",
        execPs: () => ({ status: 1, stdout: "", stderr: "" }),
      }),
    ).toBe("gone");
    expect(
      readProcessStartToken(555, {
        platform: "win32",
        execWinStart: () => ({ status: 0, stdout: "133700000000000000\r\n", stderr: "" }),
      }),
    ).toBe("win32:133700000000000000");
    expect(
      readProcessStartToken(555, {
        platform: "win32",
        execWinStart: () => ({
          status: 1,
          stdout: "",
          stderr: "Get-Process : Cannot find a process with the process identifier 555.",
        }),
      }),
    ).toBe("gone");
  });

  it.skipIf(!(process.ppid > 0))(
    "heals a running record whose owning server PID now belongs to a different live process, while keeping matching live owners running",
    () => {
      const dir = tempDir("agy-ag09-");
      const livePpidToken = readProcessStartToken(process.ppid);
      expect(typeof livePpidToken).toBe("string");
      expect(currentProcessStartToken()).toBeTruthy();

      const store = new FileRunStore(dir);
      const base = {
        tool: "delegate",
        lane: "write" as const,
        priority: "normal" as const,
        cwd: process.cwd(),
        timeoutSec: 300,
        enqueuedAt: Date.now() - 1000,
        state: "running" as const,
      };
      // Crashed server record whose PID now belongs to process.ppid (different start time).
      store.save({
        ...base,
        runId: "run_ag09_recycled",
        pid: process.ppid,
        bootId: "crashed-server",
        pidStart: "posix:Thu Jan 1 00:00:00 1970",
      });
      // Genuine live foreign server record whose pidStart matches process.ppid.
      store.save({
        ...base,
        runId: "run_ag09_live",
        pid: process.ppid,
        bootId: "live-other-server",
        pidStart: livePpidToken as string,
      });

      const healed = store.get("run_ag09_recycled")!;
      expect(healed.state).toBe("interrupted");
      expect(healed.error).toContain("PID was recycled");
      expect(store.get("run_ag09_live")!.state).toBe("running");

      // Also verify list() heals and caches PID lookups across multiple records.
      const lookups = vi.fn(() => "posix:different-live-process");
      const cachedStore = new FileRunStore(dir, { readProcessStart: lookups });
      const listed = cachedStore.list(10);
      expect(listed.find((r) => r.runId === "run_ag09_recycled")?.state).toBe("interrupted");
      expect(lookups).toHaveBeenCalledTimes(1);
    },
  );
});

describe("issue #148: exact report fixture", () => {
  // The maintainer triage on #148 asked for the issue's own evidence here;
  // the rest of the #148 cases live in test/issue-148-login-status.test.ts.
  it("reports unknown login with conditional guidance on the exact issue fixture (models listed, quota timed out, upstream unauthenticated x2)", async () => {
    const agy = fakeAgy({ stdout: "", stderr: "error: authentication failed", exitCode: 1 });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      listing: async () => LISTING,
      accountQuota: async () => ({
        available: false,
        reason: "Command timed out after 15000ms: agy usage",
      }),
    });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    // Two consecutive run authentication failures trip the upstream breaker to failures=2.
    expect(asCall(await delegateHandler({ prompt: "run 1" })).isError).toBe(true);
    expect(asCall(await delegateHandler({ prompt: "run 2" })).isError).toBe(true);
    expect(delegator.status().upstream).toMatchObject({ kind: "unauthenticated", failures: 2 });

    const res = asCall(await statusHandler({ detail: "full" }));
    const structured = AGY_STATUS_OUTPUT_SCHEMA.parse(res.structuredContent);
    const text = textOf(res);

    expect(structured.models?.length).toBeGreaterThan(0);
    expect(structured.quota).toEqual({
      available: false,
      reason: "Command timed out after 15000ms: agy usage",
    });
    expect(structured.upstream).toMatchObject({ kind: "unauthenticated", failures: 2 });
    expect(structured.login).toEqual({
      status: "unknown",
      reason: "Models are available, but the last 2 runs failed authentication.",
    });

    expect(text).toContain(
      "login: unknown (Models are available, but the last 2 runs failed authentication.)",
    );
    expect(text).toContain("Check sign-in in the same host.");
    expect(text).toContain(
      "If already signed in, compare the CLI version and connectivity in the host and terminal.",
    );
    expect(text).not.toContain("(run agy to sign in)");
    expect(text).not.toContain("login: not signed in");
  });
});
