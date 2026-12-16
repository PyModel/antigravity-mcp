import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { renderStatus } from "../src/render.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { renderLiveStatus } from "../src/status-view.js";
import { GET_RUN_SCHEMA, ROUTING_ARGS } from "../src/tools.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const liveDelegators: Delegator[] = [];
afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
});

const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;
const textOf = (r: ToolResponse): string => {
  const first = asCall(r).content[0];
  return first && first.type === "text" ? first.text : "";
};

describe("I7: duration excludes queue wait across delegation, live status, and recent runs", () => {
  it("reports execution-only durationMs excluding queue wait time", async () => {
    let clock = 1_000_000;
    let releaseBlocker!: () => void;
    const blockerHold = new Promise<void>((r) => (releaseBlocker = r));
    let blockerStarted!: () => void;
    const isBlockerStarted = new Promise<void>((r) => (blockerStarted = r));

    let calls = 0;
    const agy = fakeAgy(() => {
      calls++;
      if (calls === 1) {
        blockerStarted();
        return { answer: "blocker", hold: blockerHold };
      }
      clock += 4_000; // 4s execution time
      return { answer: "second" };
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 1 },
      now: () => clock,
    });
    liveDelegators.push(delegator);

    const first = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "first" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    await isBlockerStarted;

    // Second run is queued at t=1_000_000, waits 120s in queue before running for 4s.
    const second = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "second" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    while (delegator.status().queued === 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
    clock += 120_000;
    releaseBlocker();
    await first;
    const res = await second;

    expect(res.durationMs).toBe(4_000);
  });

  it("formats queued-then-cancelled recent runs as queued (not started) and splits live status timing", () => {
    const now = Date.now();
    const store = new MemoryRunStore();
    const cancelledWhileQueued: RunRecord = {
      runId: "run_queuedcancel1",
      pid: process.pid,
      state: "cancelled",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 600,
      enqueuedAt: now - 2_500_000,
      finishedAt: now,
    };
    store.save(cancelledWhileQueued);
    const { delegator } = makeDelegator({ runStore: store });
    liveDelegators.push(delegator);

    const statusText = renderStatus(delegator.status(), [], "n0nce1", "2.5.0", "2025-11-25");
    expect(statusText).toContain("queued=2500s (not started)");

    const liveText = renderLiveStatus(
      "2.5.0",
      delegator.status(),
      [
        {
          runId: "run_live_q",
          tool: "delegate",
          mode: "plan",
          warm: false,
          state: "queued",
          startedAt: now - 90_000,
          updatedAt: now,
          stepIndex: 0,
          stepType: "queued",
          tokens: 0,
          preview: "",
        },
        {
          runId: "run_live_r",
          tool: "delegate",
          mode: "plan",
          warm: false,
          state: "running",
          startedAt: now - 90_000,
          runningAt: now - 5_000,
          updatedAt: now,
          stepIndex: 1,
          stepType: "thinking",
          tokens: 10,
          preview: "",
        },
      ],
      "n0nce1",
    );
    expect(liveText).toContain("queued 90s");
    expect(liveText).toContain("run 5s");
  });
});

describe("I8: delegate_many caps aggregate output and parent run_id resolves via get_run", () => {
  it("caps multi-leg output within maxOutputChars and points clipped legs to get_run", async () => {
    const agy = fakeAgy((args) => {
      const joined = args.join(" ");
      const tag = joined.includes("task one") ? "A" : joined.includes("task two") ? "B" : "C";
      return { answer: tag.repeat(4_000) };
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      cfg: { maxOutputChars: 5_000, maxConcurrency: 4 },
    });
    liveDelegators.push(delegator);

    const fanout = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const out = textOf(
      await fanout({
        tasks: ["task one", "task two", "task three"],
        cwd: "/repo",
      }),
    );
    expect(out.length).toBeLessThanOrEqual(5_000);
    expect(out).toContain("clipped for fan-out budget");
    expect(out).toContain("get_run");

    const parentId = /\brun:\s*(run_\S+)/.exec(out)?.[1];
    expect(parentId).toBeDefined();
    const rec = (await delegator.getRun(parentId!)).record;
    expect(rec.output?.length ?? 0).toBeLessThanOrEqual(5_000);
    const fetched = textOf(await getRun({ run_id: parentId! }));
    expect(fetched).toContain("state: completed");
    expect(fetched.length).toBeLessThanOrEqual(6_000);
  });
});

