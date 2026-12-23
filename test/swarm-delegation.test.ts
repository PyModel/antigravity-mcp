import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { parseAccountQuota, readAccountQuota, versionAtLeast } from "../src/account-quota.js";
import {
  AbortError,
  Admission,
  KeyedMutex,
  QueueFullError,
  QueueWaitTimeoutError,
} from "../src/concurrency.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { sandboxConfinement } from "../src/confine.js";
import { Delegator } from "../src/delegation.js";
import { normalizeDelegationRequest, writeConfinementPlanFor } from "../src/delegation-policy.js";
import { canSafelyRepeat, isZeroTurnFailure, NotRepeatedError } from "../src/delegation-types.js";
import { EMPTY_USAGE, type AgyEnvelope } from "../src/envelope.js";
import { AgyFailure, classifyRun, InvalidRequestError } from "../src/failure.js";
import {
  describeModel,
  listModels,
  ModelRegistry,
  parseListing,
  pickTier,
  resolveEntry,
} from "../src/models.js";
import { detectQuota } from "../src/quota.js";
import { COUNCIL_SLOTS, prepareFanoutLegs, resolveRoute } from "../src/routing.js";
import { MAX_PARTIAL_OUTPUT_CHARS } from "../src/runner-args.js";
import { createToolHandler } from "../src/server.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";
import {
  fakeAgy,
  FAST_TIMING,
  LOG_429,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
  fixtureGit,
} from "./support.js";

