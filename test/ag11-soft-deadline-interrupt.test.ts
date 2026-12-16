import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { Delegator } from "../src/delegation.js";
import { ModelRegistry } from "../src/models.js";
import type { SpawnAgy } from "../src/runner.js";
import {
  computeSoftDeadlinePlan,
  extractInterruptedTurn,
  mergeSoftDeadlineWrapUp,
} from "../src/soft-deadline.js";
import { TOOLS_BY_NAME } from "../src/tools.js";
import { WarmSessions, type SpawnSession } from "../src/warm.js";
import { fullCaps } from "./support.js";

const MODELS_OUTPUT = "Gemini 4 Neon (High)  gemini-4-neon-high\n";

function makeScriptedSpawn(
  turns: Array<{
    onStart?: (
      args: readonly string[],
      controls: {
        pushStdout: (s: string) => void;
        resolveExit: (code: number | null) => void;
      },
    ) => void;
    killResult?: boolean;
  }>,
): { spawn: SpawnAgy; calls: Array<{ file: string; args: readonly string[] }> } {
  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let idx = 0;
  const spawn: SpawnAgy = (file, args) => {
    calls.push({ file, args: [...args] });
    const turn = turns[idx++] ?? {};
    let stdout = "";
    let stderr = "";
    let resolveWait!: (v: { code: number | null }) => void;
    let settled = false;
    const waitP = new Promise<{ code: number | null }>((r) => {
      resolveWait = (v) => {
        if (settled) return;
        settled = true;
        r(v);
      };
    });
    const controls = {
      pushStdout: (s: string) => {
        stdout += s;
      },
      resolveExit: (code: number | null) => resolveWait({ code }),
    };
    setImmediate(() => turn.onStart?.(args, controls));
    return {
      pid: 10000 + idx,
      stdout: () => stdout,
      stderr: () => stderr,
      kill: () => {
        if (turn.killResult === false) return false;
        resolveWait({ code: 143 });
        return true;
      },
      wait: () => waitP,
    };
  };
  return { spawn, calls };
}

describe("AG-10 warm session treeKillUnconfirmed propagation", () => {
  it("propagates treeKillUnconfirmed when a warm session kill returns false on drop", async () => {
    const cfg = loadConfig({ AGY_WARM_SESSIONS: "true" });
    const spawnSession: SpawnSession = () => {
      let onData: ((s: string) => void) | undefined;
      return {
        write: () => {
          // Hang mid-turn so drop() triggers while pending.sent === true.
        },
        onData: (cb) => {
          onData = cb;
          void onData;
        },
        onExit: () => {},
        kill: () => false,
      };
    };
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession });
    const p = warm.turn("conv-warm-1", process.cwd(), "hello", { timeoutMs: 30_000 });
    await new Promise((r) => setTimeout(r, 15));
    warm.shutdown();
    let caught: unknown;
    try {
      await p;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { treeKillUnconfirmed?: boolean }).treeKillUnconfirmed).toBe(true);
  });
});

