import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { Delegator } from "../src/delegation.js";
import { AgyFailure } from "../src/failure.js";
import { ModelRegistry } from "../src/models.js";
import { MemoryPreferenceStore } from "../src/preferences.js";
import { CooldownRegistry, MIN_COOLDOWN_SEC } from "../src/quota.js";
import { runAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { type SessionProcess, type SpawnSession } from "../src/warm.js";
import {
  FAST_TIMING,
  LOG_429,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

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

describe("I2: timeout preserves streamed output even when agy emits an empty print_timeout envelope", () => {
  it("cold stream-json run keeps streamedText when final print_timeout envelope has empty response", async () => {
    const stream = [
      JSON.stringify({ event: "init", init: { conversation_id: "sess-i2-cold" } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Partial report: 3/4 checks passed before gate timed out.",
          usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "sess-i2-cold",
          status: "ERROR",
          finished_reason: "print_timeout",
          response: "",
          duration_seconds: 60,
          num_turns: 1,
        },
      }),
    ].join("\n");

    const agy = fakeAgy({ stdout: `${stream}\n`, exitCode: 0 });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const dispatch = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const res = asCall(await dispatch({ prompt: "run gate", cwd: "/repo" }));
    expect(res.isError).toBe(true);
    const txt = textOf(res);
    expect(txt).toContain("Partial report: 3/4 checks passed before gate timed out.");
    expect(txt).toContain("sess-i2-cold");

    const runId = store.list(5)[0]!.runId;
    const fetched = textOf(await getRun({ run_id: runId }));
    expect(fetched).toContain("state: timed_out");
    expect(fetched).toContain("Partial report: 3/4 checks passed before gate timed out.");
    expect(fetched).toContain("sess-i2-cold");
  });

  it("warm session keeps streamed text when agy emits a print_timeout envelope with empty response", async () => {
    let onDataCb: ((chunk: string) => void) | undefined;
    const spawnSession: SpawnSession = () => {
      const proc: SessionProcess = {
        write: () => {
          queueMicrotask(() => {
            onDataCb?.(
              [
                JSON.stringify({
                  event: "step_update",
                  step_update: {
                    step_index: 1,
                    state: "running",
                    step_type: "agent_response",
                    text_delta: "Warm partial progress before deadline.",
                  },
                }),
                JSON.stringify({
                  event: "result",
                  result: {
                    conversation_id: "sess-i2-warm",
                    status: "ERROR",
                    finished_reason: "print_timeout",
                    response: "",
                    num_turns: 1,
                    duration_seconds: 60,
                  },
                }),
              ].join("\n") + "\n",
            );
          });
        },
        onData: (cb) => {
          onDataCb = cb;
        },
        onExit: () => {},
        kill: () => {},
      };
      return proc;
    };

    const { delegator } = makeDelegator({
      spawnSession,
      cfg: { warmSessions: true },
    });
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("follow_up"),
      args: { session_id: "sess-i2-warm", question: "finish report" },
      conversationId: "sess-i2-warm",
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(res.timedOut).toBe(true);
    expect(res.output).toContain("Warm partial progress before deadline.");
    expect(res.sessionId).toBe("sess-i2-warm");
  });

  it("does not misclassify a clean deadline timeout with active model progress as network failure from an older log blip", async () => {
    const stream = [
      JSON.stringify({ event: "init", init: { conversation_id: "sess-i2-blip" } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Completed code edits; starting final test gate...",
          usage: { input_tokens: 500, output_tokens: 200, total_tokens: 700 },
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "sess-i2-blip",
          status: "ERROR",
          finished_reason: "print_timeout",
          response: "",
          duration_seconds: 300,
          num_turns: 3,
        },
      }),
    ].join("\n");

    const agy = fakeAgy({
      stdout: `${stream}\n`,
      log: "WARN transient dial tcp 1.2.3.4:443: connection reset (recovered)\n",
      exitCode: 0,
    });

    const result = await runAgy(
      {
        prompt: "implement and test",
        cwd: "/repo",
        timeoutSec: 300,
        onSessionId: () => {},
      },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    );
    expect(result.timedOut).toBe(true);
    expect(result.finishedReason).toBe("print_timeout");
    expect(result.output).toContain("Completed code edits; starting final test gate...");
  });
});

