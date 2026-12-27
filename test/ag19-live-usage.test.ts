// AG-19: live token/step counts on RunRecord (`get_run`, `list_runs`, `agy_status`)
// and `cacheReadTokens` tracking + `max_cache_read_tokens` enforcement.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { budgetReached } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, makeDelegator, testConfig, toolNamed } from "./support.js";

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
  finish(code?: number): void;
}

function controlledSpawn(): { spawn: SpawnAgy; nextChild: () => Promise<ControlledChild> } {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  const spawn: SpawnAgy = () => {
    let stdout = "";
    const stderr = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((resolve) => {
      resolveWait = resolve;
    });
    const finish = (code: number | null) => {
      if (!done) {
        done = true;
        resolveWait({ code });
      }
    };
    const proc: AgyProcess = {
      pid: 4242,
      stdout: () => stdout,
      stderr: () => stderr,
      wait: () => waitPromise,
      kill: () => finish(1),
    };
    const ctrl: ControlledChild = {
      emitStdout(line: string) {
        stdout += line;
      },
      finish(code = 0) {
        finish(code);
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((resolve) => waiters.push(resolve)),
  };
}

function stepEvent(opts: {
  index: number;
  text?: string;
  total: number;
  cacheRead: number;
}): string {
  return `${JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: opts.index,
      state: "running",
      step_type: "agent_response",
      text_delta: opts.text ?? "",
      usage: {
        input_tokens: Math.floor(opts.total * 0.7),
        output_tokens: opts.total - Math.floor(opts.total * 0.7),
        thinking_tokens: 0,
        cache_read_tokens: opts.cacheRead,
        total_tokens: opts.total,
      },
    },
  })}\n`;
}

function resultEvent(opts: {
  response: string;
  total: number;
  cacheRead: number;
  numTurns?: number;
  conversationId?: string;
}): string {
  return `${JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      conversation_id: opts.conversationId ?? "sess-ag19",
      response: opts.response,
      num_turns: opts.numTurns ?? 2,
      duration_seconds: 1.5,
      usage: {
        input_tokens: Math.floor(opts.total * 0.7),
        output_tokens: opts.total - Math.floor(opts.total * 0.7),
        thinking_tokens: 0,
        cache_read_tokens: opts.cacheRead,
        total_tokens: opts.total,
      },
    },
  })}\n`;
}

describe("AG-19: live usage/steps on RunRecord and cache-read budget cap", () => {
  it("surfaces live tokens, cacheReadTokens, and steps on get_run, list_runs, and agy_status while running", async () => {
    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const listRuns = createToolHandler(toolNamed("list_runs"), cfg, delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    const dispatched = await delegate({
      prompt: "long work",
      cwd: process.cwd(),
      background: true,
    });
    const runId = runIdOf(textOf(dispatched));
    expect(runId).toBeDefined();

    const child = await ctrl.nextChild();
    child.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-ag19" })}\n`);
    child.emitStdout(
      stepEvent({ index: 1, text: "working on step 1...", total: 12_500, cacheRead: 2_400_000 }),
    );
    child.emitStdout(
      stepEvent({ index: 2, text: " still going", total: 25_000, cacheRead: 5_600_000 }),
    );

    // Wait for the fast runner poll tick to drain stream-json progress.
    await new Promise((r) => setTimeout(r, 80));

    // 1. Single get_run shows accumulated live tokens, cache read, and steps (without duplicate `last step:`).
    const liveGet = await getRun({ run_id: runId });
    const liveGetText = textOf(liveGet);
    expect(liveGetText).toContain("state: running");
    expect(liveGetText).toContain("steps: 2");
    expect(liveGetText).not.toContain("last step:");
    expect(liveGetText).toContain("tokens: 37500 (live)");
    expect(liveGetText).toContain("cache read: 8000000 (live)");
    expect(liveGetText).toContain("--- agy partial output begins;");
    expect(liveGetText).toContain("--- agy partial output ends ---");

    // 2. wait_any get_run(run_ids) carries structured live usage and live_steps.
    const anyRes = asCall(await getRun({ run_ids: [runId!], wait_sec: 0 }));
    const anyText = textOf(anyRes);
    expect(anyText).toContain("steps=2");
    expect(anyText).toContain("tokens=37500~");
    expect(anyText).toContain("cache=8.0M");
    const sc = anyRes.structuredContent as { runs: Array<Record<string, unknown>> };
    expect(sc.runs[0]?.live_steps).toBe(2);
    expect(sc.runs[0]?.usage).toMatchObject({
      totalTokens: 37_500,
      cacheReadTokens: 8_000_000,
    });

    // 3. list_runs includes live steps, tokens, and cache reads.
    const listText = textOf(await listRuns({ state: "active" }));
    expect(listText).toContain("steps=2");
    expect(listText).toContain("tokens=37500~");
    expect(listText).toContain("cache=8.0M");

    // 4. agy_status compact & full show live cacheReadTokens and steps.
    const compactStatus = asCall(await status({ compact: true }));
    expect(textOf(compactStatus)).toContain("8.0M cache");
    const compactStructured = compactStatus.structuredContent as {
      activeRuns: Array<{ usage?: { cacheReadTokens: number; totalTokens: number } }>;
    };
    expect(compactStructured.activeRuns[0]?.usage).toMatchObject({
      totalTokens: 37_500,
      cacheReadTokens: 8_000_000,
    });

    const fullStatus = textOf(await status({ compact: false }));
    expect(fullStatus).toContain("2 step(s)");
    expect(fullStatus).toContain("37500 tok");
    expect(fullStatus).toContain("8.0M cache");

    // 5. Complete the run: liveUsage/liveSteps clear and final usage + turns appear.
    child.emitStdout(
      resultEvent({ response: "done", total: 31_000, cacheRead: 7_200_000, numTurns: 3 }),
    );
    child.finish(0);

    const finished = await getRun({ run_id: runId, wait_sec: 5 });
    const finishedText = textOf(finished);
    expect(finishedText).toContain("state: completed");
    expect(finishedText).toContain("turns: 3");
    expect(finishedText).toContain("tokens: 31000");
    expect(finishedText).not.toContain("(live)");
    expect(finishedText).toContain("cache read: 7200000");

    const saved = store.get(runId!);
    expect(saved?.liveUsage).toBeUndefined();
    expect(saved?.liveSteps).toBeUndefined();
    expect(saved?.usage?.cacheReadTokens).toBe(7_200_000);
    expect(saved?.numTurns).toBe(3);
  });

  it("enforces max_cache_read_tokens mid-stream even when total_tokens stays below max_tokens", async () => {
    const agy = fakeAgy(() => ({
      stdout:
        `${JSON.stringify({ event: "init", conversation_id: "sess-cache-cap" })}\n` +
        stepEvent({ index: 1, text: "partial before cap", total: 500, cacheRead: 15_000_000 }),
      neverExit: true,
    }));
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = await delegate({
      prompt: "cached loop",
      cwd: process.cwd(),
      max_tokens: 1_000_000,
      max_cache_read_tokens: 10_000_000,
    });

    expect(asCall(res).isError).toBe(true);
    const txt = textOf(res);
    expect(txt).toContain("Per-call cached-read budget exceeded");
    expect(txt).toContain("15000000 >= 10000000");
    expect(txt).toContain("sess-cache-cap");
    expect(txt).toContain("partial before cap");

    const rec = store.list(5)[0]!;
    expect(rec.state).toBe("failed");
    expect(rec.finishedReason).toBe("token_budget_exceeded");
    expect(rec.usage?.cacheReadTokens).toBe(15_000_000);
    expect(rec.liveUsage).toBeUndefined();
  });

  it("reads AGY_MAX_CACHE_READ_TOKENS_PER_RUN from env and applies it as default ceiling", async () => {
    const loaded = loadConfig({ AGY_MAX_CACHE_READ_TOKENS_PER_RUN: "25000000" });
    expect(loaded.maxCacheReadTokensPerRun).toBe(25_000_000);

    const agy = fakeAgy(() => ({
      stdout:
        `${JSON.stringify({ event: "init", conversation_id: "sess-env-cap" })}\n` +
        stepEvent({ index: 1, text: "partial env cap", total: 400, cacheRead: 30_000_000 }),
      neverExit: true,
    }));
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { ...testConfig, maxCacheReadTokensPerRun: 25_000_000 },
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = await delegate({ prompt: "env cap test", cwd: process.cwd() });
    expect(asCall(res).isError).toBe(true);
    expect(textOf(res)).toContain("Per-call cached-read budget exceeded");
  });

  it("shares max_cache_read_tokens across steer turns and drops steers once exhausted", async () => {
    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const dispatched = await delegate({
      prompt: "turn 1",
      cwd: process.cwd(),
      background: true,
      max_cache_read_tokens: 1_000_000,
    });
    const runId = runIdOf(textOf(dispatched))!;
    const child = await ctrl.nextChild();
    child.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-steer-cache" })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    // Queue a steer while turn 1 is active; turn 1 then finishes having spent >= ceiling.
    await steer({ run_id: runId, message: "keep going" });
    child.emitStdout(
      resultEvent({
        response: "turn 1 done",
        total: 1000,
        cacheRead: 1_200_000,
        conversationId: "sess-steer-cache",
      }),
    );
    child.finish(0);

    const done = await getRun({ run_id: runId, wait_sec: 5 });
    const txt = textOf(done);
    expect(txt).toContain("STEERING NOT APPLIED");
    expect(txt).toContain("cached-read budget is spent");
  });

  it("budgetReached identifies total-token vs cache-read breaches accurately", () => {
    const u = {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 0,
      cacheReadTokens: 50_000,
      totalTokens: 150,
    };
    expect(budgetReached({ maxTokens: 200, maxCacheReadTokens: 100_000 }, u)).toBeUndefined();
    expect(budgetReached({ maxTokens: 150, maxCacheReadTokens: 100_000 }, u)).toBe("tokens");
    expect(budgetReached({ maxTokens: 200, maxCacheReadTokens: 50_000 }, u)).toBe("cache_read");
  });
});