describe("I5: get_run makes poll-timeout vs run-completion unmistakable", () => {
  it("prints a STILL RUNNING banner when wait_sec elapses on an active run", async () => {
    let release!: () => void;
    let started!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const isStarted = new Promise<void>((r) => (started = r));
    const agy = fakeAgy(() => {
      started();
      return { answer: "done", hold };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const startOut = textOf(await delegate({ prompt: "slow", cwd: "/repo", background: true }));
    const runId = /run:\s*(run_\S+)/.exec(startOut)![1]!;
    await isStarted;

    const polled = textOf(await getRun({ run_id: runId, wait_sec: 1 }));
    expect(polled).toContain("STILL RUNNING");
    expect(polled).toContain("NOT finished");
    expect(GET_RUN_SCHEMA.shape.wait_sec.description).toMatch(/120/);

    release();
    await getRun({ run_id: runId, wait_sec: 5 });
  });
});

describe("I6: agy_status defaults recent_runs to a compact count", () => {
  it("returns at most 5 recentRuns by default while still honoring explicit recent_runs=25 and 0", async () => {
    const agy = fakeAgy({ answer: "ok" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    for (let i = 0; i < 8; i++) {
      await delegate({ prompt: `job ${i}`, cwd: "/repo" });
    }

    const defaultLive = asCall(await status({ detail: "live" })).structuredContent as {
      recentRuns: unknown[];
    };
    expect(defaultLive.recentRuns).toHaveLength(5);

    const fullHistory = asCall(await status({ detail: "live", recent_runs: 25 }))
      .structuredContent as { recentRuns: unknown[] };
    expect(fullHistory.recentRuns).toHaveLength(8);

    const zeroHistory = asCall(await status({ detail: "live", recent_runs: 0 }))
      .structuredContent as { recentRuns: unknown[] };
    expect(zeroHistory.recentRuns).toHaveLength(0);
  });
});

describe("I13/I15: idempotency_key skips not_started failures and rejects mismatched task collisions", () => {
  it("allows retrying the same idempotency_key after a not_started failure", async () => {
    const store = new MemoryRunStore();
    store.save({
      runId: "run_notstarted01",
      pid: process.pid,
      state: "failed",
      failureKind: "unauthenticated",
      finishedReason: "not_started",
      tool: "delegate",
      lane: "read",
      priority: "high",
      cwd: "/repo",
      idempotencyKey: "lane-retry-key",
      timeoutSec: 60,
      enqueuedAt: Date.now() - 10_000,
      finishedAt: Date.now() - 9_000,
      error: "Not signed in",
    });
    const agy = fakeAgy({ answer: "succeeded after sign-in" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = asCall(
      await delegate({ prompt: "do task", cwd: "/repo", idempotency_key: "lane-retry-key" }),
    );
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("succeeded after sign-in");
    expect(agy.runs).toHaveLength(1);
  });

  it("rejects reusing an idempotency_key for a different task instead of returning wrong output", async () => {
    const agy = fakeAgy({ answer: "answer for task A" });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const first = asCall(
      await delegate({ prompt: "task A", cwd: "/repo", idempotency_key: "shared-key-1" }),
    );
    expect(textOf(first)).toContain("answer for task A");

    // Same key, DIFFERENT prompt: must fail loudly, not silently return task A's answer.
    const mismatch = asCall(
      await delegate({ prompt: "task B", cwd: "/repo", idempotency_key: "shared-key-1" }),
    );
    expect(mismatch.isError).toBe(true);
    expect(textOf(mismatch)).toMatch(/idempotency_key.*different arguments/i);
    expect(textOf(mismatch)).not.toContain("answer for task A");
    expect(agy.runs).toHaveLength(1);

    // Same key, SAME prompt: still deduplicates cleanly.
    const replay = asCall(
      await delegate({ prompt: "task A", cwd: "/repo", idempotency_key: "shared-key-1" }),
    );
    expect(replay.isError).toBeUndefined();
    expect(textOf(replay)).toContain("answer for task A");
  });

  it("allows valid delegate_many retries when only transport flags differ, and rejects task mismatch", async () => {
    const agy = fakeAgy({ answer: "leg result" });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const fanout = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const first = asCall(
      await fanout({
        tasks: ["check alpha", "check beta"],
        cwd: "/repo",
        idempotency_key: "fanout-key-1",
        wait_sec: 10,
        client_ref: "ref_1",
      }),
    );
    expect(first.isError).toBeUndefined();

    // Same tasks with different transport flags (wait_sec/client_ref): must deduplicate, not fail.
    const retry = asCall(
      await fanout({
        tasks: ["check alpha", "check beta"],
        cwd: "/repo",
        idempotency_key: "fanout-key-1",
        wait_sec: 30,
        client_ref: "ref_2",
      }),
    );
    expect(retry.isError).toBeUndefined();
    expect(agy.runs).toHaveLength(2);

    // Same key with DIFFERENT tasks: must reject collision.
    const mismatch = asCall(
      await fanout({
        tasks: ["check gamma", "check delta"],
        cwd: "/repo",
        idempotency_key: "fanout-key-1",
      }),
    );
    expect(mismatch.isError).toBe(true);
    expect(textOf(mismatch)).toMatch(/idempotency_key.*different arguments/i);
  });

  it("clarifies background tool description about daemon survival and AGY_DAEMON=off exit (L1 / AG-21)", () => {
    expect(ROUTING_ARGS.shape.background.description).toMatch(/survive client disconnects/i);
    expect(ROUTING_ARGS.shape.background.description).toMatch(/AGY_DAEMON=off/i);
  });
});