describe("I9: zero-turn write quota failover and cross-family fallback", () => {
  it("fails over a write:true run that hits a turn-0 quota stall without an envelope", async () => {
    const agy = fakeAgy((args) =>
      valueOf(args, "--model") === "gemini-3.8-flash-high"
        ? { neverExit: true, stdout: "", log: `${LOG_429}\n` }
        : { answer: "write succeeded on fallback" },
    );
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      timing: { quotaStallMs: 30 },
    });
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "edit file" },
      cwd: "/repo",
      write: true,
      timeoutSec: 3600,
    });
    expect(res.output).toBe("write succeeded on fallback");
    expect(res.model).toBe("gemini-3.1-pro-low");
    expect(agy.runs.map(agy.modelOf)).toEqual(["gemini-3.8-flash-high", "gemini-3.1-pro-low"]);
  });

  it("still refuses failover on a write:true run that streamed a model step before stalling on 429", async () => {
    const streamedStep =
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Editing file.ts...",
        },
      }) + "\n";
    const agy = fakeAgy(() => ({
      neverExit: true,
      stdout: streamedStep,
      log: `${LOG_429}\n`,
    }));
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      timing: { quotaStallMs: 30 },
    });
    liveDelegators.push(delegator);

    await expect(
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "edit file" },
        cwd: "/repo",
        write: true,
        timeoutSec: 3600,
      }),
    ).rejects.toThrow(/Not failed over/);
    expect(agy.runs).toHaveLength(1);
  });

  it("falls over from exhausted Gemini group to a listed Claude model on delegate", async () => {
    const listing = [
      "Fetching available models...",
      "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
      "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
    ].join("\n");
    const quota: AccountQuota = {
      available: true,
      groups: [
        {
          name: "Gemini 4",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen.",
          buckets: [
            {
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 0,
              resetTime: "2026-12-10T00:00:00.000Z",
              disabled: false,
            },
          ],
        },
        {
          name: "Claude and GPT",
          description: "Models within this group: Claude Opus 5.5.",
          buckets: [
            {
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 1,
              disabled: false,
            },
          ],
        },
      ],
    };
    const now = Date.parse("2026-12-09T20:00:00.000Z");
    const agy = fakeAgy({ answer: "claude took over" });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      listing: async () => listing,
      accountQuota: async () => quota,
      now: () => now,
    });
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "implement feature" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(res.model).toBe("claude-opus-5-5-high");
    expect(res.output).toBe("claude took over");
  });
});

