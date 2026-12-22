import { appendFileSync } from "node:fs";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccountQuota } from "../src/account-quota.js";
import { Delegator } from "../src/delegation.js";
import { QuotaInventory } from "../src/delegation-quota.js";
import { AgyFailure, classifyTimedOutCause, parseAgyError, recoveryFor } from "../src/failure.js";
import { MemoryFaultLog } from "../src/fault-log.js";
import { AGY_STATUS_OUTPUT_SCHEMA } from "../src/live-runs.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry, MemoryCooldownStore } from "../src/quota.js";
import { renderRunRecord } from "../src/render.js";
import { renderStatus } from "../src/render-status.js";
import { runAgy, type AgyProcess, type SpawnAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { deriveLoginStatus, renderLiveStatus } from "../src/status-view.js";
import {
  FAST_TIMING,
  LISTING,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

const liveDelegators: Delegator[] = [];

/** What agy 1.5.30-1.6.1 logs at every start, whether or not the account is signed in. */
const STARTUP_LOG =
  "W1221 20:01:02.1 83 cache.go:303] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.\n" +
  "E1221 20:01:02.2 83 errorreport.go:271] error getting token source: You are not logged into Antigravity.\n";
const SIGNED_IN_LOG = "I1221 20:01:02.6 1 printmode.go:436] Print mode: silent auth succeeded\n";
const SIGNED_OUT_LOG = "I1221 20:01:02.6 1 printmode.go:436] Print mode: silent auth failed\n";

const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;
const textOf = (r: ToolResponse): string => {
  const first = asCall(r).content[0];
  return first && first.type === "text" ? first.text : "";
};

const AVAILABLE_QUOTA: AccountQuota = {
  available: true,
  groups: [
    {
      name: "Gemini Models",
      buckets: [
        {
          name: "Five Hour Limit Remaining",
          window: "5h",
          remainingFraction: 0.8,
          disabled: false,
        },
      ],
    },
  ],
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of liveDelegators.splice(0)) d.shutdown();
});

