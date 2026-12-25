import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { unavailableConfinement } from "../src/confine.js";
import { Delegator } from "../src/delegation.js";
import { parseEnvelope } from "../src/envelope.js";
import {
  classifyRun,
  classifyTimedOutCause,
  parseAgyError,
  reportsPrintTimeout,
} from "../src/failure.js";
import { ModelRegistry } from "../src/models.js";
import { runAgy, type SpawnAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { TOOLS_BY_NAME } from "../src/tools.js";
import { type SessionProcess, type SpawnSession } from "../src/warm.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";
import {
  FAST_TIMING,
  fakeAgy,
  fixtureGit,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";

/**
 * Adapted from the `agy 1.6.4` recording in `agy-contract.test.ts`: same shapes, with
 * the issue's 10-minute limit, token counts and a partial answer.
 */
const AGY_1_6_4_PRINT_TIMEOUT_ERROR =
  "print timeout after 10m0s with the turn still in progress; the response is partial";
const AGY_1_6_4_PRINT_TIMEOUT_STDERR = [
  "[agy] print timeout after 10m0s with turn in progress; returning partial output",
  `error: ${AGY_1_6_4_PRINT_TIMEOUT_ERROR}`,
  `AGY_ERROR: ${JSON.stringify({
    short_error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
    status: "DEADLINE_EXCEEDED",
    retryable: false,
    reason: "print_timeout",
  })}`,
].join("\n");

const AGY_1_6_4_PRINT_TIMEOUT_STREAM = [
  JSON.stringify({ event: "init", conversation_id: "sess-197-video" }),
  JSON.stringify({
    event: "step_update",
    step_update: {
      conversation_id: "sess-197-video",
      step_index: 2,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "Analyzed first segment before stall.",
      usage: { input_tokens: 37983, output_tokens: 1961, total_tokens: 39944 },
    },
  }),
  JSON.stringify({
    event: "result",
    result: {
      conversation_id: "sess-197-video",
      status: "ERROR",
      response: "",
      error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
      duration_seconds: 600,
      num_turns: 0,
      usage: { input_tokens: 37983, output_tokens: 1961, total_tokens: 39944 },
      finished_reason: "print_timeout",
    },
  }),
].join("\n");

const RELAY = path.join(
  import.meta.dirname,
  "..",
  "skills",
  "antigravity-mcp",
  "scripts",
  "relay.mjs",
);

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

describe("issue #197: print_timeout DEADLINE_EXCEEDED classification", () => {
  it("parses reason and short_error from AGY_ERROR and keeps agy 1.6.4 print_timeout out of network failures", () => {
    const parsed = parseAgyError(AGY_1_6_4_PRINT_TIMEOUT_STDERR);
    expect(parsed).toEqual({
      status: "DEADLINE_EXCEEDED",
      retryable: false,
      reason: "print_timeout",
      shortError: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
    });

    const envelope = parseEnvelope(AGY_1_6_4_PRINT_TIMEOUT_STREAM);
    expect(classifyTimedOutCause({ envelope, stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR })).toBeNull();
    expect(
      classifyRun({ envelope, exitCode: 3, stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR })?.kind,
    ).toBe("agy_error");
  });

  it("handles older bare DEADLINE_EXCEEDED and future retryable print_timeout shapes without classifying them as network", () => {
    const ptEnvelope = parseEnvelope(
      JSON.stringify({
        status: "ERROR",
        response: "",
        error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
        finished_reason: "print_timeout",
      }),
    );

    // Older agy without reason/short_error on a timed-out run
    expect(
      classifyTimedOutCause({
        envelope: ptEnvelope,
        stderr: 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED"}',
      }),
    ).toBeNull();
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr:
          "[agy] print timeout after 10m0s with turn in progress; returning partial output\n" +
          'AGY_ERROR: {"code":4,"retryable":false}',
      }),
    ).toBeNull();

    // Hypothetical future agy marking print_timeout as retryable
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr:
          'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true,"reason":"print_timeout"}',
      }),
    ).toBeNull();
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr:
          'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true,"short_error":"print timeout after 5m"}',
      }),
    ).toBeNull();
    expect(
      classifyTimedOutCause({
        envelope: ptEnvelope,
        stderr: 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true}',
      }),
    ).toBeNull();
  });

  it("preserves network and quota classification for non-print-timeout DEADLINE_EXCEEDED and genuine underlying causes", () => {
    const nonTimeoutEnv = parseEnvelope(
      JSON.stringify({ status: "ERROR", response: "", error: "the request failed" }),
    );
    expect(
      classifyRun({
        envelope: nonTimeoutEnv,
        exitCode: 1,
        stderr: 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED"}',
      })?.kind,
    ).toBe("network");
    expect(
      classifyRun({
        envelope: nonTimeoutEnv,
        exitCode: 1,
        stderr: 'AGY_ERROR: {"code":4}',
      })?.kind,
    ).toBe("network");

    // Upstream retryable RPC timeout (no print_timeout envelope) stays network.
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr: 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true}',
      })?.kind,
    ).toBe("network");
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr:
          'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","retryable":true,"short_error":"upstream RPC deadline exceeded"}',
      }),
    ).toMatchObject({
      kind: "network",
      message: expect.stringContaining("upstream RPC deadline exceeded"),
    });
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr: 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","reason":"upstream_timeout"}',
      })?.kind,
    ).toBe("network");

    // Non-deadline structured error whose short_error mentions print timeout stays quota.
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr:
          'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429,"short_error":"quota exceeded before print timeout after 10m"}',
      })?.kind,
    ).toBe("quota");

    // Real underlying network/billing/unavailable/quota causes are NOT hidden behind generic print timeout text.
    const ptEnvelope = parseEnvelope(
      JSON.stringify({
        status: "ERROR",
        response: "",
        error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
        finished_reason: "print_timeout",
      }),
    );
    const dialCause = classifyTimedOutCause({
      envelope: ptEnvelope,
      stderr: `Post "https://example.invalid": dial tcp 1.2.3.4:443: i/o timeout\n${AGY_1_6_4_PRINT_TIMEOUT_STDERR}`,
    });
    expect(dialCause).toMatchObject({
      kind: "network",
      message: expect.stringContaining("dial tcp 1.2.3.4:443: i/o timeout"),
    });

    const billingCause = classifyTimedOutCause({
      envelope: ptEnvelope,
      stderr:
        'Organization prepaid wallet is empty\nAGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}',
    });
    expect(billingCause).toMatchObject({
      kind: "billing",
      message: expect.stringContaining("Organization prepaid wallet is empty"),
    });

    const unavailableCause = classifyTimedOutCause({
      envelope: ptEnvelope,
      stderr:
        'AGY_ERROR: {"status":"UNAVAILABLE","code":503,"short_error":"upstream service unavailable"}',
    });
    expect(unavailableCause).toMatchObject({
      kind: "network",
      message: expect.stringContaining("upstream service unavailable"),
    });

    const logQuotaCause = classifyTimedOutCause({
      envelope: ptEnvelope,
      stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR,
      trailingLog: "starting turn\nRESOURCE_EXHAUSTED (code 429)\nshutting down",
    });
    expect(logQuotaCause).toEqual({
      kind: "quota",
      message: "RESOURCE_EXHAUSTED (code 429)",
    });
  });

  it.each([{}, { retryable: false }, { retryable: true }])(
    "keeps an unexplained upstream deadline as network when agy did not report its own (%o)",
    (extra) => {
      const stderr = `AGY_ERROR: ${JSON.stringify({ status: "DEADLINE_EXCEEDED", code: 4, ...extra })}`;
      // The bridge stopped the run, so agy never reported a print timeout.
      expect(classifyTimedOutCause({ envelope: null, stderr })?.kind).toBe("network");
      // agy timed out, but its envelope names the upstream call.
      const envelope = parseEnvelope(
        JSON.stringify({
          status: "ERROR",
          response: "",
          error: "upstream RPC deadline exceeded",
          finished_reason: "print_timeout",
        }),
      );
      expect(classifyTimedOutCause({ envelope, stderr })).toEqual({
        kind: "network",
        message: "upstream RPC deadline exceeded",
      });
    },
  );

  it("finds an upstream diagnostic that agy wrote before its print-timeout one", () => {
    const envelope = parseEnvelope(AGY_1_6_4_PRINT_TIMEOUT_STREAM);
    const outage =
      'AGY_ERROR: {"status":"UNAVAILABLE","code":503,"short_error":"upstream service unavailable"}';
    for (const last of [
      AGY_1_6_4_PRINT_TIMEOUT_STDERR,
      'AGY_ERROR: {"status":"DEADLINE_EXCEEDED"}',
    ]) {
      expect(classifyTimedOutCause({ envelope, stderr: `\n${outage}\n${last}` })).toMatchObject({
        kind: "network",
        message: expect.stringContaining("upstream service unavailable"),
      });
    }
    const unknown = 'AGY_ERROR: {"status":"INTERNAL","short_error":"model crashed"}';
    expect(
      classifyTimedOutCause({
        envelope,
        stderr: `${outage}\n${unknown}\n${AGY_1_6_4_PRINT_TIMEOUT_STDERR}`,
      })?.kind,
    ).toBe("network");
  });

  it("keeps the whole stderr, with its error id, in an upstream failure", () => {
    const stderr =
      "error: upstream 503 from the region\n" +
      'AGY_ERROR: {"status":"UNAVAILABLE","error_id":"e-197","short_error":"service unavailable"}';
    expect(classifyTimedOutCause({ envelope: null, stderr })).toEqual({
      kind: "network",
      message: stderr,
    });
  });

  it("does not let a log line outrank agy's own quota diagnostic", () => {
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}',
        trailingLog: "trajectory not found, creating new",
      })?.kind,
    ).toBe("quota");
  });

  it("reads a print timeout from the envelope's error when it has no finish reason", () => {
    const envelope = parseEnvelope(
      JSON.stringify({ status: "ERROR", response: "", error: AGY_1_6_4_PRINT_TIMEOUT_ERROR }),
    );
    const stderr = 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED"}';
    expect(reportsPrintTimeout(envelope, stderr)).toBe(true);
    expect(classifyTimedOutCause({ envelope, stderr })).toBeNull();
  });

  it("settles cold analyze_files agy 1.6.4 print_timeout as timed_out without failureKind, retry, or breaker trip", async () => {
    const dir = tempDir("agy-197-cold-");
    const clip = path.join(dir, "clip.mp4");
    writeFileSync(clip, "fixture-bytes");
    let spawns = 0;
    const spawnFn: SpawnAgy = (file, args, opts) => {
      spawns++;
      return fakeAgy({
        stdout: `${AGY_1_6_4_PRINT_TIMEOUT_STREAM}\n`,
        stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR,
        exitCode: 3,
      }).spawn(file, args, opts);
    };

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: spawnFn, runStore: store });
    liveDelegators.push(delegator);

    const analyze = createToolHandler(toolNamed("analyze_files"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const res = asCall(await analyze({ files: [clip], question: "summarize clip", cwd: dir }));
    expect(res.isError).toBe(true);
    expect(spawns).toBe(1);
    const txt = textOf(res);
    expect(txt).toContain("Analyzed first segment before stall.");
    expect(txt).toContain("sess-197-video");
    expect(txt).not.toContain("network");
    expect(txt).toContain("The input includes video");

    const rec = store.list(5)[0]!;
    expect(rec.state).toBe("timed_out");
    expect(rec.timedOut).toBe(true);
    expect(rec.finishedReason).toBe("print_timeout");
    expect(rec.failureKind).toBeUndefined();
    expect(rec.replayRefused).toBeUndefined();
    expect(rec.note).toContain("The input includes video");

    const recent = delegator.liveRuns.recentRuns(5);
    expect(recent[0]).toMatchObject({
      status: "timed_out",
      finishedReason: "print_timeout",
    });
    expect(recent[0]!.failureKind).toBeUndefined();
    expect(delegator.status().upstream).toBeUndefined();

    const fetched = textOf(await getRun({ run_id: rec.runId }));
    expect(fetched).toContain("state: timed_out");
    expect(fetched).not.toContain("failure_kind: network");

    const log = path.join(dir, "server.log");
    writeFileSync(log, "fixture-bytes");
    const noVideo = await analyze({ files: [log], question: "summarize log", cwd: dir });
    expect(textOf(noVideo)).toContain("MAXIMUM RUNTIME EXCEEDED");
    expect(textOf(noVideo)).not.toContain("The input includes video");
  });

  it("recognizes AGY_ERROR print_timeout when stdout envelope and banner are missing", async () => {
    const missingEnv = fakeAgy({
      stdout: "",
      stderr:
        'AGY_ERROR: {"short_error":"print timeout after 10m0s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n',
      exitCode: 3,
    });
    const result = await runAgy(
      { prompt: "analyze clip", cwd: process.cwd(), timeoutSec: 10 },
      testConfig,
      fullCaps,
      { spawn: missingEnv.spawn, timing: FAST_TIMING },
    );
    expect(result.timedOut).toBe(true);
    expect(result.finishedReason).toBe("print_timeout");
  });

  /** A run that opens a conversation, writes `stderr`, then goes silent. */
  const stalledSpawn =
    (stderr: string): SpawnAgy =>
    () => {
      let resolveWait!: (v: { code: number | null }) => void;
      const waitP = new Promise<{ code: number | null }>((r) => {
        resolveWait = r;
      });
      return {
        pid: 42424,
        stdout: () => `${JSON.stringify({ event: "init", conversation_id: "sess-197-idle" })}\n`,
        stderr: () => stderr,
        kill: () => {
          resolveWait({ code: 143 });
          return true;
        },
        wait: () => waitP,
      };
    };
  const IDLE_TIMING = { ...FAST_TIMING, idleStallMs: 25, pollMs: 10 };

  it.each([
    ["agy's own print timeout", "agy_error", AGY_1_6_4_PRINT_TIMEOUT_STDERR],
    ["an upstream deadline", "network", 'AGY_ERROR: {"status":"DEADLINE_EXCEEDED","code":4}'],
  ])("settles an idle stall with %s on stderr as %s", async (_name, kind, stderr) => {
    await expect(
      runAgy(
        { prompt: "analyze video", cwd: process.cwd(), timeoutSec: 60, idleStallSec: 1 },
        testConfig,
        fullCaps,
        { spawn: stalledSpawn(stderr), timing: IDLE_TIMING },
      ),
    ).rejects.toMatchObject({ kind, finishedReason: "idle_stall" });
  });

  it("names video as the likely cause of an unexplained idle stall only", async () => {
    const dir = tempDir("agy-197-stall-");
    const clip = path.join(dir, "clip.MOV");
    writeFileSync(clip, "fixture-bytes");
    const stall = async (stderr: string) => {
      const store = new MemoryRunStore();
      const { cfg, delegator } = makeDelegator({
        spawn: stalledSpawn(stderr),
        runStore: store,
        timing: IDLE_TIMING,
      });
      liveDelegators.push(delegator);
      const analyze = createToolHandler(toolNamed("analyze_files"), cfg, delegator);
      const res = await analyze({
        files: [clip],
        question: "summarize clip",
        cwd: dir,
        idle_timeout_sec: 10,
      });
      return {
        text: textOf(res),
        error: store.list(5)[0]!.error,
        upstream: delegator.status().upstream,
      };
    };

    const unexplained = await stall("");
    expect(unexplained.text).toContain("Run stalled");
    expect(unexplained.text).toContain("The input includes video");
    expect(unexplained.error).toContain("The input includes video");
    expect(unexplained.upstream).toBeUndefined();

    const explained = await stall('AGY_ERROR: {"status":"DEADLINE_EXCEEDED","code":4}');
    expect(explained.text).not.toContain("The input includes video");
    expect(explained.upstream).toBeDefined();
  });

  it("handles warm print_timeout envelopes (with or without finished_reason) and WarmTimeout with AGY_ERROR stderr", async () => {
    const makeWarmScenario = (mode: "envelope" | "stderr_only" | "warm_timeout") => {
      let onDataCb: ((chunk: string) => void) | undefined;
      let errBuf = "";
      const spawnSession: SpawnSession = () => {
        const proc: SessionProcess = {
          write: () => {
            errBuf = AGY_1_6_4_PRINT_TIMEOUT_STDERR;
            if (mode === "warm_timeout") return;
            queueMicrotask(() => {
              const resultPayload: Record<string, unknown> = {
                conversation_id: `sess-197-warm-${mode}`,
                status: "ERROR",
                response: "Warm partial analysis.",
                error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
                num_turns: 1,
                duration_seconds: 60,
              };
              if (mode === "envelope") resultPayload.finished_reason = "print_timeout";
              onDataCb?.(`${JSON.stringify({ event: "result", result: resultPayload })}\n`);
            });
          },
          onData: (cb) => {
            onDataCb = cb;
          },
          onExit: () => {},
          stderr: () => errBuf,
          clearStderr: () => {
            errBuf = "";
          },
          kill: () => {},
        };
        return proc;
      };
      return spawnSession;
    };

    for (const mode of ["envelope", "stderr_only", "warm_timeout"] as const) {
      const { delegator } = makeDelegator({
        spawnSession: makeWarmScenario(mode),
        cfg: { warmSessions: true },
        timing: { ...FAST_TIMING },
      });
      liveDelegators.push(delegator);

      const res = await delegator.run({
        tool: toolNamed("follow_up"),
        args: { session_id: `sess-197-warm-${mode}`, question: "continue" },
        conversationId: `sess-197-warm-${mode}`,
        cwd: "/repo",
        timeoutSec: mode === "warm_timeout" ? 0.03 : 60,
      });
      expect(res.timedOut, mode).toBe(true);
      expect(res.finishedReason, mode).toBe("print_timeout");
      expect(delegator.status().upstream, mode).toBeUndefined();
    }
  });

  it.each(["interrupted", "error"])(
    "does not turn a warm turn that agy ended as %s into a timeout",
    async (reason) => {
      let onDataCb: ((chunk: string) => void) | undefined;
      const { delegator } = makeDelegator({
        spawnSession: () => ({
          write: () => {
            queueMicrotask(() =>
              onDataCb?.(
                `${JSON.stringify({
                  event: "result",
                  result: {
                    conversation_id: "sess-197-warm-ended",
                    status: "ERROR",
                    response: "partial",
                    num_turns: 1,
                    finished_reason: reason,
                  },
                })}\n`,
              ),
            );
          },
          onData: (cb) => {
            onDataCb = cb;
          },
          onExit: () => {},
          stderr: () => AGY_1_6_4_PRINT_TIMEOUT_STDERR,
          kill: () => {},
        }),
        cfg: { warmSessions: true },
        timing: { ...FAST_TIMING },
      });
      liveDelegators.push(delegator);

      await expect(
        delegator.run({
          tool: toolNamed("follow_up"),
          args: { session_id: "sess-197-warm-ended", question: "continue" },
          conversationId: "sess-197-warm-ended",
          cwd: "/repo",
          timeoutSec: 60,
        }),
      ).rejects.toMatchObject({ cause: { kind: "agy_error", finishedReason: reason } });
    },
  );

  it.each(["require", "strict"])(
    "skips the wrap-up of a write run that %s enforcement cannot confine, and keeps its work",
    async (policy) => {
      const cfg = loadConfig({
        AGY_WARM_SESSIONS: "false",
        AGY_READ_ONLY_ENFORCEMENT: policy,
        AGY_WRAP_UP_SEC: "30",
      });
      const agy = fakeAgy({
        stdout: `${AGY_1_6_4_PRINT_TIMEOUT_STREAM}\n`,
        stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR,
        exitCode: 3,
      });
      const delegator = new Delegator(
        cfg,
        new ModelRegistry(async () => "gemini-4-neon-high\tGemini 4 Neon (High)\n"),
        fullCaps,
        {
          spawn: agy.spawn,
          timing: FAST_TIMING,
          confinement: unavailableConfinement("nested sandbox"),
        },
      );
      liveDelegators.push(delegator);

      const cwd = tempDir("agy-197-wrap-");
      const out = await delegator.run({
        tool: TOOLS_BY_NAME.get("delegate")!,
        args: { prompt: "edit files", cwd },
        cwd,
        timeoutSec: 120,
        write: true,
      });
      expect(agy.files).toHaveLength(1);
      expect(out).toMatchObject({ timedOut: true, finishedReason: "print_timeout" });
      expect(out.wrappedUp).toBeUndefined();
      expect(out.output).toContain("Analyzed first segment before stall.");
      expect(out.note).toContain("Refusing a read-only run that cannot be confined");
    },
  );

  it("still runs soft-deadline Phase-2 wrap-up when Phase 1 hits agy 1.6.4 print_timeout stderr", async () => {
    const cfg = loadConfig({
      AGY_WARM_SESSIONS: "false",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_WRAP_UP_SEC: "30",
    });
    const calls: string[][] = [];
    let turn = 0;
    const spawnFn: SpawnAgy = (_file, args) => {
      calls.push([...args]);
      const current = ++turn;
      if (current === 1) {
        return fakeAgy({
          stdout: `${AGY_1_6_4_PRINT_TIMEOUT_STREAM}\n`,
          stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR,
          exitCode: 3,
        }).spawn(_file, args, { cwd: process.cwd() });
      }
      return fakeAgy({
        stdout: `${JSON.stringify({
          event: "result",
          result: {
            conversation_id: "sess-197-video",
            status: "SUCCESS",
            response: "Final wrap-up summary from Phase 2.",
            num_turns: 1,
            usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
          },
        })}\n`,
        exitCode: 0,
      }).spawn(_file, args, { cwd: process.cwd() });
    };

    const delegator = new Delegator(
      cfg,
      new ModelRegistry(async () => "gemini-4-neon-high\tGemini 4 Neon (High)\n"),
      fullCaps,
      {
        spawn: spawnFn,
        timing: FAST_TIMING,
      },
    );
    liveDelegators.push(delegator);

    const out = await delegator.run({
      tool: TOOLS_BY_NAME.get("delegate")!,
      args: { prompt: "analyze long clip", cwd: process.cwd() },
      cwd: process.cwd(),
      timeoutSec: 120,
    });
    expect(calls).toHaveLength(2);
    expect(out.timedOut).toBe(true);
    expect(out.wrappedUp).toBe(true);
    expect(out.finishedReason).toBe("soft_deadline_wrap_up");
    expect(out.output).toContain("Final wrap-up summary from Phase 2.");
    expect(delegator.status().upstream).toBeUndefined();
  });

  it("keeps a timed-out delegate_many leg out of failed state and does not trip the breaker for sibling legs", async () => {
    let idx = 0;
    const spawnFn: SpawnAgy = (file, args, opts) => {
      const leg = ++idx;
      if (leg === 1) {
        return fakeAgy({
          stdout: `${AGY_1_6_4_PRINT_TIMEOUT_STREAM}\n`,
          stderr: AGY_1_6_4_PRINT_TIMEOUT_STDERR,
          exitCode: 3,
        }).spawn(file, args, opts);
      }
      return fakeAgy({
        stdout: `${JSON.stringify({
          event: "result",
          result: {
            conversation_id: "sess-197-sibling",
            status: "SUCCESS",
            response: "Sibling leg completed cleanly.",
            num_turns: 1,
            usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
          },
        })}\n`,
        exitCode: 0,
      }).spawn(file, args, opts);
    };

    const { delegator } = makeDelegator({ spawn: spawnFn });
    liveDelegators.push(delegator);

    const res = await delegator.runMany(
      {
        tool: toolNamed("delegate_many"),
        args: {
          tasks: [
            { label: "video-leg", prompt: "inspect clip.mp4" },
            { label: "audio-leg", prompt: "inspect track.mp3" },
          ],
          cwd: "/repo",
        },
        cwd: "/repo",
        timeoutSec: 60,
      },
      [
        { label: "video-leg", prompt: "inspect clip.mp4" },
        { label: "audio-leg", prompt: "inspect track.mp3" },
      ],
    );
    expect(res.kind).toBe("completed");
    if (res.kind !== "completed") throw new Error("expected completed fanout");
    expect(res.results[0]!.error).toBeUndefined();
    expect(res.results[0]!.delegation?.timedOut).toBe(true);
    expect(res.results[0]!.delegation?.finishedReason).toBe("print_timeout");
    expect(res.results[1]!.error).toBeUndefined();
    expect(res.results[1]!.delegation?.output).toContain("Sibling leg completed cleanly.");
    expect(delegator.status().upstream).toBeUndefined();
  });

  /** A git repo and a fake `agy` that replies with RELAY_STDOUT, RELAY_STDERR and RELAY_EXIT. */
  const relayRunner = () => {
    const dir = tempDir("agy-197-relay-");
    const repo = path.join(dir, "repo");
    const bin = path.join(dir, "bin");
    mkdirSync(repo);
    mkdirSync(bin);
    fixtureGit(repo, ["init", "-q"]);
    writeFileSync(path.join(repo, "tracked.txt"), "initial");
    fixtureGit(repo, ["add", "."]);
    fixtureGit(repo, [
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "user.name=Fixture",
      "commit",
      "-qm",
      "fixture",
    ]);

    const fakeBin = path.join(bin, "agy");
    writeFileSync(
      fakeBin,
      [
        "#!/usr/bin/env node",
        "const args = process.argv.slice(2);",
        "if (args[0] === '--version') { console.log('1.6.4'); process.exit(0); }",
        "if (args[0] === 'models') { console.log(process.env.RELAY_MODELS); process.exit(0); }",
        "process.stderr.write(process.env.RELAY_STDERR || '');",
        "if (process.env.RELAY_STDOUT) process.stdout.write(process.env.RELAY_STDOUT);",
        "process.exit(Number(process.env.RELAY_EXIT || 0));",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);

    const runRelay = (outName: string, env: Record<string, string>) =>
      new Promise<{ code: number | null; result: Record<string, unknown> | null }>(
        (resolve, reject) => {
          const out = path.join(dir, outName);
          const child = spawn(
            process.execPath,
            [RELAY, "--cd", repo, "--out-dir", out, "--timeout", "15s"],
            {
              env: {
                ...process.env,
                PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
                RELAY_MODELS: GEMINI4_LISTING.trimEnd(),
                ...env,
              },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          child.stdin.end("Inspect clip.");
          child.once("error", reject);
          child.once("close", (code) => {
            const resultPath = path.join(out, "result.json");
            resolve({
              code,
              result: existsSync(resultPath)
                ? (JSON.parse(readFileSync(resultPath, "utf8")) as Record<string, unknown>)
                : null,
            });
          });
        },
      );
    return runRelay;
  };

  it("standalone relay treats agy 1.6.4 print_timeout (with or without stdout envelope) as exit 124 timeout", async () => {
    const runRelay = relayRunner();
    const withEnvelope = await runRelay("out-envelope", {
      RELAY_STDOUT: JSON.stringify({
        conversation_id: "sess-197-relay",
        status: "ERROR",
        response: "",
        error: AGY_1_6_4_PRINT_TIMEOUT_ERROR,
        finished_reason: "print_timeout",
      }),
      RELAY_STDERR: `${AGY_1_6_4_PRINT_TIMEOUT_STDERR}\n`,
      RELAY_EXIT: "3",
    });
    expect(withEnvelope.code).toBe(124);
    expect(withEnvelope.result).toMatchObject({
      status: "timeout",
      finishedReason: "print_timeout",
    });

    const stderrOnly = await runRelay("out-stderr-only", {
      RELAY_STDOUT: "",
      RELAY_STDERR:
        'AGY_ERROR: {"short_error":"print timeout after 10m0s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}\n',
      RELAY_EXIT: "3",
    });
    expect(stderrOnly.code).toBe(124);
    expect(stderrOnly.result).toMatchObject({
      status: "timeout",
      finishedReason: "print_timeout",
    });
  });

  it.each([
    [
      "a billing error in the envelope",
      { status: "ERROR", response: "", error: "Organization prepaid wallet is empty" },
      "",
      "Organization prepaid wallet is empty",
    ],
    [
      "a quota diagnostic",
      null,
      'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}\n',
      "agy did not complete successfully",
    ],
    [
      "a plain error line",
      null,
      "error: dial tcp 192.0.2.1:443: connection refused\n",
      "agy did not complete successfully",
    ],
  ])(
    "standalone relay reports %s as failed, not as a print timeout",
    async (_name, envelope, diagnostic, error) => {
      const { code, result } = await relayRunner()("out", {
        RELAY_STDOUT: envelope ? JSON.stringify(envelope) : "",
        RELAY_STDERR: `${diagnostic}${AGY_1_6_4_PRINT_TIMEOUT_STDERR}\n`,
        RELAY_EXIT: "3",
      });
      expect(code).toBe(3);
      expect(result).toMatchObject({ status: "failed", finishedReason: null, error });
    },
  );
});