describe("I16: cooldown reconciliation when account quota is 100% or a call succeeds", () => {
  it("clears stale cooldown files on disk when agy usage reports the model's group at 100%", async () => {
    const dir = tempDir("agy-i16-");
    const now = Date.parse("2026-12-09T20:00:00.000Z");
    const store = new FileCooldownStore(dir);
    const cooldowns = new CooldownRegistry(store, () => now);
    cooldowns.set("claude-opus-5-5-high", 4 * 3600);
    expect(cooldowns.active()).toHaveLength(1);

    const listing = [
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    ].join("\n");
    const fullQuota: AccountQuota = {
      available: true,
      groups: [
        {
          name: "Claude and GPT",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5.",
          buckets: [
            {
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 1,
              disabled: false,
            },
            {
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingFraction: 1,
              disabled: false,
            },
          ],
        },
      ],
    };

    const agy = fakeAgy({ answer: "ok" });
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(async () => listing),
      fullCaps,
      {
        spawn: agy.spawn,
        cooldowns,
        accountQuota: async () => fullQuota,
        listAgents: async () => [],
        now: () => now,
        timing: FAST_TIMING,
      },
      {},
    );
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), testConfig, delegator);
    const statusText = textOf(await statusHandler({ detail: "full" }));
    expect(statusText).toContain("quota cooldowns: none");
    expect(delegator.status().cooldowns).toEqual([]);
    expect(readdirSync(path.join(dir, "cooldowns.d"))).toEqual([
      expect.stringMatching(new RegExp(`^[a-f0-9]{64}-e-${now + 60_000}-[a-f0-9]{32}$`)),
    ]);
  });

  it("uses short single-model backoff on transient 429 at 100% quota and clears cooldown on success", async () => {
    const now = Date.parse("2026-12-09T20:00:00.000Z");
    const listing = [
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
      "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
    ].join("\n");
    const fullQuota: AccountQuota = {
      available: true,
      groups: [
        {
          name: "Claude and GPT",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5.",
          buckets: [
            {
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 1,
              disabled: false,
            },
          ],
        },
      ],
    };
    let attempt = 0;
    const agy = fakeAgy(() =>
      attempt++ === 0
        ? {
            envelope: {
              status: "ERROR",
              error: "RESOURCE_EXHAUSTED (code 429): temporary burst limit",
              numTurns: 0,
              totalTokens: 0,
            },
            exitCode: 1,
          }
        : { answer: "recovered" },
    );
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      listing: async () => listing,
      accountQuota: async () => fullQuota,
      now: () => now,
    });
    liveDelegators.push(delegator);

    await expect(
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "p" },
        model: "claude-opus-5-5-high",
        cwd: "/repo",
        timeoutSec: 60,
      }),
    ).rejects.toThrow(/429|Quota/i);

    const active = delegator.status().cooldowns;
    // Only the hit model gets a brief backoff, never poisoning its sibling or locking for 15m.
    expect(active).toHaveLength(1);
    expect(active[0]!.model).toBe("claude-opus-5-5-high");
    expect(active[0]!.secondsLeft).toBeLessThanOrEqual(MIN_COOLDOWN_SEC);

    // A subsequent pinned call that succeeds clears the cooldown immediately.
    const ok = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "p2" },
      model: "claude-opus-5-5-high",
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(ok.output).toBe("recovered");
    expect(delegator.status().cooldowns).toEqual([]);
  });
});

describe("I10: auth abort and authStall fire even after agy emits a local init conversation_id", () => {
  it("aborts immediately on interactive OAuth stderr even after stream-json init printed", async () => {
    const initLine = `${JSON.stringify({ event: "init", init: { conversation_id: "sess-init-1" } })}\n`;
    const agy = fakeAgy({
      neverExit: true,
      stdout: initLine,
      stderr:
        "Authentication required. Please visit the URL to log in: https://example.test/oauth\n",
    });
    const err = await runAgy(
      { prompt: "hi", cwd: "/repo", timeoutSec: 300, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: { ...FAST_TIMING, authStallMs: 5_000 } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).kind).toBe("unauthenticated");
    expect(agy.kills).toContain("SIGTERM");
  });

  it("aborts after authStallMs when auth error is logged after init with zero model steps", async () => {
    const initLine = `${JSON.stringify({ event: "init", init: { conversation_id: "sess-init-2" } })}\n`;
    const agy = fakeAgy({
      neverExit: true,
      stdout: initLine,
      log: "ERROR UNAUTHENTICATED: token expired\n",
    });
    const err = await runAgy(
      { prompt: "hi", cwd: "/repo", timeoutSec: 300, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: { ...FAST_TIMING, authStallMs: 30 } },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).kind).toBe("unauthenticated");
    expect(agy.kills).toContain("SIGTERM");
  });

  it("does not abort a healthy run that already streamed a model step if a helper logs 401", async () => {
    const stream = [
      JSON.stringify({ event: "init", init: { conversation_id: "sess-ok-401" } }),
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Working on it",
        },
      }),
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "sess-ok-401",
          status: "SUCCESS",
          response: "all done",
          duration_seconds: 1,
          num_turns: 1,
        },
      }),
    ].join("\n");
    const agy = fakeAgy({
      stdout: `${stream}\n`,
      log: "curl test got HTTP 401 Unauthorized\n",
      hold: new Promise((r) => setTimeout(r, 60)),
    });
    const res = await runAgy(
      { prompt: "hi", cwd: "/repo", timeoutSec: 60, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: { ...FAST_TIMING, authStallMs: 20 } },
    );
    expect(res.output).toBe("all done");
  });
});

