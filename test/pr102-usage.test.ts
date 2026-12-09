import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import type { Delegation } from "../src/delegation-types.js";
import { AgyFailure } from "../src/failure.js";
import { completedFromRunRecord } from "../src/live-runs.js";
import { ModelRegistry } from "../src/models.js";
import { renderFanout, structuredOfRecord } from "../src/render.js";
import type { RunRecord } from "../src/run-store.js";
import { runAgy } from "../src/runner.js";
import { WarmSessions, type SessionProcess } from "../src/warm.js";
import { fakeAgy, FAST_TIMING, fullCaps, LISTING, testConfig, toolNamed } from "./support.js";

const PARTIAL_USAGE = {
  input_tokens: 100,
  output_tokens: 50,
  thinking_tokens: 0,
  cache_read_tokens: 0,
  total_tokens: 150,
};

const line = (o: unknown) => `${JSON.stringify(o)}\n`;
const step = (text: string, usage?: unknown) =>
  line({
    event: "step_update",
    step_update: {
      step_index: 1,
      state: "DONE",
      step_type: "agent_response",
      text_delta: text,
      ...(usage ? { usage } : {}),
    },
  });

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

function record(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_pr102_usage",
    pid: process.pid,
    state: "failed",
    tool: "delegate",
    lane: "read",
    priority: "high",
    cwd: "/repo",
    timeoutSec: 60,
    enqueuedAt: 1_000,
    finishedAt: 2_000,
    ...over,
  };
}

describe("PR #102 review: usage accounting", () => {
  it("m23: a result without usage keeps the streamed counters, still unknown", async () => {
    const stdout =
      line({ event: "init", conversation_id: "conv-u" }) +
      step("answer", PARTIAL_USAGE) +
      line({
        event: "result",
        result: { conversation_id: "conv-u", status: "SUCCESS", response: "answer", num_turns: 1 },
      });
    const agy = fakeAgy({ stdout });
    const r = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, onProgress: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    );
    expect(r.usage.totalTokens).toBe(150);
    expect(r.usageKnown).toBe(false);
  });

  it("M11: a warm turn that times out never reports its streamed usage as known", async () => {
    let emit: (s: string) => void = () => {};
    let markWritten!: () => void;
    const written = new Promise<void>((r) => (markWritten = r));
    const proc: SessionProcess = {
      write: () => markWritten(),
      onData: (cb) => (emit = cb),
      onExit: () => {},
      kill: () => {},
    };
    const cfg = { ...testConfig, askModel: false, warmSessions: true };
    const delegator = new Delegator(cfg, new ModelRegistry(async () => LISTING), fullCaps, {
      spawnSession: () => proc,
      timing: FAST_TIMING,
      snapshot: async () => ({ method: "none" as const }),
    });
    live.push(delegator);
    const run = delegator.run({
      tool: toolNamed("follow_up"),
      args: { session_id: "conv-warm-t", question: "next" },
      cwd: "/repo",
      conversationId: "conv-warm-t",
      timeoutSec: 0.2,
      onProgress: () => {},
    });
    await Promise.race([written, run]);
    emit(step("half", { output_tokens: 10 }));
    const d = await run;
    expect(d.timedOut).toBe(true);
    expect(d.usageKnown).toBe(false);
  });

  it("f5: a cancel after progress but before the write callback is a delivered turn", async () => {
    let emit: (s: string) => void = () => {};
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession: () => ({
        asyncWrite: true,
        write: () => {},
        onData: (cb) => (emit = cb),
        onExit: () => {},
        kill: () => {},
      }),
    });
    try {
      const ac = new AbortController();
      const p = warm.turn("conv-f5", "/repo", "q", { timeoutMs: 5_000, signal: ac.signal });
      emit(step("working", PARTIAL_USAGE));
      ac.abort();
      const err = (await p.catch((e: unknown) => e)) as AgyFailure;
      expect(err).toBeInstanceOf(AgyFailure);
      expect(err.usage?.totalTokens).toBe(150);
      expect(err.partialOutput).toContain("working");
    } finally {
      warm.shutdown();
    }
  });

  it("m14: a saved failure with no measurement keeps usage unknown", () => {
    expect(completedFromRunRecord(record({})).usageKnown).toBe(false);
    expect(completedFromRunRecord(record({ state: "completed" })).usageKnown).toBe(true);
    expect(completedFromRunRecord(record({ usageKnown: true })).usageKnown).toBe(true);
  });

  it("m21: a failed record's structured output stays partial", () => {
    const failed = structuredOfRecord(record({ structuredOutput: { x: 1 } }))!;
    expect(failed.complete).toBe(false);
    expect(failed.partial_result).toEqual({ x: 1 });
    expect(failed).not.toHaveProperty("result");
    const ok = structuredOfRecord(record({ state: "completed", structuredOutput: { x: 1 } }))!;
    expect(ok.result).toEqual({ x: 1 });
    expect(ok).not.toHaveProperty("partial_result");
  });

  it("o1: a timed-out leg is shown but not counted as an answer", () => {
    const leg = (timedOut: boolean): Delegation => ({
      output: timedOut ? "partial" : "full",
      attempts: [],
      timedOut,
      deniedActions: [],
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
      },
      numTurns: 1,
      warm: false,
      redactions: 0,
    });
    const text = renderFanout(
      [
        { label: "a", delegation: leg(false) },
        { label: "b", delegation: leg(true) },
      ],
      60,
      "n0nce",
      testConfig,
    );
    expect(text).toContain("1 of 2 legs answered");
    expect(text).toContain("partial");
  });
});
