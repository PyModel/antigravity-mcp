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

  it("attaches treeKillUnconfirmed on AbortSignal abort before rejecting the warm turn", async () => {
    const cfg = loadConfig({ AGY_WARM_SESSIONS: "true" });
    const spawnSession: SpawnSession = () => ({
      write: () => {},
      onData: () => {},
      onExit: () => {},
      kill: () => false,
    });
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession });
    const ac = new AbortController();
    const p = warm.turn("conv-warm-abort", process.cwd(), "hello", {
      timeoutMs: 30_000,
      signal: ac.signal,
    });
    await new Promise((r) => setTimeout(r, 15));
    ac.abort(new Error("interrupt"));
    let caught: unknown;
    try {
      await p;
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as { treeKillUnconfirmed?: boolean }).treeKillUnconfirmed).toBe(true);
    warm.shutdown();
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

  it("merges wrong-session wrap-up usage, seals steering during wrap-up, redacts failed wrap-up errors before slicing, and propagates treeKillUnconfirmed", async () => {
    // 1) Wrong-session wrap-up merges usage/turns and refuses steer_run during wrap-up.
    const cfg = loadConfig({
      AGY_WARM_SESSIONS: "false",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_WRAP_UP_SEC: "30",
    });
    let wrapReady!: () => void;
    let releaseWrap!: () => void;
    const wrapStarted = new Promise<void>((r) => {
      wrapReady = r;
    });
    const { spawn: spawnWrong } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-w1" })}\n` +
              `${JSON.stringify({
                event: "result",
                result: {
                  status: "ERROR",
                  finished_reason: "print_timeout",
                  conversation_id: "sess-w1",
                  response: "Phase 1 partial",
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
          releaseWrap = () => {
            c.pushStdout(
              `${JSON.stringify({
                event: "result",
                result: {
                  status: "SUCCESS",
                  conversation_id: "sess-WRONG",
                  response: "Unrelated session answer",
                  usage: { input_tokens: 40, output_tokens: 20, total_tokens: 60 },
                  num_turns: 1,
                },
              })}\n`,
            );
            c.resolveExit(0);
          };
          wrapReady();
        },
      },
    ]);
    const d1 = new Delegator(cfg, new ModelRegistry(async () => MODELS_OUTPUT), fullCaps, {
      spawn: spawnWrong,
      timing: { pollMs: 5, graceMs: 10 },
    });
    const disp = await d1.dispatch(
      {
        tool: TOOLS_BY_NAME.get("delegate")!,
        args: { prompt: "work" },
        cwd: process.cwd(),
        model: "gemini-4-neon-high",
        timeoutSec: 90,
      },
      { background: true },
    );
    expect(disp.kind).toBe("detached");
    if (disp.kind !== "detached") return;
    await wrapStarted;
    // Steering must be refused once wrap-up starts.
    const steerDuringWrap = d1.steerRun(disp.record.runId, "redirect during wrap", "interrupt");
    expect(steerDuringWrap.accepted).toBe(false);
    releaseWrap();
    const res1 = await d1.getRun(disp.record.runId, { waitSec: 5 });
    expect(res1.record.usage?.totalTokens).toBe(210);
    expect(res1.record.numTurns).toBe(2);
    expect(res1.record.output).toContain("Phase 1 partial");
    expect(res1.record.output).not.toContain("Unrelated session answer");

    // 2) Failed wrap-up redacts credentials before 160-char slice.
    const secret = "sk-ant-1234567890abcdefghij";
    const paddedSecretErr = `${"x".repeat(145)} ${secret} tail`;
    const { spawn: spawnErr } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-w2" })}\n` +
              `${JSON.stringify({
                event: "result",
                result: {
                  status: "ERROR",
                  finished_reason: "print_timeout",
                  conversation_id: "sess-w2",
                  response: "Work text",
                  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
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
                status: "ERROR",
                error: paddedSecretErr,
                conversation_id: "sess-w2",
                usage: { input_tokens: 5, output_tokens: 5, total_tokens: 10 },
                num_turns: 1,
              },
            })}\n`,
          );
          c.resolveExit(1);
        },
      },
    ]);
    const d2 = new Delegator(cfg, new ModelRegistry(async () => MODELS_OUTPUT), fullCaps, {
      spawn: spawnErr,
      timing: { pollMs: 5, graceMs: 10 },
    });
    const out2 = await d2.dispatch({
      tool: TOOLS_BY_NAME.get("delegate")!,
      args: { prompt: "work 2" },
      cwd: process.cwd(),
      model: "gemini-4-neon-high",
      timeoutSec: 90,
    });
    expect(out2.kind).toBe("completed");
    if (out2.kind === "completed") {
      expect(out2.delegation.note).not.toContain("sk-ant-");
      expect(out2.delegation.usage.totalTokens).toBe(25);
    }

    // 3) Wrap-up unconfirmed tree kill propagates instead of settling with note-only fallback.
    const { spawn: spawnUnconf } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-w3" })}\n` +
              `${JSON.stringify({
                event: "result",
                result: {
                  status: "ERROR",
                  finished_reason: "print_timeout",
                  conversation_id: "sess-w3",
                  response: "Work text 3",
                  usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
                  num_turns: 1,
                },
              })}\n`,
          );
          c.resolveExit(3);
        },
      },
      {
        // Hang wrap-up past its deadline while kill() returns false -> treeKillUnconfirmed!
        killResult: false,
      },
    ]);
    const d3 = new Delegator(cfg, new ModelRegistry(async () => MODELS_OUTPUT), fullCaps, {
      spawn: spawnUnconf,
      timing: { pollMs: 5, graceMs: 10, killGraceMs: 10, idleStallMs: 40 },
    });
    await expect(
      d3.dispatch({
        tool: TOOLS_BY_NAME.get("delegate")!,
        args: { prompt: "work 3" },
        cwd: process.cwd(),
        model: "gemini-4-neon-high",
        timeoutSec: 90,
        idleTimeoutSec: 60,
      }),
    ).rejects.toThrow();
    const rec3 = d3.listRuns({ limit: 5 })[0]!;
    expect(rec3.treeKillUnconfirmed).toBe(true);
    expect(rec3.state).toBe("failed");
  });

  it("validates interrupt steering text before stopping the active turn and applies finishDelegation to interrupted partials", async () => {
    const cfg = loadConfig({
      AGY_WARM_SESSIONS: "false",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_MAX_OUTPUT_CHARS: "500",
    });
    let ready!: () => void;
    const started = new Promise<void>((r) => {
      ready = r;
    });
    const { spawn, calls } = makeScriptedSpawn([
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({ event: "init", conversation_id: "sess-nul-1" })}\n` +
              `${JSON.stringify({
                event: "step_update",
                step_update: {
                  step_index: 1,
                  state: "running",
                  step_type: "assistant",
                  text_delta: "A".repeat(800),
                },
              })}\n`,
          );
          setTimeout(ready, 15);
        },
      },
      {
        onStart: (_args, c) => {
          c.pushStdout(
            `${JSON.stringify({
              event: "result",
              result: {
                status: "SUCCESS",
                conversation_id: "sess-nul-1",
                response: "Done after valid interrupt.",
                usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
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
    const disp = await delegator.dispatch(
      {
        tool: TOOLS_BY_NAME.get("delegate")!,
        args: { prompt: "long work" },
        cwd: process.cwd(),
        model: "gemini-4-neon-high",
        timeoutSec: 60,
      },
      { background: true },
    );
    expect(disp.kind).toBe("detached");
    if (disp.kind !== "detached") return;
    await started;
    await new Promise((r) => setTimeout(r, 25));

    // Invalid NUL-byte interrupt must be refused WITHOUT aborting turn 1.
    const bad = delegator.steerRun(disp.record.runId, "redirect\0now", "interrupt");
    expect(bad.accepted).toBe(false);
    expect(calls).toHaveLength(1);
    expect(delegator.peekRun(disp.record.runId)?.state).toBe("running");

    // Valid interrupt still works and output obeys maxOutputChars.
    const ok = delegator.steerRun(disp.record.runId, "focus now", "interrupt");
    expect(ok.accepted).toBe(true);
    const done = await delegator.getRun(disp.record.runId, { waitSec: 5 });
    expect(done.record.state).toBe("completed");
    expect(done.record.truncatedFrom).toBeGreaterThan(500);
    expect(done.record.output).not.toContain("A".repeat(800));
  });
});