describe("issue #148: login status reconciliation and conditional recovery guidance", () => {
  it("reports conflict unknown when cached quota is available while recent runs failed authentication", () => {
    const { delegator } = makeDelegator();
    liveDelegators.push(delegator);
    const base = delegator.status();
    const login = deriveLoginStatus({
      status: { ...base, upstream: { kind: "unauthenticated", failures: 2, holdSec: 0 } },
      quota: AVAILABLE_QUOTA,
    });
    expect(login).toEqual({
      status: "unknown",
      reason: "Account quota is available, but the last 2 runs failed authentication.",
    });

    const liveText = renderLiveStatus("2.11.0", base, [], "nonce", [], login);
    expect(liveText).toContain(
      "login: unknown (Account quota is available, but the last 2 runs failed authentication.)",
    );
    expect(liveText).toContain("Check sign-in in the same host.");
  });

  it("reports conflict unknown when models list succeeds but account quota explicitly reports authentication failure", async () => {
    const { cfg, delegator } = makeDelegator({
      listing: async () => LISTING,
      accountQuota: async () => ({
        available: false,
        reason: "`agy usage --json` exited 1: Error: Please sign in to view account usage.",
      }),
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    const res = asCall(await statusHandler({ detail: "full" }));
    const structured = AGY_STATUS_OUTPUT_SCHEMA.parse(res.structuredContent);
    const text = textOf(res);

    expect(structured.login).toEqual({
      status: "unknown",
      reason: "Models are available, but account quota failed authentication.",
    });
    expect(text).toContain(
      "login: unknown (Models are available, but account quota failed authentication.)",
    );
    expect(text).toContain("Check sign-in in the same host.");
    expect(text).toContain("preflight: attention (login status unknown)");
  });

  it("keeps genuine sign-out as unauthenticated and invalidates stale cached quota after an auth failure", async () => {
    let signedOut = false;
    const agy = fakeAgy({ stdout: "", stderr: "error: not logged in, please login", exitCode: 1 });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      listing: async () => {
        if (signedOut) {
          throw Object.assign(new Error("Command failed: agy models"), {
            stderr: "Error: Please sign in to view available models.",
          });
        }
        return LISTING;
      },
      accountQuota: async () =>
        signedOut
          ? {
              available: false,
              reason: "`agy usage --json` exited 1: Please sign in to view account usage.",
            }
          : AVAILABLE_QUOTA,
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);

    // Warm both models and quota caches while signed in.
    const healthy = asCall(await statusHandler({ detail: "full" }));
    expect(AGY_STATUS_OUTPUT_SCHEMA.parse(healthy.structuredContent).login).toEqual({
      status: "authenticated",
    });

    // User signs out; delegation fails unauthenticated and must invalidate cached quota too.
    signedOut = true;
    expect(asCall(await delegateHandler({ prompt: "work" })).isError).toBe(true);
    expect(delegator.lastAccountQuota()).toBeNull();

    const fullAfter = asCall(await statusHandler({ detail: "full" }));
    const structured = AGY_STATUS_OUTPUT_SCHEMA.parse(fullAfter.structuredContent);
    const text = textOf(fullAfter);

    expect(structured.login).toEqual({
      status: "unauthenticated",
      reason: "Error: Please sign in to view available models.",
    });
    expect(text).toContain(
      "login: not signed in (Error: Please sign in to view available models.) - Run agy in a terminal to sign in, then retry.",
    );
  });

  it("treats timeout-only probes as unknown and does not cache failed quota probes for 60s", async () => {
    let clock = 100_000;
    let quotaCalls = 0;
    const { delegator } = makeDelegator({
      now: () => clock,
      listing: async () => {
        throw new Error("Command timed out after 30000ms: agy models");
      },
      accountQuota: async () => {
        quotaCalls++;
        return {
          available: false,
          reason: "Command timed out after 15000ms: agy usage",
        };
      },
    });
    liveDelegators.push(delegator);

    // Quota timeout alone (without models/modelsError) is inconclusive -> unknown.
    const quotaOnly = deriveLoginStatus({
      status: delegator.status(),
      quota: { available: false, reason: "Command timed out after 15000ms: agy usage" },
    });
    expect(quotaOnly).toEqual({
      status: "unknown",
      reason: "Command timed out after 15000ms: agy usage",
    });

    // Failed quota probe expires well before 60s so recovery isn't stuck for a full minute.
    await delegator.accountQuota();
    expect(quotaCalls).toBe(1);
    clock += 10_000;
    await delegator.accountQuota();
    expect(quotaCalls).toBe(2);
  });

  it("recovers to authenticated only after a healthy run, not after status probes, even with historical auth faults", async () => {
    let failAuth = true;
    const faultLog = new MemoryFaultLog();
    const agy = fakeAgy(() =>
      failAuth
        ? { stdout: "", stderr: "error: UNAUTHENTICATED", exitCode: 1 }
        : { answer: "recovered answer" },
    );
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      faultLog,
      accountQuota: async () => AVAILABLE_QUOTA,
    });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator, { faultLog });
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator, { faultLog });

    expect(asCall(await delegateHandler({ prompt: "fail 1" })).isError).toBe(true);
    expect(asCall(await delegateHandler({ prompt: "fail 2" })).isError).toBe(true);

    // Listing models + reading quota must NOT clear the upstream breaker run-failure counter.
    const duringConflict = asCall(await statusHandler({ detail: "full" }));
    const conflictData = AGY_STATUS_OUTPUT_SCHEMA.parse(duringConflict.structuredContent);
    expect(conflictData.upstream).toMatchObject({ kind: "unauthenticated", failures: 2 });
    expect(conflictData.login).toEqual({
      status: "unknown",
      reason: "Models are available, but the last 2 runs failed authentication.",
    });

    // A healthy run clears the upstream breaker; historical faults stay visible without poisoning login.
    failAuth = false;
    const ok = asCall(await delegateHandler({ prompt: "succeed" }));
    expect(ok.isError).toBeUndefined();

    const recovered = asCall(await statusHandler({ detail: "full" }));
    const recoveredData = AGY_STATUS_OUTPUT_SCHEMA.parse(recovered.structuredContent);
    expect(recoveredData.upstream).toBeUndefined();
    expect(recoveredData.faults?.some((f) => f.category === "unauthenticated")).toBe(true);
    expect(recoveredData.login).toEqual({ status: "authenticated" });
  });

  it("serves live polling with zero spawns and consistent login output in text and structuredContent", async () => {
    const modelsSpy = vi.fn(async () => LISTING);
    const quotaSpy = vi.fn(async () => AVAILABLE_QUOTA);
    const agy = fakeAgy({ stdout: "", stderr: "error: authentication failed", exitCode: 1 });
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(modelsSpy),
      fullCaps,
      {
        spawn: agy.spawn,
        timing: FAST_TIMING,
        accountQuota: quotaSpy,
        listAgents: async () => [],
        snapshot: async () => ({ method: "none" as const }),
      },
      {},
    );
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), testConfig, delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), testConfig, delegator);

    // Fail once so upstream has an auth failure, then re-populate quota via full status.
    expect(asCall(await delegateHandler({ prompt: "fail" })).isError).toBe(true);
    await statusHandler({ detail: "full" });

    modelsSpy.mockClear();
    quotaSpy.mockClear();

    const liveRes = asCall(await statusHandler({ detail: "live" }));
    const liveData = AGY_STATUS_OUTPUT_SCHEMA.parse(liveRes.structuredContent);
    const liveText = textOf(liveRes);

    expect(modelsSpy).not.toHaveBeenCalled();
    expect(quotaSpy).not.toHaveBeenCalled();
    expect(liveData.login).toEqual({
      status: "unknown",
      reason: "Account quota is available, but the last run failed authentication.",
    });
    expect(liveText).toContain(
      "login: unknown (Account quota is available, but the last run failed authentication.)",
    );
    expect(liveText).toContain("Check sign-in in the same host.");
  });

  it("does not treat expired cached quota as positive evidence in live status", async () => {
    let clock = 50_000;
    const { cfg, delegator } = makeDelegator({
      now: () => clock,
      accountQuota: async () => AVAILABLE_QUOTA,
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    await statusHandler({ detail: "full" });
    expect(delegator.lastAccountQuota()).toEqual(AVAILABLE_QUOTA);

    // Advance clock past the 60s quota TTL.
    clock += 61_000;
    expect(delegator.lastAccountQuota()).toBeNull();

    const liveRes = asCall(await statusHandler({ detail: "live" }));
    const liveData = AGY_STATUS_OUTPUT_SCHEMA.parse(liveRes.structuredContent);
    expect(liveData.quota).toBeNull();
    expect(liveData.login).toBeUndefined();
  });

  it("invalidates the cached model registry on agy_status force_refresh", async () => {
    let modelCalls = 0;
    const { cfg, delegator } = makeDelegator({
      listing: async () => {
        modelCalls++;
        return LISTING;
      },
      accountQuota: async () => AVAILABLE_QUOTA,
    });
    liveDelegators.push(delegator);

    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    await statusHandler({ detail: "full" });
    expect(modelCalls).toBe(1);

    await statusHandler({ detail: "full" });
    expect(modelCalls).toBe(1);

    await statusHandler({ detail: "full", force_refresh: true });
    expect(modelCalls).toBe(2);
  });

  it("provides conditional recovery guidance on direct errors and saved get_run results while preserving kind, started, and retryable", async () => {
    const store = new MemoryRunStore();
    const agy = fakeAgy({ stdout: "", stderr: "error: UNAUTHENTICATED", exitCode: 1 });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRunHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // Direct error.
    const direct = asCall(await delegateHandler({ prompt: "direct auth fail" }));
    expect(direct.isError).toBe(true);
    expect(direct.structuredContent).toMatchObject({
      complete: false,
      reason: "unauthenticated",
      started: true,
      retryable: false,
      next_action: expect.stringContaining("Check sign-in in the same host."),
    });
    expect(textOf(direct)).toContain(
      "compare the CLI version and connectivity in the host and terminal",
    );

    // Saved get_run result.
    const bg = asCall(await delegateHandler({ prompt: "bg auth fail", background: true }));
    const runId = /run:\s*(run_\S+)/.exec(textOf(bg))![1]!;
    const fetched = asCall(await getRunHandler({ run_id: runId, wait_sec: 5 }));
    expect(fetched.isError).toBe(true);
    expect(fetched.structuredContent).toMatchObject({
      complete: false,
      reason: "unauthenticated",
      started: true,
      retryable: false,
      next_action: expect.stringContaining("Check sign-in in the same host."),
    });
    expect(textOf(fetched)).toContain(
      "compare the CLI version and connectivity in the host and terminal",
    );

    // Not-started refusal preserves started: false and retryable: false.
    expect(recoveryFor("unauthenticated", { finishedReason: "not_started" })).toEqual({
      retryable: false,
      started: false,
      next: "Nothing ran. Check sign-in in the same host. If already signed in, compare the CLI version and connectivity in the host and terminal.",
    });
    expect(recoveryFor("unauthenticated", { replayRefused: true }).retryable).toBe(false);
  });

  it("preserves upstream.shared in AGY_STATUS_OUTPUT_SCHEMA", () => {
    const { delegator } = makeDelegator();
    liveDelegators.push(delegator);
    const parsed = AGY_STATUS_OUTPUT_SCHEMA.parse({
      schemaVersion: 1,
      detail: "live",
      capturedAt: Date.now(),
      server: {
        name: "antigravity-mcp",
        version: "2.11.0",
        protocol: "MCP",
        agyVersion: "1.5.27",
        upstreamAgyVersion: "1.5.27",
        missingFlags: [],
      },
      preference: null,
      askModel: false,
      concurrency: { inFlight: 0, queued: 0, depth: 0 },
      upstream: { kind: "network", failures: 0, holdSec: 12, shared: true },
      spend: { totalTokens: 0, budgetTokens: null, byModel: [] },
      warm: { resident: 0, keys: [] },
      readOnly: { policy: "auto", enforced: false },
      cooldowns: [],
      activeRuns: [],
      recentRuns: [],
      quota: null,
    });
    expect(parsed.upstream?.shared).toBe(true);
  });
});

