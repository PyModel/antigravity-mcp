// AG-25: run dependencies (`after`), host-load admission gate (`AGY_MAX_HOST_LOAD`),
// opt-in mid-run idle/stall watchdog (`idle_timeout_sec` / `AGY_IDLE_STALL_SEC`),
// and preflight + burn-rate / budget-runway forecast in `agy_status`.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { computeBurnRate } from "../src/bridge-spend.js";
import { ConfigError, loadConfig } from "../src/config.js";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { MemoryRunStore, PROCESS_BOOT_ID, type RunRecord } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

interface ControlledChild {
  emitStdout(line: string): void;
  finish(opts?: { code?: number; response?: string; error?: string }): void;
}

function controlledSpawn(): {
  spawn: SpawnAgy;
  spawnedCount: () => number;
  nextChild: () => Promise<ControlledChild>;
} {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  let count = 0;
  const spawn: SpawnAgy = () => {
    count++;
    let stdout = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((r) => {
      resolveWait = r;
    });
    const proc: AgyProcess = {
      pid: 8100 + count,
      stdout: () => stdout,
      stderr: () => "",
      wait: () => waitPromise,
      kill: () => {
        if (!done) {
          done = true;
          resolveWait({ code: 143 });
        }
      },
    };
    const ctrl: ControlledChild = {
      emitStdout(line: string) {
        stdout += line;
      },
      finish(opts = {}) {
        if (opts.error) {
          stdout += `${JSON.stringify({
            event: "result",
            result: {
              status: "ERROR",
              error: opts.error,
              response: opts.response ?? "",
              num_turns: 1,
              duration_seconds: 0.1,
            },
          })}\n`;
        } else if (opts.response !== undefined) {
          stdout += `${JSON.stringify({
            event: "result",
            result: {
              status: "SUCCESS",
              conversation_id: `sess-${count}`,
              response: opts.response,
              num_turns: 1,
              duration_seconds: 0.1,
              usage: {
                input_tokens: 50,
                output_tokens: 50,
                thinking_tokens: 0,
                cache_read_tokens: 1000,
                total_tokens: 100,
              },
            },
          })}\n`;
        }
        if (!done) {
          done = true;
          resolveWait({ code: opts.code ?? (opts.error ? 1 : 0) });
        }
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    spawnedCount: () => count,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((resolve) => waiters.push(resolve)),
  };
}

describe("AG-25: run dependencies (after), host-load gate, idle stall watchdog, and burn-rate forecast", () => {
  it("gates dependent run on `after: [run_id]` until completed, showing dependency blocker, and fails fast if a dependency fails", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      timing: FAST_TIMING,
      gatePollMs: 25,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // Unknown dependency fails immediately before creating a run.
    const badDep = asCall(
      await delegate({ prompt: "bad", cwd: process.cwd(), after: ["run_unknown_1234"] }),
    );
    expect(badDep.isError).toBe(true);
    expect(textOf(badDep)).toContain('Unknown dependency run_id "run_unknown_1234"');

    // Run 1 starts; Run 2 depends on Run 1.
    const d1 = await delegate({ prompt: "step 1", cwd: process.cwd(), background: true });
    const run1 = runIdOf(textOf(d1))!;
    const child1 = await ctrl.nextChild();

    const d2 = await delegate({
      prompt: "step 2",
      cwd: process.cwd(),
      after: [run1],
      background: true,
    });
    const run2 = runIdOf(textOf(d2))!;
    await new Promise((r) => setTimeout(r, 40));

    // Run 2 must not have spawned yet and must show its dependency blocker.
    expect(ctrl.spawnedCount()).toBe(1);
    const waitView = textOf(await getRun({ run_id: run2 }));
    expect(waitView).toContain("state: queued");
    expect(waitView).toContain(`waiting on dependency: ${run1}`);

    // Complete Run 1 -> Run 2 starts automatically and completes.
    child1.finish({ response: "step 1 ok" });
    const child2 = await ctrl.nextChild();
    child2.finish({ response: "step 2 ok" });

    const done2 = await getRun({ run_id: run2, wait_sec: 5 });
    expect(textOf(done2)).toContain("state: completed");
    expect(textOf(done2)).toContain("step 2 ok");

    // Failed dependency causes dependent run to fail fast (`not_started`) without spawning.
    const d3 = await delegate({ prompt: "step 3", cwd: process.cwd(), background: true });
    const run3 = runIdOf(textOf(d3))!;
    const child3 = await ctrl.nextChild();
    const d4 = await delegate({
      prompt: "step 4",
      cwd: process.cwd(),
      after: [run3],
      background: true,
    });
    const run4 = runIdOf(textOf(d4))!;

    child3.finish({ error: "build failed" });
    const done4 = await getRun({ run_id: run4, wait_sec: 5 });
    expect(asCall(done4).isError).toBe(true);
    expect(textOf(done4)).toContain("finished reason: not_started");
    expect(textOf(done4)).toContain(`Dependency run "${run3}" ended with state "failed"`);
    expect(ctrl.spawnedCount()).toBe(3); // run4 never spawned
  });

  it("pauses admission when host load >= AGY_MAX_HOST_LOAD and admits once load drops", async () => {
    expect(loadConfig({ AGY_MAX_HOST_LOAD: "18.5" }).maxHostLoad).toBe(18.5);
    expect(() => loadConfig({ AGY_MAX_HOST_LOAD: "0" })).toThrow(ConfigError);

    let currentLoad = 32.4;
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxHostLoad: 18 },
      readLoadAvg: () => currentLoad,
      gatePollMs: 25,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const dispatched = await delegate({
      prompt: "heavy lane",
      cwd: process.cwd(),
      background: true,
    });
    const runId = runIdOf(textOf(dispatched))!;
    await new Promise((r) => setTimeout(r, 50));

    expect(ctrl.spawnedCount()).toBe(0);
    expect(textOf(await getRun({ run_id: runId }))).toContain(
      "waiting on host load: 32.40 >= 18 (AGY_MAX_HOST_LOAD)",
    );

    // Drop host load below threshold -> run spawns immediately.
    currentLoad = 12.1;
    const child = await ctrl.nextChild();
    child.finish({ response: "ran after load dropped" });

    const done = await getRun({ run_id: runId, wait_sec: 5 });
    expect(textOf(done)).toContain("state: completed");
    expect(textOf(done)).toContain("ran after load dropped");
  });

  it("stops a silent mid-run stall when idle_timeout_sec / AGY_IDLE_STALL_SEC expires, preserving partial output and session_id", async () => {
    expect(loadConfig({ AGY_IDLE_STALL_SEC: "300" }).idleStallSec).toBe(300);

    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: { ...FAST_TIMING, idleStallMs: 90 },
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const pending = delegate({
      prompt: "stall test",
      cwd: process.cwd(),
      idle_timeout_sec: 60,
    });
    const child = await ctrl.nextChild();
    child.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-stalled" })}\n`);
    child.emitStdout(
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "PARTIAL_BEFORE_STALL",
        },
      })}\n`,
    );
    // Emit nothing further; idleStallMs (90ms) triggers clean stop.

    const res = asCall(await pending);
    expect(res.isError).toBe(true);
    const txt = textOf(res);
    expect(txt).toContain("Run stalled with no stdout, stderr, or log activity");
    expect(txt).toContain("sess-stalled");
    expect(txt).toContain("PARTIAL_BEFORE_STALL");

    const rec = store.list(5)[0]!;
    expect(rec.finishedReason).toBe("idle_stall");
    expect(rec.sessionId).toBe("sess-stalled");
  });

  it("reports preflight readiness, burn rate, and budget runway in agy_status", async () => {
    const now = Date.now();
    const store = new MemoryRunStore();
    const sample: RunRecord = {
      runId: "run_burn_1",
      pid: process.pid,
      bootId: PROCESS_BOOT_ID,
      state: "completed",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: process.cwd(),
      timeoutSec: 3600,
      enqueuedAt: now - 600_000,
      startedAt: now - 590_000,
      finishedAt: now - 300_000,
      usage: {
        inputTokens: 150_000,
        outputTokens: 50_000,
        thinkingTokens: 0,
        cacheReadTokens: 4_000_000,
        totalTokens: 200_000,
      },
      usageKnown: true,
    };
    store.save(sample);

    const burn = computeBurnRate([sample], now, { spent: 200_000, budgetTokens: 1_000_000 });
    expect(burn).toEqual({
      windowHours: 1,
      runs: 1,
      tokensPerHour: 200_000,
      cacheReadPerHour: 4_000_000,
      budgetRunwayHours: 4,
    });

    const { cfg, delegator } = makeDelegator({
      cfg: { ...testConfig, budgetTokens: 1_000_000, maxHostLoad: 24 },
      runStore: store,
    });
    live.push(delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    const full = asCall(await status({ detail: "full" }));
    const txt = textOf(full);
    expect(txt).toContain("preflight: ready");
    expect(txt).toContain("max_host_load=24 (AGY_MAX_HOST_LOAD)");
    expect(txt).toContain("burn rate (last 1h, 1 run(s)): 200000 tok/hr, 4000000 cache read/hr");
    expect(txt).toContain("budget runway: ~5h");
    const sc = full.structuredContent as {
      spend: { burnRate?: { tokensPerHour: number; cacheReadPerHour: number } };
    };
    expect(sc.spend.burnRate).toMatchObject({
      tokensPerHour: 200_000,
      cacheReadPerHour: 4_000_000,
    });
  });
});