describe("I11: saved-model routing separates agy models outages from retired saved pins", () => {
  it("surfaces unauthenticated when agy models fails auth with a saved preference", async () => {
    const preferences = new MemoryPreferenceStore();
    preferences.save({ model: "gemini-3.8-flash-high", effort: "high", setAt: "now" });
    const agy = fakeAgy({ answer: "must not run" });
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(async () => {
        throw Object.assign(new Error("exit 1"), {
          stderr: "Not logged in. Please sign in with agy.",
        });
      }),
      fullCaps,
      { preferences, spawn: agy.spawn, timing: FAST_TIMING },
      {},
    );
    liveDelegators.push(delegator);

    const err = await delegator
      .run({ tool: toolNamed("delegate"), args: { prompt: "hi" }, cwd: "/repo", timeoutSec: 60 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).kind).toBe("unauthenticated");
    expect(agy.runs).toHaveLength(0);
  });

  it("degrades cleanly with a note when a saved CLI model ID cannot be verified due to transient agy models failure", async () => {
    const preferences = new MemoryPreferenceStore();
    preferences.save({ model: "gemini-3.8-flash-high", effort: "high", setAt: "now" });
    const agy = fakeAgy({ answer: "dispatched despite transient model-list timeout" });
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(async () => {
        throw new Error("Command timed out after 30000ms: agy models");
      }),
      fullCaps,
      { preferences, spawn: agy.spawn, timing: FAST_TIMING },
      {},
    );
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "hi" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(res.output).toBe("dispatched despite transient model-list timeout");
    expect(valueOf(agy.runs[0]!, "--model")).toBe("gemini-3.8-flash-high");
    expect(res.note).toMatch(/could not list agy models/i);
  });

  it("lists available model IDs when a saved preference is absent from a valid listing", async () => {
    const preferences = new MemoryPreferenceStore();
    preferences.save({ model: "retired-model-high", effort: "high", setAt: "now" });
    const agy = fakeAgy({ answer: "must not run" });
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(async () => "gemini-4-neon-high\tGemini 4 Neon (High)\n"),
      fullCaps,
      { preferences, spawn: agy.spawn, timing: FAST_TIMING },
      {},
    );
    liveDelegators.push(delegator);

    const err = await delegator
      .run({ tool: toolNamed("delegate"), args: { prompt: "hi" }, cwd: "/repo", timeoutSec: 60 })
      .catch((e: unknown) => e);
    expect(String(err)).toMatch(
      /Saved model "retired-model-high" cannot be verified in agy models/,
    );
    expect(String(err)).toContain("gemini-4-neon-high");
    expect(agy.runs).toHaveLength(0);
  });

  it("fails over on write: true when a structured 429 error envelope explicitly reports num_turns=0 without usage", async () => {
    let calls = 0;
    const agy = fakeAgy(() => {
      calls++;
      if (calls === 1) {
        return {
          stdout: `${JSON.stringify({
            type: "result",
            status: "ERROR",
            error: "RESOURCE_EXHAUSTED 429",
            num_turns: 0,
            response: "",
          })}\n`,
          exitCode: 3,
        };
      }
      return { answer: "failed over cleanly after zero-turn envelope" };
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "apply patch" },
      cwd: "/repo",
      write: true,
      timeoutSec: 60,
    });
    expect(res.output).toContain("failed over cleanly");
    expect(agy.runs).toHaveLength(2);
  });

  it("refuses write: true failover when a silent tool_call step ran before a 429 stall", async () => {
    const agy = fakeAgy({
      neverExit: true,
      stdout:
        `${JSON.stringify({ event: "init", conversation_id: "conv-tool-1" })}\n` +
        `${JSON.stringify({
          event: "step_update",
          step_update: { step_index: 1, state: "running", step_type: "tool_call" },
        })}\n`,
      log: `${LOG_429}\n`,
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn, timing: { quotaStallMs: 30 } });
    liveDelegators.push(delegator);

    const err = await delegator
      .run({
        tool: toolNamed("delegate"),
        args: { prompt: "mutate repo" },
        cwd: "/repo",
        write: true,
        timeoutSec: 60,
      })
      .catch((e: unknown) => e);
    expect((err as Error).name).toBe("NotRepeatedError");
    expect(agy.runs).toHaveLength(1);
  });
});