describe("issue #148: auth-stall scoping, progress disarming, and timing", () => {
  it("does not abort a non-stream-json run when an auth line appears in the log", async () => {
    const hold = new Promise<void>((r) => setTimeout(r, 80));
    const agy = fakeAgy({
      answer: "json mode succeeded",
      log: "WARN helper got HTTP 401 Unauthorized\n",
      hold,
    });
    const res = await runAgy({ prompt: "q", cwd: "/repo", timeoutSec: 30 }, testConfig, fullCaps, {
      spawn: agy.spawn,
      timing: { ...FAST_TIMING, authStallMs: 20 },
    });
    expect(valueOf(agy.runs[0]!, "--output-format")).toBe("json");
    expect(res.output).toBe("json mode succeeded");
    expect(agy.kills).toEqual([]);
  });

  it("disarms auth-stall permanently when a silent tool_call step arrives after a stray 401", async () => {
    let out = `${JSON.stringify({ event: "init", init: { conversation_id: "conv-tool" } })}\n`;
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const kills: string[] = [];
    let logFile = "";

    const spawn: SpawnAgy = (_file, args) => {
      logFile = valueOf(args, "--log-file")!;
      appendFileSync(logFile, "WARN stray helper HTTP 401 Unauthorized\n");
      return {
        stdout: () => out,
        stderr: () => "",
        wait: async () => {
          await hold;
          return { code: 0 };
        },
        kill: (sig) => {
          kills.push(sig);
          release();
        },
      };
    };

    // Silent tool_call arrives before authStallMs (no text_delta, no usage).
    setTimeout(() => {
      out += `${JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, state: "running", step_type: "tool_call" },
      })}\n`;
    }, 20);
    // Another 401 appears later, well after authStallMs, then the final result arrives.
    setTimeout(() => {
      if (logFile) appendFileSync(logFile, "WARN second helper HTTP 401 Unauthorized\n");
    }, 70);
    setTimeout(() => {
      out += `${JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-tool",
          status: "SUCCESS",
          response: "completed after tool call",
          duration_seconds: 1,
          num_turns: 1,
        },
      })}\n`;
      release();
    }, 140);

    const res = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 30, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn, timing: { ...FAST_TIMING, pollMs: 10, authStallMs: 50 } },
    );
    expect(res.output).toBe("completed after tool call");
    expect(kills).toEqual([]);
  });

  it("measures auth-stall from the first matching auth log line rather than process spawn time", async () => {
    let out = `${JSON.stringify({ event: "init", init: { conversation_id: "conv-late" } })}\n`;
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const kills: string[] = [];
    let logFile = "";

    const spawn: SpawnAgy = (_file, args) => {
      logFile = valueOf(args, "--log-file")!;
      return {
        stdout: () => out,
        stderr: () => "",
        wait: async () => {
          await hold;
          return { code: 0 };
        },
        kill: (sig) => {
          kills.push(sig);
          release();
        },
      };
    };

    // Wait 90ms (> authStallMs=60ms) before writing the auth line, then stream a model step 25ms later.
    setTimeout(() => {
      appendFileSync(logFile, "WARN transient HTTP 401 Unauthorized\n");
    }, 90);
    setTimeout(() => {
      out += `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "recovered",
        },
      })}\n`;
    }, 115);
    setTimeout(() => {
      out += `${JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv-late",
          status: "SUCCESS",
          response: "recovered",
          duration_seconds: 1,
          num_turns: 1,
        },
      })}\n`;
      release();
    }, 150);

    const res = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 30, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn, timing: { ...FAST_TIMING, pollMs: 10, authStallMs: 60 } },
    );
    expect(res.output).toBe("recovered");
    expect(kills).toEqual([]);
  });

  it("reports a direct early auth failure as usage unknown with no session to resume", async () => {
    const out = `${JSON.stringify({ event: "init", init: { conversation_id: "conv-auth" } })}\n`;
    const spawn: SpawnAgy = (_file, args) => {
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      const logFile = valueOf(args, "--log-file")!;
      setTimeout(() => appendFileSync(logFile, STARTUP_LOG + SIGNED_OUT_LOG), 5);
      return {
        stdout: () => out,
        stderr: () => "",
        wait: async () => {
          await hold;
          return { code: null };
        },
        kill: () => release(),
      };
    };
    const { cfg, delegator } = makeDelegator({
      spawn,
      timing: { pollMs: 10, authStallMs: 30 },
    });
    liveDelegators.push(delegator);
    const res = asCall(
      await createToolHandler(toolNamed("delegate"), cfg, delegator)({ prompt: "q" }),
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      reason: "unauthenticated",
      usage_known: false,
    });
    expect(res.structuredContent).not.toHaveProperty("session_id");
    expect(textOf(res)).not.toMatch(/session: conv-auth|follow_up|partial output begins/);
  });
});