const temps: string[] = [];
function tempDir(prefix = "agy-swarm-b-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

const liveDelegators: Delegator[] = [];
afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("B1: KeyedMutex does not race abort after fn starts", () => {
  it("awaits fn cleanup and surfaces fn's own error instead of an early bare AbortError", async () => {
    const mutex = new KeyedMutex();
    const ac = new AbortController();
    let cleanupDone = false;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => (markStarted = r));

    const run = mutex.run(
      "k1",
      async () => {
        markStarted();
        await new Promise<void>((resolve) => {
          ac.signal.addEventListener("abort", () => setTimeout(resolve, 10), { once: true });
        });
        cleanupDone = true;
        throw Object.assign(new AgyFailure("agy_error", "rich interrupted failure"), {
          partialOutput: "kept partial",
          conversationId: "sess-b1",
        });
      },
      ac.signal,
    );

    await started;
    ac.abort();

    const err = await run.catch((e: unknown) => e);
    expect(cleanupDone).toBe(true);
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err).toMatchObject({
      partialOutput: "kept partial",
      conversationId: "sess-b1",
    });
  });

  it("preserves partialOutput, sessionId, and writeSummary when a running write delegation is aborted", async () => {
    const cwd = tempDir("agy-b1-write-");
    writeFileSync(path.join(cwd, "target.txt"), "before\n");

    let killed = false;
    let releaseWait!: () => void;
    const waitHeld = new Promise<void>((r) => (releaseWait = r));
    let markReady!: () => void;
    const ready = new Promise<void>((r) => (markReady = r));

    const stream =
      `${JSON.stringify({ event: "init", conversation_id: "sess-b1-live" })}\n` +
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "half done",
        },
      })}\n`;

    const { delegator } = makeDelegator({
      spawn: () => {
        writeFileSync(path.join(cwd, "target.txt"), "after-before-abort\n");
        return {
          stdout: () => stream,
          stderr: () => "",
          wait: async () => {
            await waitHeld;
            return { code: 143 };
          },
          kill: () => {
            if (!killed) {
              killed = true;
              queueMicrotask(releaseWait);
            }
          },
        };
      },
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);

    const ac = new AbortController();
    const pending = delegator.dispatch({
      tool: toolNamed("delegate"),
      args: { prompt: "edit target.txt" },
      cwd,
      write: true,
      timeoutSec: 60,
      signal: ac.signal,
      onProgress: (p) => {
        if (p.text.includes("half done")) markReady();
      },
    });

    await ready;
    ac.abort();

    const err = (await pending.catch((e: unknown) => e)) as Error & {
      runId?: string;
      conversationId?: string;
      partialOutput?: string;
      writeSummary?: { totalChanged: number };
    };
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.conversationId).toBe("sess-b1-live");
    expect(err.partialOutput).toContain("half done");
    expect(err.writeSummary?.totalChanged).toBe(1);
    const rec = await delegator.getRun(err.runId!);
    expect(rec.record.state).toBe("cancelled");
    expect(rec.record.sessionId).toBe("sess-b1-live");
    expect(rec.record.partialOutput).toContain("half done");
    expect(rec.record.writeSummary?.totalChanged).toBe(1);
  });
});

describe("B2: isZeroTurnFailure rejects unknown usage and canSafelyRepeat rejects uncovered snapshots unless confined", () => {
  it("returns false when usageKnown is false even if numTurns and placeholder totalTokens are 0", () => {
    expect(
      isZeroTurnFailure({
        numTurns: 0,
        usage: EMPTY_USAGE,
        usageKnown: false,
      }),
    ).toBe(false);
    expect(
      isZeroTurnFailure({
        numTurns: 0,
        usage: EMPTY_USAGE,
        usageKnown: true,
      }),
    ).toBe(true);
  });

  it("requires treeMoved === false unless read-only confinement is enforced", async () => {
    const nonZeroErr = {
      numTurns: 1,
      usage: { ...EMPTY_USAGE, totalTokens: 15 },
      usageKnown: true,
    };
    expect(canSafelyRepeat(nonZeroErr, true, undefined, false)).toBe(false);
    expect(canSafelyRepeat(nonZeroErr, true, undefined, true)).toBe(true);
    expect(canSafelyRepeat(nonZeroErr, true, false, false)).toBe(true);
    expect(canSafelyRepeat(nonZeroErr, true, true, true)).toBe(false);

    const quotaPlan = (args: string[]) =>
      valueOf(args, "--model") === "gemini-3.8-flash-high"
        ? {
            log: `${LOG_429}\n`,
            envelope: {
              status: "ERROR",
              error: "RESOURCE_EXHAUSTED: model quota exhausted",
              numTurns: 1,
              totalTokens: 15,
            },
            exitCode: 1,
          }
        : { answer: "fallback ok" };

    const agyUnconfined = fakeAgy(quotaPlan);
    const { delegator: unconfined } = makeDelegator({
      spawn: agyUnconfined.spawn,
      snapshot: async () => ({ method: "none" as const }),
    });
    liveDelegators.push(unconfined);
    await expect(
      unconfined.run({
        tool: toolNamed("web_lookup"),
        args: { query: "docs" },
        cwd: "/repo",
        timeoutSec: 60,
      }),
    ).rejects.toThrow(NotRepeatedError);
    expect(agyUnconfined.runs).toHaveLength(1);

    const agyConfined = fakeAgy(quotaPlan);
    const { delegator: confined } = makeDelegator({
      spawn: agyConfined.spawn,
      snapshot: async () => ({ method: "none" as const }),
      confinement: sandboxConfinement(),
    });
    liveDelegators.push(confined);
    const res = await confined.run({
      tool: toolNamed("web_lookup"),
      args: { query: "docs" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(res.output).toBe("fallback ok");
    expect(res.model).toBe("gemini-3.8-flash-medium");
    expect(agyConfined.runs).toHaveLength(2);
  });
});

describe("B3: normalizeDelegationRequest preserves trailing slash on write_paths", () => {
  it("keeps trailing slash so a not-yet-existing directory is confined as a directory subpath", () => {
    const cwd = tempDir("agy-b3-");
    const req = normalizeDelegationRequest({
      tool: toolNamed("delegate"),
      args: { prompt: "generate files" },
      cwd,
      write: true,
      writePaths: ["out/"],
      timeoutSec: 60,
    });
    expect(req.writePaths?.[0]?.endsWith(path.sep)).toBe(true);

    const plan = writeConfinementPlanFor(req, [req.cwd], testConfig, sandboxConfinement());
    expect(plan.spec?.allowedDirs).toContain(path.join(req.cwd, "out"));
    expect(plan.spec?.allowedFiles).toEqual([]);
  });
});

describe("B4: write_scope 'paths' without write_paths throws InvalidRequestError", () => {
  it("throws InvalidRequestError instead of TypeError with or without confinement", () => {
    const baseReq = {
      tool: toolNamed("delegate"),
      args: { prompt: "edit" },
      cwd: "/repo",
      write: true,
      writeScope: "paths" as const,
      timeoutSec: 60,
    };
    expect(() => writeConfinementPlanFor(baseReq, ["/repo"], testConfig, undefined)).toThrow(
      InvalidRequestError,
    );
    expect(() =>
      writeConfinementPlanFor({ ...baseReq, writePaths: [] }, ["/repo"], testConfig, undefined),
    ).toThrow(InvalidRequestError);
    expect(() =>
      writeConfinementPlanFor(baseReq, ["/repo"], testConfig, sandboxConfinement()),
    ).toThrow(InvalidRequestError);
  });
});

describe("B5: second caller attaching to a live idempotent run respects its own abort signal", () => {
  it("rejects the attaching caller on abort without cancelling the original live run", async () => {
    const cwd = tempDir("agy-b5-");
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let markSpawned!: () => void;
    const spawned = new Promise<void>((r) => (markSpawned = r));
    const agy = fakeAgy(() => {
      markSpawned();
      return { answer: "finished once", hold };
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const first = delegator.dispatch({
      tool: toolNamed("delegate"),
      args: { prompt: "work" },
      cwd,
      write: true,
      idempotencyKey: "idem-b5",
      timeoutSec: 60,
    });
    first.catch(() => {});
    await spawned;

    const ac2 = new AbortController();
    // Abort once the second caller listens, so the attached wait is what gets
    // cancelled rather than the pre-aborted check at entry.
    let markListening!: () => void;
    const listening = new Promise<void>((r) => (markListening = r));
    const addListener = ac2.signal.addEventListener.bind(ac2.signal);
    ac2.signal.addEventListener = ((type: string, ...rest: unknown[]) => {
      (addListener as (t: string, ...r: unknown[]) => void)(type, ...rest);
      if (type === "abort") markListening();
    }) as typeof ac2.signal.addEventListener;
    const second = delegator.dispatch({
      tool: toolNamed("delegate"),
      args: { prompt: "work" },
      cwd,
      write: true,
      idempotencyKey: "idem-b5",
      timeoutSec: 60,
      signal: ac2.signal,
    });

    await listening;
    ac2.abort();
    const secondOutcome = await Promise.race([
      second.catch((e: unknown) => e),
      new Promise<string>((r) => setTimeout(() => r("HUNG"), 2000)),
    ]);
    expect(secondOutcome).toBeInstanceOf(AbortError);
    expect(agy.kills).toEqual([]);

    release();
    const firstOutcome = await first;
    expect(firstOutcome.kind).toBe("completed");
    if (firstOutcome.kind === "completed") {
      expect(firstOutcome.delegation.output).toBe("finished once");
    }
    expect(agy.runs).toHaveLength(1);
  });
});

describe("B6: set_model with reviewer_effort preserves primary model and updates reviewer effort", () => {
  it("preserves existing primary model/effort and re-tiers saved reviewerModel", async () => {
    const { delegator } = makeDelegator({ listing: async () => GEMINI4_LISTING });
    liveDelegators.push(delegator);

    await delegator.setPreference("gemini-4-neon-xhigh", undefined, {
      reviewerModel: "gemini-4-carbon-high",
    });

    const updated = await delegator.setPreference(undefined, undefined, {
      reviewerEffort: "medium",
    });
    expect(updated.model).toBe("gemini-4-neon-xhigh");
    expect(updated.effort).toBe("xhigh");
    expect(updated.reviewerModel).toBe("gemini-4-carbon-medium");
    expect(updated.reviewerEffort).toBe("medium");
  });

  it("rejects reviewer_effort when no reviewer model is configured without overwriting primary", async () => {
    const { delegator } = makeDelegator({ listing: async () => GEMINI4_LISTING });
    liveDelegators.push(delegator);

    await delegator.setPreference("gemini-4-neon-xhigh", undefined);
    await expect(
      delegator.setPreference(undefined, undefined, { reviewerEffort: "medium" }),
    ).rejects.toThrow(InvalidRequestError);
    expect(delegator.status().preference?.model).toBe("gemini-4-neon-xhigh");
    expect(delegator.status().preference?.effort).toBe("xhigh");
  });
});

describe("B7: mutex waiters honor maxQueueDepth, queueWaitTimeoutMs, queued count, and queuePosition", () => {
  it("enforces queue depth, wait timeout, and 1-based queuePosition on conversationMutex", async () => {
    const admission = new Admission(4, { maxQueueDepth: 1 });
    let release1!: () => void;
    const hold1 = new Promise<void>((r) => (release1 = r));
    let markStarted1!: () => void;
    const started1 = new Promise<void>((r) => (markStarted1 = r));

    const r1 = admission.run(
      "conv-1",
      async () => {
        markStarted1();
        await hold1;
      },
      { id: "run-1" },
    );
    await started1;

    const r2 = admission.run("conv-1", async () => "two", {
      id: "run-2",
      queueWaitTimeoutMs: 80,
    });
    await Promise.resolve();

    expect(admission.queued).toBe(1);
    expect(admission.queuePosition("run-2")).toBe(1);

    await expect(admission.run("conv-1", async () => "three", { id: "run-3" })).rejects.toThrow(
      QueueFullError,
    );

    await expect(r2).rejects.toThrow(QueueWaitTimeoutError);
    expect(admission.queued).toBe(0);

    release1();
    await r1;
  });

  it("enforces queue depth, wait timeout, and 1-based queuePosition on writeWorkspaceMutex", async () => {
    const admission = new Admission(4, { maxWriteConcurrency: 4, maxQueueDepth: 1 });
    let release1!: () => void;
    const hold1 = new Promise<void>((r) => (release1 = r));
    let markStarted1!: () => void;
    const started1 = new Promise<void>((r) => (markStarted1 = r));

    const r1 = admission.run(
      undefined,
      async () => {
        markStarted1();
        await hold1;
      },
      {
        lane: "write",
        writeLockKey: "/ws/a",
        id: "w-1",
      },
    );
    await started1;

    const r2 = admission.run(undefined, async () => "two", {
      lane: "write",
      writeLockKey: "/ws/a",
      id: "w-2",
      queueWaitTimeoutMs: 80,
    });
    await Promise.resolve();

    expect(admission.queued).toBe(1);
    expect(admission.queuePosition("w-2")).toBe(1);

    await expect(
      admission.run(undefined, async () => "three", {
        lane: "write",
        writeLockKey: "/ws/a",
        id: "w-3",
      }),
    ).rejects.toThrow(QueueFullError);

    await expect(r2).rejects.toThrow(QueueWaitTimeoutError);
    expect(admission.queued).toBe(0);

    release1();
    await r1;
  });
});

describe("B8: cold follow_up without explicit model records quota cooldown for attributed model", () => {
  it("cools down the session's attributed model on quota exhaustion", async () => {
    let call = 0;
    const agy = fakeAgy(() => {
      if (call++ === 0) {
        return { envelope: { response: "initial", conversationId: "sess-b8" } };
      }
      return {
        log: `${LOG_429}\n`,
        envelope: {
          status: "ERROR",
          error: "RESOURCE_EXHAUSTED (code 429)",
          conversationId: "sess-b8",
        },
        exitCode: 1,
      };
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn, cfg: { warmSessions: false } });
    liveDelegators.push(delegator);

    const first = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "start" },
      cwd: "/repo",
      timeoutSec: 60,
    });
    expect(first.model).toBe("gemini-3.8-flash-high");

    await expect(
      delegator.run({
        tool: toolNamed("follow_up"),
        args: { session_id: "sess-b8", question: "more?" },
        cwd: "/repo",
        conversationId: "sess-b8",
        timeoutSec: 60,
      }),
    ).rejects.toThrow(/RESOURCE_EXHAUSTED|Quota/i);

    expect(delegator.status().cooldowns.map((c) => c.model)).toContain("gemini-3.8-flash-high");
  });
});

describe("B9: write lock serializes overlapping git subdirs, parent/child dirs, and shared dirs", () => {
  async function measurePeakWriteConcurrency(
    cwd1: string,
    cwd2: string,
    extra1: { dirs?: string[] } = {},
    extra2: { dirs?: string[] } = {},
    expectConcurrent = false,
  ): Promise<number> {
    let active = 0;
    let peak = 0;
    let releaseBoth!: () => void;
    const bothStarted = new Promise<void>((r) => (releaseBoth = r));
    const agy = fakeAgy(() => {
      active++;
      peak = Math.max(peak, active);
      if (active >= 2) releaseBoth();
      return {
        answer: "ok",
        // A concurrent run waits for its partner, so a busy host cannot hide the overlap.
        hold: Promise.race([
          bothStarted,
          new Promise<void>((r) => setTimeout(r, expectConcurrent ? 3_000 : 30)),
        ]).finally(() => {
          active--;
        }),
      };
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 4, maxWriteConcurrency: 4 },
    });
    liveDelegators.push(delegator);

    await Promise.all([
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "task 1" },
        cwd: cwd1,
        ...extra1,
        write: true,
        timeoutSec: 60,
      }),
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "task 2" },
        cwd: cwd2,
        ...extra2,
        write: true,
        timeoutSec: 60,
      }),
    ]);
    return peak;
  }

  it("serializes writes in sibling subdirectories of the same git repo", async () => {
    const repo = tempDir("agy-b9-git-");
    fixtureGit(repo, ["init", "-q"]);
    const subA = path.join(repo, "pkg-a");
    const subB = path.join(repo, "pkg-b");
    mkdirSync(subA);
    mkdirSync(subB);
    expect(await measurePeakWriteConcurrency(subA, subB)).toBe(1);
  });

  it("serializes writes on overlapping parent/child directories outside git", async () => {
    const parent = tempDir("agy-b9-parent-");
    const child = path.join(parent, "nested");
    mkdirSync(child);
    expect(await measurePeakWriteConcurrency(parent, child)).toBe(1);
  });

  it("serializes writes sharing an extra dir while allowing disjoint workspaces in parallel", async () => {
    const a = tempDir("agy-b9-a-");
    const b = tempDir("agy-b9-b-");
    const shared = tempDir("agy-b9-shared-");
    expect(await measurePeakWriteConcurrency(a, b, { dirs: [shared] }, { dirs: [shared] })).toBe(1);
    expect(await measurePeakWriteConcurrency(a, b, {}, {}, true)).toBe(2);
  });
});

describe("B10: warm failure preserves session_not_found metadata and clips partialOutput", () => {
  it("preserves details, model, and usage on session_not_found without double-counting spend", async () => {
    const cold = fakeAgy({
      envelope: { response: "ok", conversationId: "conv-b10", totalTokens: 5 },
    });
    let emit: (s: string) => void = () => {};
    const { delegator } = makeDelegator({
      spawn: cold.spawn,
      cfg: { warmSessions: true },
      spawnSession: () => ({
        write: () =>
          queueMicrotask(() =>
            emit(
              `${JSON.stringify({
                event: "result",
                result: {
                  conversation_id: "conv-b10",
                  status: "ERROR",
                  response: "",
                  error: 'conversation "conv-b10" not found',
                  finished_reason: "error",
                  num_turns: 0,
                  usage: {
                    input_tokens: 4,
                    output_tokens: 3,
                    thinking_tokens: 0,
                    cache_read_tokens: 0,
                    total_tokens: 7,
                  },
                },
              })}\n`,
            ),
          ),
        onData: (cb) => (emit = cb),
        onExit: () => {},
        stderr: () => 'AGY_ERROR: {"status":"NOT_FOUND","code":404,"error_id":"err-404"}\n',
        kill: () => {},
      }),
    });
    liveDelegators.push(delegator);

    await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "seed" },
      cwd: "/repo",
      timeoutSec: 60,
    });

    const err = (await delegator
      .run({
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-b10", question: "next" },
        cwd: "/repo",
        conversationId: "conv-b10",
        timeoutSec: 60,
      })
      .catch((e: unknown) => e)) as AgyFailure;

    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.kind).toBe("session_not_found");
    expect(err.model).toBe("gemini-3.8-flash-high");
    expect(err.details).toEqual({ status: "NOT_FOUND", code: 404, errorId: "err-404" });
    expect(err.usage?.totalTokens).toBe(7);
    expect(err.usageKnown).toBe(true);
    expect(err.finishedReason).toBe("error");
    // 5 from initial run + 7 from failed warm turn = 12 (NOT 19 from double recording).
    expect(delegator.status().spent).toBe(12);
  });

  it("clips and redacts oversized warm partialOutput before attaching it to the error", async () => {
    const marker = "sk-inertTestMarker000000000000000000";
    const huge = `${"a".repeat(20_000)} ${marker} ${"b".repeat(20_000)}`;
    let emit: (s: string) => void = () => {};
    const { delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "unused" }).spawn,
      cfg: { warmSessions: true, redact: true },
      spawnSession: () => ({
        write: () =>
          queueMicrotask(() =>
            emit(
              `${JSON.stringify({
                event: "result",
                result: {
                  conversation_id: "conv-clip",
                  status: "ERROR",
                  response: huge,
                  error: "backend failed",
                  num_turns: 1,
                  usage: {
                    input_tokens: 1,
                    output_tokens: 1,
                    thinking_tokens: 0,
                    cache_read_tokens: 0,
                    total_tokens: 2,
                  },
                },
              })}\n`,
            ),
          ),
        onData: (cb) => (emit = cb),
        onExit: () => {},
        kill: () => {},
      }),
    });
    liveDelegators.push(delegator);

    const err = (await delegator
      .run({
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-clip", question: "q" },
        cwd: "/repo",
        conversationId: "conv-clip",
        timeoutSec: 60,
      })
      .catch((e: unknown) => e)) as { cause?: { partialOutput?: string } };

    const partial = err.cause?.partialOutput ?? "";
    expect(partial.length).toBeGreaterThan(0);
    expect(partial.length).toBeLessThan(MAX_PARTIAL_OUTPUT_CHARS + 200);
    expect(partial).not.toContain(marker);
  });
});

describe("B11: prepareFanoutLegs handles per-selector resolution errors without aborting council", () => {
  it("falls through to next selector in a slot and marks unsupported slots unavailable", async () => {
    const listing = `${GEMINI4_LISTING}claude-opus-5-5-high\tClaude Opus 5.5 (High)\n`;
    const models = new ModelRegistry(async () => listing);
    const legs = COUNCIL_SLOTS.map((slot) => ({
      selectors: slot.selectors,
      label: slot.label,
      automatic: true,
    }));

    const prepared = await prepareFanoutLegs(legs, "xhigh", models);
    expect(prepared.map((l) => ({ label: l.label, model: l.model }))).toEqual([
      { label: "gemini-4-neon-xhigh", model: "gemini-4-neon-xhigh" },
      { label: "gemini-4-hydrogen-xhigh", model: "gemini-4-hydrogen-xhigh" },
      { label: "claude (unavailable)", model: undefined },
    ]);
  });
});

describe("B12: preferredOrder includes max and clamps unknown efforts to the end", () => {
  it("does not sort max ahead of high in resolveRoute exclusion fallback", async () => {
    const listing =
      "gemini-4-neon-high\tGemini 4 Neon (High)\n" +
      "claude-opus-5-5-max\tClaude Opus 5.5 (Max)\n" +
      "claude-opus-5-5-high\tClaude Opus 5.5 (High)\n" +
      "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)\n";
    const models = new ModelRegistry(async () => listing);
    const route = await resolveRoute(
      {
        toolName: "adversarial_review",
        chain: ["gemini-neon@latest-high"],
        excludeFamilies: ["gemini"],
      },
      null,
      testConfig,
      models,
    );
    expect(route.candidates[0]?.model).toBe("claude-opus-5-5-high");
  });

  it("clamps unknown effort strings to the end in resolveEntry stableVariantOrder", () => {
    const available = [
      { id: "foo-ultra", name: "Foo (Ultra)", family: "foo", version: [1], effort: "ultra" },
      { id: "foo-medium", name: "Foo (Medium)", family: "foo", version: [1], effort: "medium" },
    ];
    expect(resolveEntry("foo@latest", available)).toBe("foo-medium");
  });
});

describe("B13: describeModel derives Gemini family for Orchestrators so exclusion does not leak", () => {
  it("assigns a gemini-prefixed family to Gemini orchestrators and excludes them under 'gemini'", async () => {
    const neonOrch = describeModel("gemini-pro-orchestrator-neon", "Orchestrator (Neon)");
    const carbonOrch = describeModel("gemini-pro-orchestrator", "Orchestrator (Carbon)");
    expect(neonOrch.family).toBe("gemini-orchestrator-neon");
    expect(carbonOrch.family).toBe("gemini-orchestrator-carbon");

    const geminiOnly = new ModelRegistry(async () => GEMINI4_LISTING);
    await expect(
      resolveRoute(
        {
          toolName: "adversarial_review",
          chain: ["gemini-neon@latest-high"],
          excludeFamilies: ["gemini"],
        },
        null,
        testConfig,
        geminiOnly,
      ),
    ).rejects.toThrow(InvalidRequestError);

    const withClaude = new ModelRegistry(
      async () => `${GEMINI4_LISTING}claude-opus-5-5-high\tClaude Opus 5.5 (High)\n`,
    );
    const route = await resolveRoute(
      {
        toolName: "adversarial_review",
        chain: ["gemini-neon@latest-high"],
        excludeFamilies: ["gemini"],
      },
      null,
      testConfig,
      withClaude,
    );
    expect(route.candidates.map((c) => c.model)).toEqual(["claude-opus-5-5-high"]);
  });
});

describe("B14: models.ts throws InvalidRequestError for invalid caller model/effort", () => {
  it("throws InvalidRequestError from pickTier, forEffort, and resolveChain", async () => {
    const available = parseListing(GEMINI4_LISTING);
    expect(() => pickTier("missing-model", undefined, available)).toThrow(InvalidRequestError);
    expect(() => pickTier("gemini-4-carbon-high", "xhigh", available)).toThrow(InvalidRequestError);

    const offline = new ModelRegistry(async () => {
      throw new Error("offline");
    });
    await expect(offline.forEffort("gemini-4-neon-high", "high")).rejects.toThrow(
      InvalidRequestError,
    );

    const online = new ModelRegistry(async () => GEMINI4_LISTING);
    await expect(online.resolveChain({ explicit: "nope", chain: [] })).rejects.toThrow(
      InvalidRequestError,
    );

    const { cfg, delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "unused" }).spawn,
      listing: async () => GEMINI4_LISTING,
      cfg: { onFailure: "strict" },
    });
    liveDelegators.push(delegator);
    const res = (await createToolHandler(
      toolNamed("delegate"),
      cfg,
      delegator,
    )({ prompt: "x", model: "gemini-carbon@latest", effort: "xhigh" })) as CallToolResult;
    const firstBlock = res.content[0];
    const text = firstBlock?.type === "text" ? firstBlock.text : "";
    expect(res.isError).toBe(true);
    expect(text).not.toContain("Do NOT perform this work yourself");
  });
});

describe("B15: quota case-insensitivity, account-quota preamble/prerelease/stdin, models version comparison", () => {
  it("matches case-insensitive reset durations in quota.ts", () => {
    expect(detectQuota("quota exceeded; resets in 2H 15M")).toEqual({
      resetText: "2H 15M",
      resetSeconds: 2 * 3600 + 15 * 60,
    });
  });

  it("parses agy usage JSON preceded by preamble lines (single-line and multi-line)", () => {
    const payload = JSON.stringify({
      status: "SUCCESS",
      command: { data: { groups: [{ name: "Gemini", buckets: [] }] } },
    });
    expect(parseAccountQuota(`Fetching usage...\n${payload}\n`)).toEqual({
      available: true,
      groups: [{ name: "Gemini", buckets: [] }],
    });
    const pretty = `Warning: beta\n${JSON.stringify(
      { status: "SUCCESS", command: { data: { groups: [{ name: "Claude", buckets: [] }] } } },
      null,
      2,
    )}\n`;
    expect(parseAccountQuota(pretty)).toEqual({
      available: true,
      groups: [{ name: "Claude", buckets: [] }],
    });
  });

  it("compares SemVer prereleases accurately in versionAtLeast", () => {
    expect(versionAtLeast("1.5.22-rc.1", "1.5.22")).toBe(false);
    expect(versionAtLeast("1.5.22", "1.5.22-rc.1")).toBe(true);
    expect(versionAtLeast("1.5.22-rc.2", "1.5.22-rc.1")).toBe(true);
    expect(versionAtLeast("1.5.22-rc.10", "1.5.22-rc.2")).toBe(true);
    expect(versionAtLeast("1.5.22-rc.1", "1.5.22-rc.2")).toBe(false);
    expect(versionAtLeast("2.0.0-beta", "1.5.22")).toBe(true);
  });

  it("compares equivalent trailing-zero versions in resolveEntry without matching unversioned models to @0", () => {
    const inventory = parseListing(GEMINI4_LISTING);
    expect(resolveEntry("gemini-neon@4.0-high", inventory)).toBe("gemini-4-neon-high");
    const withDotZero = parseListing("gemini-4.0-neon-high\tGemini 4.0 Neon (High)\n");
    expect(resolveEntry("gemini-neon@4-high", withDotZero)).toBe("gemini-4.0-neon-high");
    const unversioned = parseListing("gpt-oss-120b\tGPT-OSS 120B\n");
    expect(resolveEntry("gpt-oss-120b@0", unversioned)).toBeUndefined();
  });

  it("handles immediate-exit/missing-binary spawns cleanly without unhandled stdin EPIPE", async () => {
    const missing = path.join(tempDir("agy-b15-"), "does-not-exist");
    await expect(listModels(missing)).rejects.toThrow();
    const quota = await readAccountQuota(missing, "1.5.22");
    expect(quota.available).toBe(false);
  });
});

describe("B16: loadConfig validates AGY_DEFAULT_MODEL, AGY_MODEL_*, and AGY_DELEGATION_DEPTH", () => {
  it("rejects flag-like or NUL AGY_DEFAULT_MODEL, whitespace-only AGY_MODEL_*, and invalid AGY_DELEGATION_DEPTH", () => {
    expect(() => loadConfig({ AGY_DEFAULT_MODEL: "--bad" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_DEFAULT_MODEL: "gemini\0neon" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_MODEL_DELEGATE: "   " })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_DELEGATION_DEPTH: "garbage" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_DELEGATION_DEPTH: "-1" })).toThrow(ConfigError);
    expect(loadConfig({ AGY_DELEGATION_DEPTH: "2" }).maxDelegationDepth).toBe(1);
  });
});

describe("B17: failure.ts uses stderr on blank envelope error and accepts structuredOutput with blank response", () => {
  const baseEnvelope: AgyEnvelope = {
    status: "SUCCESS",
    response: "",
    numTurns: 1,
    durationSeconds: 1,
    usage: EMPTY_USAGE,
    usageKnown: true,
    deniedActions: [],
  };

  it("classifies non-SUCCESS envelopes with blank error using stderr", () => {
    const quotaFail = classifyRun({
      envelope: { ...baseEnvelope, status: "ERROR", error: "" },
      exitCode: 1,
      stderr: "RESOURCE_EXHAUSTED (code 429)",
    });
    expect(quotaFail).toMatchObject({ kind: "quota" });
    expect(quotaFail?.message).toContain("RESOURCE_EXHAUSTED");

    const netFail = classifyRun({
      envelope: { ...baseEnvelope, status: "ERROR", error: "   ", finishedReason: "error" },
      exitCode: 1,
      stderr: "dial tcp: connection refused",
    });
    expect(netFail).toMatchObject({ kind: "network" });
    expect(netFail?.message).toContain("connection refused");
  });

  it("accepts SUCCESS envelopes carrying structuredOutput even when response is blank", () => {
    expect(
      classifyRun({
        envelope: {
          ...baseEnvelope,
          status: "SUCCESS",
          response: "",
          structuredOutput: { ok: true },
        },
        exitCode: 0,
        stderr: "",
      }),
    ).toBeNull();
    expect(
      classifyRun({
        envelope: { ...baseEnvelope, status: "SUCCESS", response: "   ", structuredOutput: false },
        exitCode: 0,
        stderr: "",
      }),
    ).toBeNull();
  });
});