describe("AG-11 soft-deadline wrap-up and opt-in interrupt steering", () => {
  it("computes soft-deadline split only when both work and wrap-up budgets meet minimums", () => {
    expect(loadConfig({ AGY_WRAP_UP_SEC: "45" }).wrapUpSec).toBe(45);
    expect(computeSoftDeadlinePlan(120, 0)).toEqual({ enabled: false, workSec: 120, wrapUpSec: 0 });
    expect(computeSoftDeadlinePlan(25, 15)).toEqual({ enabled: false, workSec: 25, wrapUpSec: 0 });
    expect(computeSoftDeadlinePlan(120, 45)).toEqual({
      enabled: true,
      workSec: 75,
      wrapUpSec: 45,
    });
  });

  it("runs a strictly read-only Phase-2 wrap-up turn when Phase 1 hits soft deadline", async () => {
    const cfg = loadConfig({
      AGY_WARM_SESSIONS: "false",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_WRAP_UP_SEC: "30",
    });
    const { spawn, calls } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-soft-1" })}\n` +
              `${JSON.stringify({
                event: "result",
                result: {
                  status: "ERROR",
                  finished_reason: "print_timeout",
                  conversation_id: "sess-soft-1",
                  response: "Partial work completed on step 2.",
                  usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
                  num_turns: 1,
                },
              })}\n`,
          );
          c.resolveExit(3);
        },
      },
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                conversation_id: "sess-soft-1",
                response: "Wrap-up: step 2 done; step 3 pending.",
                usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
                num_turns: 1,
              },
            })}\n`,
          );
          c.resolveExit(0);
        },
      },
    ]);

    const delegator = new Delegator(cfg, new ModelRegistry(async () => MODELS_OUTPUT), fullCaps, {
      spawn,
      timing: { pollMs: 5, graceMs: 10 },
    });
    const outcome = await delegator.dispatch({
      tool: TOOLS_BY_NAME.get("delegate")!,
      args: { prompt: "implement feature", write: true },
      cwd: process.cwd(),
      write: true,
      model: "gemini-4-neon-high",
      timeoutSec: 90,
    });
    expect(outcome.kind).toBe("completed");
    if (outcome.kind !== "completed") return;
    expect(calls).toHaveLength(2);
    // Phase 1 got work budget (90 - 30 = 60s) and write mode; Phase 2 ran strictly read-only (`plan`).
    expect(calls[0]!.args).toContain("60s");
    expect(calls[0]!.args).toContain("accept-edits");
    expect(calls[1]!.args).toContain("--conversation");
    expect(calls[1]!.args).toContain("sess-soft-1");
    expect(calls[1]!.args).toContain("plan");
    expect(calls[1]!.args).not.toContain("accept-edits");
    expect(outcome.delegation.timedOut).toBe(true);
    expect(outcome.delegation.wrappedUp).toBe(true);
    expect(outcome.delegation.finishedReason).toBe("soft_deadline_wrap_up");
    expect(outcome.delegation.output).toContain("Partial work completed on step 2.");
    expect(outcome.delegation.output).toContain("soft-deadline wrap-up (read-only)");
    expect(outcome.delegation.output).toContain("Wrap-up: step 2 done; step 3 pending.");
    expect(outcome.delegation.usage.totalTokens).toBe(210);
  });

  it("interrupts an active turn with steer_run mode='interrupt' and runs the steered turn in the same run", async () => {
    const cfg = loadConfig({
      AGY_WARM_SESSIONS: "false",
      AGY_READ_ONLY_ENFORCEMENT: "off",
    });
    let turn1Ready!: () => void;
    const turn1Started = new Promise<void>((r) => {
      turn1Ready = r;
    });
    const { spawn, calls } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-int-1" })}\n` +
              `${JSON.stringify({
                event: "step_update",
                step_update: {
                  step_index: 1,
                  state: "running",
                  step_type: "assistant",
                  text_delta: "Initial partial analysis...",
                  usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
                },
              })}\n`,
          );
          // Stay alive until interrupted by mode="interrupt".
          setTimeout(turn1Ready, 20);
        },
      },
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                conversation_id: "sess-int-1",
                response: "Redirected answer focusing on auth only.",
                usage: { input_tokens: 80, output_tokens: 30, total_tokens: 110 },
                num_turns: 1,
              },
            })}\n`,
          );
          c.resolveExit(0);
        },
      },
    ]);

    const delegator = new Delegator(cfg, new ModelRegistry(async () => MODELS_OUTPUT), fullCaps, {
      spawn,
      timing: { pollMs: 5, graceMs: 10 },
    });
    const dispatched = await delegator.dispatch(
      {
        tool: TOOLS_BY_NAME.get("delegate")!,
        args: { prompt: "audit the whole codebase" },
        cwd: process.cwd(),
        model: "gemini-4-neon-high",
        timeoutSec: 120,
      },
      { background: true },
    );
    expect(dispatched.kind).toBe("detached");
    if (dispatched.kind !== "detached") return;
    const runId = dispatched.record.runId;

    await turn1Started;
    // Wait briefly so runner's stream poller reads the init event and captures sessionId.
    await new Promise((r) => setTimeout(r, 30));

    const steer = delegator.steerRun(runId, "Stop broad audit; check only auth.ts.", "interrupt");
    expect(steer.accepted).toBe(true);
    if (steer.accepted) {
      expect(steer.mode).toBe("interrupt");
      expect(steer.interrupted).toBe(true);
    }

    const done = await delegator.getRun(runId, { waitSec: 10 });
    expect(done.record.state).toBe("completed");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toContain("sess-int-1");
    expect(done.record.output).toContain("Initial partial analysis...");
    expect(done.record.output).toContain("Redirected answer focusing on auth only.");
    expect(done.record.steering?.[0]).toMatchObject({
      status: "delivered",
      mode: "interrupt",
      afterTurn: 1,
    });
  });

  it("refuses continuation when interrupted turn has treeKillUnconfirmed or no session id", () => {
    expect(
      extractInterruptedTurn(Object.assign(new Error("aborted"), { treeKillUnconfirmed: true }), {
        sessionId: "sess-1",
      }),
    ).toMatchObject({ ok: false, unconfirmed: true });
    expect(extractInterruptedTurn(new Error("aborted"), {})).toMatchObject({
      ok: false,
      unconfirmed: false,
    });
  });

  it("mergeSoftDeadlineWrapUp keeps timedOut=true and preserves structured output", () => {
    const merged = mergeSoftDeadlineWrapUp(
      {
        output: "part 1",
        attempts: [],
        sessionId: "s1",
        timedOut: true,
        deniedActions: [],
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 15,
        },
        numTurns: 1,
        warm: false,
        redactions: 0,
      },
      {
        output: "wrap up",
        attempts: [],
        sessionId: "s1",
        timedOut: false,
        deniedActions: [],
        structuredOutput: { done: ["a"], remaining: ["b"] },
        usage: {
          inputTokens: 5,
          outputTokens: 5,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 10,
        },
        numTurns: 1,
        warm: false,
        redactions: 0,
      },
    );
    expect(merged.timedOut).toBe(true);
    expect(merged.wrappedUp).toBe(true);
    expect(merged.finishedReason).toBe("soft_deadline_wrap_up");
    expect(merged.structuredOutput).toEqual({ done: ["a"], remaining: ["b"] });
    expect(merged.usage.totalTokens).toBe(25);
  });
});