describe("issue #148: saved records of runs that never ran a model turn", () => {
  const base = {
    runId: "run_auth148x",
    pid: process.pid,
    tool: "adversarial_review",
    lane: "read" as const,
    priority: "normal" as const,
    cwd: "/w",
    timeoutSec: 60,
    enqueuedAt: 1,
    state: "failed" as const,
    sessionId: "conv-init-only",
    failureKind: "unauthenticated" as const,
    error: "agy reported an authentication failure before the run started",
  };

  it("does not offer follow_up for an auth failure that ran no model turn", () => {
    const zeroTurn = renderRunRecord({ ...base, startedAt: 2, numTurns: 0 }, "n0nce");
    expect(zeroTurn).not.toContain("resumable:");
    const noTrace = renderRunRecord({ ...base, startedAt: 2 }, "n0nce");
    expect(noTrace).not.toContain("resumable:");
    const worked = renderRunRecord({ ...base, startedAt: 2, lastStep: 4 }, "n0nce");
    expect(worked).toMatch(/resumable: .*session_id conv-init-only/);
  });

  it("keeps follow_up for other failures that show work, even with a zero turn count", () => {
    const network = { ...base, failureKind: "network" as const, startedAt: 2 };
    expect(renderRunRecord({ ...network, numTurns: 0, lastStep: 4 }, "n0nce")).toMatch(
      /resumable: .*session_id conv-init-only/,
    );
    expect(renderRunRecord(network, "n0nce")).toMatch(/resumable:/);
    expect(renderRunRecord({ ...network, numTurns: 0 }, "n0nce")).not.toContain("resumable:");
  });

  it("reports a record with no start and no trace of work as not started", () => {
    const shown = renderRunRecord({ ...base, state: "interrupted" }, "n0nce");
    expect(shown).toContain("Nothing ran.");
    const legacyWorked = renderRunRecord({ ...base, state: "interrupted", lastStep: 3 }, "n0nce");
    expect(legacyWorked).not.toContain("Nothing ran.");
  });

  it("does not misclassify an idle stall as unauthenticated after a silent tool_call step", async () => {
    const out =
      `${JSON.stringify({ event: "init", init: { conversation_id: "conv-idle-tool" } })}\n` +
      `${JSON.stringify({
        event: "step_update",
        step_update: { step_index: 1, state: "running", step_type: "tool_call" },
      })}\n`;
    const agy = fakeAgy({
      neverExit: true,
      stdout: out,
      log: "WARN stray HTTP 401 Unauthorized\n",
    });
    const err = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 30, idleStallSec: 1, onSessionId: () => {} },
      testConfig,
      fullCaps,
      {
        spawn: agy.spawn,
        timing: { ...FAST_TIMING, pollMs: 10, authStallMs: 5_000, idleStallMs: 30 },
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).kind).toBe("agy_error");
    expect((err as AgyFailure).finishedReason).toBe("idle_stall");
  });
});

describe("issue #148: QuotaInventory single-flight, late-response guard, timer hygiene, and parseAgyError fast path", () => {
  it("deduplicates concurrent accountQuota calls and prevents a late response from overwriting a newer cache", async () => {
    let clock = 10_000;
    const resolvers: Array<(q: AccountQuota) => void> = [];
    const probe = vi.fn(
      () =>
        new Promise<AccountQuota>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const inv = new QuotaInventory(
      testConfig,
      fullCaps,
      new ModelRegistry(async () => LISTING),
      new CooldownRegistry(new MemoryCooldownStore(), () => clock),
      { accountQuota: probe, now: () => clock },
    );

    // Concurrent calls share one in-flight probe (single-flight).
    const first = inv.accountQuota(false);
    const second = inv.accountQuota(false);
    expect(probe).toHaveBeenCalledTimes(1);

    // A forced refresh starts a newer probe while the older one is still pending.
    const forced = inv.accountQuota(true);
    expect(probe).toHaveBeenCalledTimes(2);

    const newerQuota: AccountQuota = {
      available: false,
      reason: "Error: Please sign in to view account usage.",
    };
    resolvers[1]!(newerQuota);
    expect(await forced).toEqual(newerQuota);
    expect(inv.lastAccountQuota()).toEqual(newerQuota);

    // The older probe resolves late with stale available=true; it must NOT overwrite newerQuota.
    resolvers[0]!(AVAILABLE_QUOTA);
    await Promise.all([first, second]);
    expect(inv.lastAccountQuota()).toEqual(newerQuota);
  });

  it("clears the reap timeout and avoids killing an already-exited child under fake timers", async () => {
    vi.useFakeTimers();

    // Case 1: abort followed by quick child exit leaves zero leaked delay(remaining) timers.
    const ac1 = new AbortController();
    let resolveWait1!: (v: { code: number | null }) => void;
    const wait1 = new Promise<{ code: number | null }>((r) => (resolveWait1 = r));
    const p1 = runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, signal: ac1.signal },
      testConfig,
      fullCaps,
      {
        timing: { pollMs: 1000, graceMs: 15_000, killGraceMs: 5_000 },
        spawn: () => ({
          stdout: () => "",
          stderr: () => "",
          wait: () => wait1,
          kill: () => {
            setTimeout(() => resolveWait1({ code: null }), 10);
          },
        }),
      },
    ).catch((e: unknown) => e);

    ac1.abort();
    await vi.advanceTimersByTimeAsync(20);
    await p1;
    expect(vi.getTimerCount()).toBe(0);

    // Case 2: abort during async spawnFailure after child already exited must not kill or leak escalate timer.
    const ac2 = new AbortController();
    const kills2: string[] = [];
    const enoent = Object.assign(new Error("spawn agy ENOENT"), {
      code: "ENOENT",
      syscall: "spawn",
    });
    let resolveWait2!: (v: { code: number | null; error?: NodeJS.ErrnoException }) => void;
    const wait2 = new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>(
      (r) => (resolveWait2 = r),
    );
    const p2 = runAgy(
      { prompt: "q", cwd: process.cwd(), timeoutSec: 60, signal: ac2.signal },
      testConfig,
      fullCaps,
      {
        timing: { pollMs: 1000, graceMs: 15_000, killGraceMs: 5_000 },
        spawn: (): AgyProcess => ({
          stdout: () => "",
          stderr: () => "",
          wait: () => wait2,
          kill: (sig) => {
            kills2.push(sig);
          },
        }),
      },
    ).catch((e: unknown) => e);

    resolveWait2({ code: null, error: enoent });
    // Yield one microtask so proc.wait().then sets exited=true and pauses inside await stat(cwd).
    await Promise.resolve();
    ac2.abort();
    await p2;
    expect(kills2).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses a fast path in parseAgyError when AGY_ERROR: is absent without splitting stderr", () => {
    const splitSpy = vi.spyOn(String.prototype, "split");
    const bigStderr = "normal log line\n".repeat(10_000);
    expect(parseAgyError(bigStderr)).toBeUndefined();
    expect(splitSpy).not.toHaveBeenCalled();

    splitSpy.mockClear();
    expect(
      parseAgyError(
        'noise\n  AGY_ERROR: {"status":"UNAUTHENTICATED","code":401,"error_id":"e1"}\n',
      ),
    ).toEqual({
      status: "UNAUTHENTICATED",
      code: 401,
      errorId: "e1",
    });
    expect(splitSpy).not.toHaveBeenCalled();
  });

  it("uses conditional guidance in renderStatus upstream line when upstream fails auth with unknown login", () => {
    const { delegator } = makeDelegator();
    liveDelegators.push(delegator);
    const status = {
      ...delegator.status(),
      upstream: { kind: "unauthenticated" as const, failures: 2, holdSec: 0 },
    };
    const text = renderStatus(
      status,
      [{ id: "m1", name: "M1" }],
      "n",
      "2.11.0",
      "MCP",
      [],
      undefined,
      [],
      [],
      {
        login: {
          status: "unknown",
          reason: "Models are available, but the last 2 runs failed authentication.",
        },
      },
    );
    expect(text).toContain("the rest fail at once (Check sign-in in the same host.");
    expect(text).not.toContain("(run agy to sign in)");
  });
});

describe("issue #148: agy's normal startup log is not a login failure", () => {
  const timing = { ...FAST_TIMING, pollMs: 10, authStallMs: 40 };
  const request = { prompt: "q", cwd: "/repo", timeoutSec: 30, onSessionId: () => {} };
  const event = (value: unknown) => `${JSON.stringify(value)}\n`;

  /** A run whose log is `log` at once and whose answer comes after `answerMs`. */
  const slowRun = (log: string, answerMs: number) => {
    let out = event({ event: "init", init: { conversation_id: "conv-slow" } });
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const kills: string[] = [];
    const spawn: SpawnAgy = (_file, args) => {
      appendFileSync(valueOf(args, "--log-file")!, log);
      const timer = setTimeout(() => {
        out += event({
          event: "result",
          result: {
            conversation_id: "conv-slow",
            status: "SUCCESS",
            response: "slow answer",
            num_turns: 1,
          },
        });
        release();
      }, answerMs);
      return {
        stdout: () => out,
        stderr: () => "",
        wait: async () => {
          await hold;
          return { code: 0 };
        },
        kill: (sig) => {
          clearTimeout(timer);
          kills.push(sig);
          release();
        },
      };
    };
    return { spawn, kills };
  };

  it.each([
    ["the startup lines only", STARTUP_LOG],
    ["the startup lines and a successful login", STARTUP_LOG + SIGNED_IN_LOG],
    ["a startup line repeated after the login", STARTUP_LOG + SIGNED_IN_LOG + STARTUP_LOG],
    ["a rejected token that a login then replaced", "HTTP 401 Unauthorized\n" + SIGNED_IN_LOG],
  ])("lets a run with a slow first step finish after %s", async (_name, log) => {
    const agy = slowRun(log, 200);
    const res = await runAgy(request, testConfig, fullCaps, { spawn: agy.spawn, timing });
    expect(res.output).toBe("slow answer");
    expect(agy.kills).toEqual([]);
  });

  it.each([
    ["print mode's own verdict", STARTUP_LOG + SIGNED_OUT_LOG, "silent auth failed"],
    [
      "a token refused after the login",
      STARTUP_LOG + SIGNED_IN_LOG + "stream error: HTTP 401 Unauthorized\n",
      "401 Unauthorized",
    ],
  ])("still stops a run early on %s", async (_name, log, shown) => {
    const agy = slowRun(log, 5_000);
    const err = await runAgy(request, testConfig, fullCaps, { spawn: agy.spawn, timing }).catch(
      (e: unknown) => e,
    );
    expect(err).toMatchObject({ kind: "unauthenticated" });
    expect((err as AgyFailure).message).toContain(shown);
  });

  it("reports an idle stall of a signed-in run as a stall", async () => {
    const agy = slowRun(STARTUP_LOG + SIGNED_IN_LOG, 5_000);
    const err = await runAgy({ ...request, idleStallSec: 1 }, testConfig, fullCaps, {
      spawn: agy.spawn,
      timing: { ...timing, authStallMs: 5_000, idleStallMs: 40 },
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "agy_error", finishedReason: "idle_stall" });
  });

  // The cold and the resident path both name a timeout's cause through this function.
  it("finds no login cause for a timeout in a signed-in log, and keeps the real ones", () => {
    const causeOf = (trailingLog: string) =>
      classifyTimedOutCause({ envelope: null, stderr: "", trailingLog })?.kind;
    expect(causeOf(STARTUP_LOG)).toBeUndefined();
    expect(causeOf("HTTP 401 Unauthorized\n" + SIGNED_IN_LOG + STARTUP_LOG)).toBeUndefined();
    expect(causeOf(STARTUP_LOG + SIGNED_OUT_LOG)).toBe("unauthenticated");
    expect(causeOf(STARTUP_LOG + SIGNED_IN_LOG + "dial tcp: i/o timeout\n")).toBe("network");
    expect(causeOf(SIGNED_IN_LOG + "HTTP 401 Unauthorized\n")).toBe("unauthenticated");
  });

  it("still reads the same words outside the log as a login failure", () => {
    const stderr = "Error: You are not logged into Antigravity.";
    expect(classifyTimedOutCause({ envelope: null, stderr })?.kind).toBe("unauthenticated");
  });
});
