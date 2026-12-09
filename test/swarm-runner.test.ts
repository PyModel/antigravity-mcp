import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseEnvelope, parseStreamEvents } from "../src/envelope.js";
import {
  AgyFailure,
  MAX_RAW_OUTPUT_BYTES,
  type AgyFailure as AgyFailureType,
} from "../src/failure.js";
import { LogTail } from "../src/logtail.js";
import { QuotaError } from "../src/quota.js";
import { runAgy } from "../src/runner.js";
import { makeLogPath, MAX_PARTIAL_OUTPUT_CHARS, removeLogDir } from "../src/runner-args.js";
import { FileCooldownStore, renameAtomicSync } from "../src/cooldown-store.js";
import { FilePreferenceStore } from "../src/preferences.js";
import {
  spawnSessionProcess,
  WarmSessions,
  WarmTimeout,
  WarmUnavailable,
  type SessionExitInfo,
  type SessionProcess,
} from "../src/warm.js";
import {
  DEFAULT_REGISTRY,
  FileUpdateCache,
  PACKAGE_NAME,
  UpdateMonitor,
  checkForUpdate,
  fetchRegistryResponse,
} from "../src/update.js";
import {
  extractStagedPackageIntegrity,
  runUpdateCli,
  verifySignatureAuditJson,
  verifySlsaAttestation,
  type RunCommand,
} from "../src/cli-update.js";
import { FAST_TIMING, fakeAgy, fullCaps, testConfig, valueOf } from "./support.js";

const temps: string[] = [];
function tempDir(prefix = "agy-swarm-c-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const SAMPLE_USAGE = {
  input_tokens: 100,
  output_tokens: 50,
  thinking_tokens: 10,
  cache_read_tokens: 20,
  total_tokens: 150,
};

function stepLine(opts: { text?: string; usage?: unknown; extra?: Record<string, unknown> } = {}) {
  return `${JSON.stringify({
    event: "step_update",
    ...opts.extra,
    step_update: {
      step_index: 1,
      state: "DONE",
      step_type: "agent_response",
      text_delta: opts.text ?? "",
      ...(opts.usage !== undefined ? { usage: opts.usage } : {}),
    },
  })}\n`;
}

function resultLine(response: string, conversationId = "conv-1", totalTokens = 20) {
  return `${JSON.stringify({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response,
      num_turns: 1,
      usage: {
        input_tokens: 10,
        output_tokens: 10,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: totalTokens,
      },
    },
  })}\n`;
}

describe("C1: cold quota detection reads stderr and envelope.error", () => {
  it("extracts resetSeconds from envelope.error when run log is empty", async () => {
    const agy = fakeAgy({
      envelope: {
        status: "ERROR",
        error: "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h15m.",
      },
      exitCode: 3,
    });
    const err = await runAgy(
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
      testConfig,
      fullCaps,
      {
        spawn: agy.spawn,
        timing: FAST_TIMING,
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaError);
    expect((err as QuotaError).resetSeconds).toBe(2 * 3600 + 15 * 60);
  });

  it("extracts resetSeconds from stderr when run log is empty", async () => {
    const agy = fakeAgy({
      stdout: "",
      stderr: "RESOURCE_EXHAUSTED (code 429). Resets in 1h30m.",
      exitCode: 1,
    });
    const err = await runAgy(
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
      testConfig,
      fullCaps,
      {
        spawn: agy.spawn,
        timing: FAST_TIMING,
      },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QuotaError);
    expect((err as QuotaError).resetSeconds).toBe(90 * 60);
  });

  it("preserves group-limit wording (5-hour/weekly) in QuotaError.message for sibling cooldowns", async () => {
    const fiveHour = fakeAgy({
      envelope: { status: "ERROR", error: "5-hour usage limit reached" },
      exitCode: 1,
    });
    const err1 = await runAgy(
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
      testConfig,
      fullCaps,
      { spawn: fiveHour.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(QuotaError);
    expect((err1 as QuotaError).message).toMatch(/5-hour usage limit reached/i);

    const weekly = fakeAgy({
      envelope: { status: "ERROR", error: "weekly usage limit reached. Resets in 3h." },
      exitCode: 1,
    });
    const err2 = await runAgy(
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60 },
      testConfig,
      fullCaps,
      { spawn: weekly.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(QuotaError);
    expect((err2 as QuotaError).resetSeconds).toBe(3 * 3600);
    expect((err2 as QuotaError).message).toMatch(/weekly usage limit reached/i);
  });
});

describe("C2: streamed usage preserved on timeout and abort", () => {
  it("returns streamedUsage on a timed-out cold stream-json run", async () => {
    const stdout =
      `${JSON.stringify({ event: "init", conversation_id: "sess-t" })}\n` +
      stepLine({ text: "partial", usage: SAMPLE_USAGE });
    const agy = fakeAgy({ stdout, neverExit: true });
    const r = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 0.01, onProgress: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    );
    expect(r.timedOut).toBe(true);
    expect(r.usage.totalTokens).toBe(150);
    expect(r.usageKnown).toBe(false);
  });

  it("attaches streamedUsage on an aborted cold stream-json run", async () => {
    const stdout =
      `${JSON.stringify({ event: "init", conversation_id: "sess-a" })}\n` +
      stepLine({ text: "partial", usage: SAMPLE_USAGE });
    const agy = fakeAgy({ stdout, neverExit: true });
    const ac = new AbortController();
    const p = runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, onProgress: () => {}, signal: ac.signal },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    );
    setTimeout(() => ac.abort(), 15);
    const err = (await p.catch((e: unknown) => e)) as AgyFailureType;
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.usage?.totalTokens).toBe(150);
    expect(err.usageKnown).toBe(false);
  });

  it("records streamed ev.usage on WarmTimeout", async () => {
    let emit: (chunk: string) => void = () => {};
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession: () => ({
        write: () => {},
        onData: (cb) => {
          emit = cb;
        },
        onExit: () => {},
        kill: () => {},
      }),
    });
    try {
      const p = warm.turn("conv-timeout-usage", "/repo", "q", { timeoutMs: 25 });
      emit(stepLine({ text: "halfway", usage: SAMPLE_USAGE }));
      const err = (await p.catch((e: unknown) => e)) as WarmTimeout;
      expect(err).toBeInstanceOf(WarmTimeout);
      expect(err.text).toBe("halfway");
      expect(err.usage?.totalTokens).toBe(150);
    } finally {
      warm.shutdown();
    }
  });
});

describe("C3: single reapMs wait on timeout and default print_timeout finishedReason", () => {
  it("waits reapMs once (not 2x) and sets finishedReason to print_timeout on bridge timeout", async () => {
    const agy = fakeAgy({ neverExit: true, stdout: "" });
    const start = Date.now();
    const r = await runAgy({ prompt: "q", cwd: "/repo", timeoutSec: 0.01 }, testConfig, fullCaps, {
      spawn: agy.spawn,
      timing: { pollMs: 5, graceMs: 150, killGraceMs: 150 }, // reapMs = 300ms; 1x ~460ms, 2x ~760ms
    });
    const elapsed = Date.now() - start;
    expect(r.timedOut).toBe(true);
    expect(r.finishedReason).toBe("print_timeout");
    expect(elapsed).toBeLessThan(650);
  });
});

describe("C4: failure paths clip and redact partialOutput", () => {
  it("clips and redacts oversized partialOutput on classifyRun failure", async () => {
    const secret = "sk-inertTestMarker000000000000000000";
    // The secret sits in the head the clip keeps, so only redaction can remove it.
    const huge = "a".repeat(100) + ` ${secret} ` + "b".repeat(MAX_PARTIAL_OUTPUT_CHARS + 50_000);
    const agy = fakeAgy({
      envelope: { status: "ERROR", error: "backend crashed", response: huge },
      exitCode: 3,
    });
    const err = (await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60 },
      { ...testConfig, redact: true },
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e)) as AgyFailureType;
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.partialOutput).toContain("partial output clipped");
    expect(err.partialOutput!.length).toBeLessThan(MAX_PARTIAL_OUTPUT_CHARS + 200);
    expect(err.partialOutput).not.toContain(secret);
    expect(err.partialOutput!.slice(0, 200)).toContain("[redacted");
  });

  it("clips oversized partialOutput on missing_result failure", async () => {
    const huge = "x".repeat(MAX_PARTIAL_OUTPUT_CHARS + 10_000);
    const agy = fakeAgy({
      stdout: stepLine({ text: huge }),
      exitCode: 0,
    });
    const err = (await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, onProgress: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e)) as AgyFailureType;
    expect(err.finishedReason).toBe("missing_result");
    expect(err.partialOutput).toContain("partial output clipped");
    expect(err.partialOutput!.length).toBeLessThan(MAX_PARTIAL_OUTPUT_CHARS + 200);
  });
});

describe("C6: WarmSessions.turn rejects while a prior resident is terminating", () => {
  it("does not spawn a second concurrent resident for an evicted conversation still exiting", async () => {
    const procs: {
      args: string[];
      emit: (s: string) => void;
      exit: () => void;
      kills: string[];
    }[] = [];
    const spawnSession = (_file: string, args: string[]): SessionProcess => {
      let resolveWait!: () => void;
      const done = new Promise<void>((r) => {
        resolveWait = r;
      });
      let exitCb: ((info?: SessionExitInfo) => void) | undefined;
      const p = {
        args,
        emit: (_: string) => {},
        exit: () => {
          resolveWait();
          exitCb?.({ exitCode: 0 });
        },
        kills: [] as string[],
      };
      procs.push(p);
      return {
        write: () => {},
        onData: (cb) => {
          p.emit = cb;
        },
        onExit: (cb) => {
          exitCb = cb;
        },
        wait: () => done,
        kill: (sig) => {
          p.kills.push(sig);
        },
      };
    };

    const warm = new WarmSessions(
      { ...testConfig, warmSessions: true, warmMax: 1, warmIdleSec: 300 },
      fullCaps,
      { spawnSession },
    );
    try {
      const t1 = warm.turn("conv-a", "/repo", "q1", { timeoutMs: 5000 });
      procs[0]!.emit(resultLine("a1", "conv-a"));
      await t1;

      // Starting conv-b evicts conv-a into this.terminating (SIGTERM sent, not exited yet).
      const t2 = warm.turn("conv-b", "/repo", "q2", { timeoutMs: 5000 });
      procs[1]!.emit(resultLine("b1", "conv-b"));
      await t2;
      expect(procs[0]!.kills).toContain("SIGTERM");

      // Follow-up to conv-a while procs[0] is still exiting must throw WarmUnavailable,
      // not spawn a second concurrent agy --conversation conv-a.
      await expect(warm.turn("conv-a", "/repo", "q3", { timeoutMs: 200 })).rejects.toThrow(
        WarmUnavailable,
      );
      expect(procs).toHaveLength(2);

      // Once procs[0] actually exits, a new conv-a resident can start cleanly.
      procs[0]!.exit();
      const t4 = warm.turn("conv-a", "/repo", "q4", { timeoutMs: 5000 });
      procs[2]!.emit(resultLine("a2", "conv-a"));
      expect((await t4).response).toBe("a2");
    } finally {
      warm.shutdown();
    }
  });
});

describe("C7: turn deadline and abort listener cleared before logTail.read()", () => {
  it("does not drop a healthy resident if abort or deadline fires during logTail.read()", async () => {
    const kills: string[] = [];
    let emit: (s: string) => void = () => {};
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession: () => ({
        write: () => {},
        onData: (cb) => {
          emit = cb;
        },
        onExit: () => {},
        kill: (sig) => {
          kills.push(sig);
        },
      }),
    });

    try {
      // Case 1: abort fires while logTail.read() is awaiting after result already resolved.
      const ac = new AbortController();
      let releaseLogRead!: () => void;
      vi.spyOn(LogTail.prototype, "read").mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            releaseLogRead = () => resolve("");
          }),
      );
      const t1 = warm.turn("conv-c7", "/repo", "q1", { timeoutMs: 5000, signal: ac.signal });
      emit(resultLine("ok-1", "conv-c7"));
      await Promise.resolve();
      await Promise.resolve();
      ac.abort();
      releaseLogRead();
      expect((await t1).response).toBe("ok-1");
      expect(kills).toEqual([]);
      expect(warm.stats().resident).toBe(1);

      // Case 2: deadline elapses while logTail.read() is awaiting after result already resolved.
      vi.spyOn(LogTail.prototype, "read").mockImplementationOnce(
        () => new Promise<string>((resolve) => setTimeout(() => resolve(""), 60)),
      );
      const t2 = warm.turn("conv-c7", "/repo", "q2", { timeoutMs: 20 });
      emit(resultLine("ok-2", "conv-c7"));
      expect((await t2).response).toBe("ok-2");
      expect(kills).toEqual([]);
      expect(warm.stats().resident).toBe(1);
    } finally {
      warm.shutdown();
    }
  });
});

describe("C8: synchronous proc.write() throw drops the broken session", () => {
  it("evicts and kills the resident when write() throws synchronously", async () => {
    const procs: { emit: (s: string) => void; kills: string[]; failWrite: boolean }[] = [];
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession: () => {
        const p = { emit: (_: string) => {}, kills: [] as string[], failWrite: false };
        procs.push(p);
        return {
          write: () => {
            if (p.failWrite) throw new Error("EPIPE");
          },
          onData: (cb) => {
            p.emit = cb;
          },
          onExit: () => {},
          kill: (sig) => {
            p.kills.push(sig);
          },
        };
      },
    });
    try {
      const t1 = warm.turn("conv-c8", "/repo", "q1", { timeoutMs: 5000 });
      procs[0]!.emit(resultLine("ok", "conv-c8"));
      await t1;
      expect(warm.stats().resident).toBe(1);

      procs[0]!.failWrite = true;
      await expect(warm.turn("conv-c8", "/repo", "q2", { timeoutMs: 5000 })).rejects.toThrow(
        WarmUnavailable,
      );
      expect(warm.stats().resident).toBe(0);
      expect(procs[0]!.kills).toContain("SIGTERM");
    } finally {
      warm.shutdown();
    }
  });
});

describe("C9: async stdin EPIPE reports WarmUnavailable (not WarmTurnUncertain)", () => {
  it("classifies an async EPIPE on a real child as WarmUnavailable instead of WarmTurnUncertain", async () => {
    const dir = tempDir("agy-c9-epipe-");
    const script = path.join(dir, "close-stdin.mjs");
    // Answer turn 1 normally, then close fd 0 while staying alive so turn 2 hits async EPIPE.
    writeFileSync(
      script,
      [
        `#!${process.execPath}`,
        'import { closeSync, readSync } from "node:fs";',
        "const buf = Buffer.alloc(4096);",
        "readSync(0, buf, 0, buf.length, null);",
        "closeSync(0);",
        "const usage = { input_tokens: 1, output_tokens: 1, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 2 };",
        'process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "conv-epipe", status: "SUCCESS", response: "first", num_turns: 1, usage } }) + "\\n");',
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );
    chmodSync(script, 0o755);
    // Spawn through node itself, so the fixture needs no shebang or exec bit (Windows).
    const warm = new WarmSessions({ ...testConfig, agyPath: "agy", warmSessions: true }, fullCaps, {
      spawnSession: (_file, args, opts) =>
        spawnSessionProcess(process.execPath, [script, ...args], opts),
    });
    try {
      const first = await warm.turn("conv-epipe", dir, "turn-1", { timeoutMs: 5000 });
      expect(first.response).toBe("first");
      // Allow child to finish closing fd 0.
      await new Promise((r) => setTimeout(r, 50));
      const err = await warm
        .turn("conv-epipe", dir, "turn-2", { timeoutMs: 5000 })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(WarmUnavailable);
      expect(warm.stats().resident).toBe(0);
    } finally {
      warm.shutdown();
    }
  }, 15_000);

  it("flushes StringDecoder trailing UTF-8 bytes via decoder.end() on stdout close", async () => {
    const proc = spawnSessionProcess(
      process.execPath,
      ["-e", "process.stdout.write(Buffer.from([0xe2, 0x82]))"],
      { cwd: process.cwd() },
    );
    const chunks: string[] = [];
    proc.onData((chunk) => chunks.push(chunk));
    await new Promise<void>((resolve) => proc.onExit(() => resolve()));
    expect(chunks.join("")).toBe("\uFFFD");
  });
});

describe("C10: WarmSessions drops resident when LogTail hits OutputLimitError", () => {
  it("rotates the resident instead of swallowing OutputLimitError and blinding quota logs", async () => {
    const kills: string[] = [];
    let emit: (s: string) => void = () => {};
    let logPath = "";
    const warm = new WarmSessions({ ...testConfig, warmSessions: true }, fullCaps, {
      spawnSession: (_file, args) => {
        logPath = valueOf(args, "--log-file") ?? "";
        return {
          write: () => {},
          onData: (cb) => {
            emit = cb;
          },
          onExit: () => {},
          kill: (sig) => {
            kills.push(sig);
          },
        };
      },
    });
    try {
      const p = warm.turn("conv-c10", "/repo", "q1", { timeoutMs: 5000 });
      expect(logPath).toBeTruthy();
      writeFileSync(logPath, "");
      truncateSync(logPath, MAX_RAW_OUTPUT_BYTES + 1);
      emit(resultLine("done", "conv-c10"));
      const env = await p;
      expect(env.response).toBe("done");
      expect(warm.stats().resident).toBe(0);
      expect(kills).toContain("SIGTERM");
    } finally {
      warm.shutdown();
    }
  });
});

describe("C11: envelope non-result event status, empty usage {}, and EOF NDJSON without newline", () => {
  it("does not mistake a non-result stream event carrying status for a final envelope", () => {
    const line = `${JSON.stringify({
      event: "step_update",
      status: "ACTIVE",
      step_update: { step_index: 1, text_delta: "hi" },
    })}\n`;
    expect(parseEnvelope(line)).toBeNull();
  });

  it("ignores empty usage {} in step_update instead of zeroing streamedUsage", async () => {
    const { events } = parseStreamEvents(stepLine({ text: "a", usage: {} }));
    expect(events).toHaveLength(1);
    expect(events[0]!.kind === "step" ? events[0]!.usage : "wrong").toBeUndefined();

    const stdout =
      `${JSON.stringify({ event: "init", conversation_id: "sess-empty-usage" })}\n` +
      stepLine({ text: "first ", usage: SAMPLE_USAGE }) +
      stepLine({ text: "second", usage: {} });
    const agy = fakeAgy({ stdout, neverExit: true });
    const r = await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 0.01, onProgress: () => {} },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    );
    expect(r.usage.totalTokens).toBe(150);
  });

  it("flushes a final NDJSON line without a trailing newline at EOF", async () => {
    const progress: string[] = [];
    // Notice: NO trailing newline after the final step_update!
    const stdout =
      `${JSON.stringify({ event: "init", conversation_id: "sess-eof" })}\n` +
      stepLine({ text: "hello ", usage: SAMPLE_USAGE }) +
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "DONE",
          step_type: "agent_response",
          text_delta: "world",
        },
      });
    const agy = fakeAgy({ stdout, exitCode: 0 });
    const err = (await runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, onProgress: (p) => progress.push(p.text) },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, timing: FAST_TIMING },
    ).catch((e: unknown) => e)) as AgyFailureType;
    expect(err.finishedReason).toBe("missing_result");
    expect(err.partialOutput).toBe("hello world");
    expect(progress.at(-1)).toBe("hello world");
  });
});

describe("C12: makeLogPath recreates logDir when removed externally", () => {
  it("creates a fresh log directory if the cached directory was removed", () => {
    try {
      const first = makeLogPath();
      const dir = path.dirname(first);
      expect(existsSync(dir)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
      expect(existsSync(dir)).toBe(false);

      const second = makeLogPath();
      expect(existsSync(path.dirname(second))).toBe(true);
      writeFileSync(second, "log line\n");
      expect(existsSync(second)).toBe(true);
    } finally {
      removeLogDir();
    }
  });
});

describe("C14: fetchRegistryResponse validates every redirect hop manually", () => {
  it("uses redirect:manual and blocks insecure HTTP redirect hops without following them", async () => {
    const calls: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const cancelSpy = vi.fn(async () => {});
    const fetchFn: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), redirect: init?.redirect });
      const res = new Response("redirecting", {
        status: 302,
        headers: { location: "http://evil.example/hijack" },
      });
      Object.defineProperty(res, "body", {
        value: { cancel: cancelSpy },
        configurable: true,
      });
      return res;
    };

    await expect(
      fetchRegistryResponse(
        fetchFn,
        `${DEFAULT_REGISTRY}/${encodeURIComponent(PACKAGE_NAME)}/latest`,
        {
          timeoutMs: 2000,
          userAgent: "test/1.0.0",
        },
      ),
    ).rejects.toThrow(/HTTPS required/);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.redirect).toBe("manual");
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it("follows valid HTTPS relative redirects and caps hop loops", async () => {
    let hop = 0;
    const validFetch: typeof fetch = async (input, init) => {
      expect(init?.redirect).toBe("manual");
      hop++;
      if (hop === 1) {
        return new Response(null, { status: 302, headers: { location: "/v2/latest" } });
      }
      expect(String(input)).toBe("https://registry.npmjs.org/v2/latest");
      return new Response('{"version":"1.2.0"}', { status: 200 });
    };
    const res = await fetchRegistryResponse(validFetch, "https://registry.npmjs.org/pkg/latest", {
      timeoutMs: 2000,
      userAgent: "test/1.0.0",
    });
    expect(res.status).toBe(200);
    expect(hop).toBe(2);

    const loopFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { location: "https://registry.npmjs.org/loop" } });
    await expect(
      fetchRegistryResponse(loopFetch, "https://registry.npmjs.org/loop", {
        timeoutMs: 2000,
        userAgent: "test/1.0.0",
      }),
    ).rejects.toThrow(/redirect limit/i);
  });
});

describe("C15: UpdateMonitor.stop() preserves cached status and non-OK bodies are cancelled", () => {
  it("does not overwrite cached status with error when stop() aborts an in-flight fetch", async () => {
    const cache = new FileUpdateCache(tempDir());
    const now = Date.parse("2026-12-08T12:00:00Z");
    // Expired cache (>24h old) so start() initiates a network refresh, while constructor hydrates "available".
    cache.save({
      checkedAt: now - 48 * 3_600_000,
      registry: DEFAULT_REGISTRY,
      latestVersion: "1.2.0",
      publishedAt: now - 48 * 3_600_000,
    });
    let fetchStarted!: () => void;
    const started = new Promise<void>((r) => {
      fetchStarted = r;
    });
    const fetchFn: typeof fetch = async (_input, init) => {
      fetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("Aborted", "AbortError")),
        );
      });
    };
    const monitor = new UpdateMonitor({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache,
      installKind: "global",
      fetchFn,
      now,
    });
    expect(monitor.status.state).toBe("available");
    monitor.start();
    await started;
    monitor.stop();
    await new Promise((r) => setTimeout(r, 20));
    expect(monitor.status.state).toBe("available");
  });

  it("cancels non-OK response bodies in checkForUpdate and cli-update", async () => {
    const latestCancel = vi.fn(async () => {});
    const fetchLatestErr: typeof fetch = async () => {
      const res = new Response("error", { status: 503 });
      Object.defineProperty(res, "body", { value: { cancel: latestCancel }, configurable: true });
      return res;
    };
    const r1 = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache: new FileUpdateCache(tempDir()),
      installKind: "global",
      fetchFn: fetchLatestErr,
    });
    expect(r1.state).toBe("error");
    expect(latestCancel).toHaveBeenCalledTimes(1);

    const packCancel = vi.fn(async () => {});
    const fetchPackErr: typeof fetch = async (input) => {
      if (String(input).endsWith("/latest")) {
        return new Response(JSON.stringify({ version: "1.2.0" }), { status: 200 });
      }
      const res = new Response("error", { status: 502 });
      Object.defineProperty(res, "body", { value: { cancel: packCancel }, configurable: true });
      return res;
    };
    const r2 = await checkForUpdate({
      currentVersion: "1.1.0",
      cooldownHours: 24,
      env: {},
      cache: new FileUpdateCache(tempDir()),
      installKind: "global",
      fetchFn: fetchPackErr,
    });
    expect(r2.state).toBe("error");
    expect(packCancel).toHaveBeenCalledTimes(1);

    const attCancel = vi.fn(async () => {});
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const sampleBuf = createHash("sha512").update("tarball").digest();
    const lockfile = JSON.stringify({
      packages: {
        "": {},
        [`node_modules/${PACKAGE_NAME}`]: {
          version: "1.2.0",
          integrity: `sha512-${sampleBuf.toString("base64")}`,
          resolved: `${DEFAULT_REGISTRY}/${PACKAGE_NAME}/-/pkg-1.2.0.tgz`,
        },
      },
    });
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      if (args[0] === "install" && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), lockfile);
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const fetchAttErr: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return new Response('{"version":"1.2.0"}', { status: 200 });
      if (url.includes("/-/npm/v1/attestations/")) {
        const res = new Response("err", { status: 500 });
        Object.defineProperty(res, "body", { value: { cancel: attCancel }, configurable: true });
        return res;
      }
      return new Response(
        JSON.stringify({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } }),
        { status: 200 },
      );
    };
    const exitCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchAttErr,
      runCmd,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(exitCode).toBe(1);
    expect(attCancel).toHaveBeenCalledTimes(1);
  });
});

describe("C16: cli-update rejects JSON arrays and malformed attestations without TypeError", () => {
  const sha = "aa".repeat(64);

  it("rejects top-level JSON arrays in parseJsonObj callers", () => {
    const sig = verifySignatureAuditJson("[]");
    expect(sig.ok).toBe(false);
    if (!sig.ok) expect(sig.reason).toContain("did not return a JSON object");

    const lock = extractStagedPackageIntegrity("[]", "1.2.0");
    expect(lock.ok).toBe(false);
    if (!lock.ok) expect(lock.reason).toContain("did not return a JSON object");

    const slsa = verifySlsaAttestation("[]", "1.2.0", sha);
    expect(slsa.ok).toBe(false);
    if (!slsa.ok) expect(slsa.reason).toContain("did not return a JSON object");
  });

  it("returns ok:false instead of throwing TypeError on malformed lockfile or attestation shapes", () => {
    expect(extractStagedPackageIntegrity('{"packages":[]}', "1.2.0").ok).toBe(false);
    expect(
      extractStagedPackageIntegrity('{"packages":{"node_modules/foo":null}}', "1.2.0").ok,
    ).toBe(false);

    expect(verifySlsaAttestation('{"attestations":"bad"}', "1.2.0", sha).ok).toBe(false);
    expect(verifySlsaAttestation('{"attestations":[null]}', "1.2.0", sha).ok).toBe(false);
    expect(
      verifySlsaAttestation(
        JSON.stringify({
          attestations: [
            {
              predicateType: "https://slsa.dev/provenance/v1",
              bundle: { dsseEnvelope: { payload: 12345 } },
            },
          ],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    const wrapPayload = (payloadObj: unknown) =>
      JSON.stringify({
        attestations: [
          {
            predicateType: "https://slsa.dev/provenance/v1",
            bundle: {
              dsseEnvelope: {
                payload: Buffer.from(JSON.stringify(payloadObj)).toString("base64"),
              },
            },
          },
        ],
      });

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: "not-an-array",
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: [null],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);

    expect(
      verifySlsaAttestation(
        wrapPayload({
          _type: "https://in-toto.io/Statement/v1",
          predicateType: "https://slsa.dev/provenance/v1",
          subject: [
            {
              name: `pkg:npm/${PACKAGE_NAME}@1.2.0`,
              digest: { sha512: 999 },
            },
          ],
        }),
        "1.2.0",
        sha,
      ).ok,
    ).toBe(false);
  });
});

describe("C18: bounded win32 rename retry on transient AV/indexer lock errors", () => {
  it("retries EPERM/EACCES/EBUSY on win32 with bounded backoff, and never retries on POSIX or non-lock errors", () => {
    const delays: number[] = [];
    let calls = 0;
    renameAtomicSync("a.tmp", "a.json", {
      platform: "win32",
      sleepMs: (ms) => delays.push(ms),
      rename: () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        if (calls === 2) throw Object.assign(new Error("perm"), { code: "EPERM" });
      },
    });
    expect(calls).toBe(3);
    expect(delays).toEqual([15, 30]);

    // Non-retryable error on win32 throws immediately without retrying.
    let enoentCalls = 0;
    expect(() =>
      renameAtomicSync("a.tmp", "a.json", {
        platform: "win32",
        sleepMs: () => {},
        rename: () => {
          enoentCalls++;
          throw Object.assign(new Error("missing"), { code: "ENOENT" });
        },
      }),
    ).toThrow(/missing/);
    expect(enoentCalls).toBe(1);

    // POSIX never retries EPERM.
    let posixCalls = 0;
    expect(() =>
      renameAtomicSync("a.tmp", "a.json", {
        platform: "linux",
        sleepMs: () => {},
        rename: () => {
          posixCalls++;
          throw Object.assign(new Error("perm"), { code: "EPERM" });
        },
      }),
    ).toThrow(/perm/);
    expect(posixCalls).toBe(1);

    // Exhausts maxAttempts on persistent EACCES.
    let persistentCalls = 0;
    expect(() =>
      renameAtomicSync("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 4,
        sleepMs: () => {},
        rename: () => {
          persistentCalls++;
          throw Object.assign(new Error("locked"), { code: "EACCES" });
        },
      }),
    ).toThrow(/locked/);
    expect(persistentCalls).toBe(4);
  });

  it("retries transient win32 rename locks in FileUpdateCache, FilePreferenceStore, and FileCooldownStore", () => {
    const flakyWinRename = () => {
      let attempts = 0;
      return {
        platform: "win32" as const,
        sleepMs: () => {},
        rename: (from: string, to: string) => {
          attempts++;
          if (attempts <= 2) throw Object.assign(new Error("AV lock"), { code: "EBUSY" });
          renameSync(from, to);
        },
        get attempts() {
          return attempts;
        },
      };
    };

    const cacheDirPath = tempDir("agy-c18-upd-");
    const updRename = flakyWinRename();
    const cache = new FileUpdateCache(cacheDirPath, updRename);
    cache.save({ checkedAt: 1000, registry: DEFAULT_REGISTRY, latestVersion: "2.3.0" });
    expect(updRename.attempts).toBe(3);
    expect(cache.load()?.latestVersion).toBe("2.3.0");

    const prefDirPath = tempDir("agy-c18-pref-");
    const prefRename = flakyWinRename();
    const prefs = new FilePreferenceStore(prefDirPath, undefined, prefRename);
    prefs.save({ model: "gemini-4-neon-high", setAt: "2026-12-08T00:00:00Z" });
    expect(prefRename.attempts).toBe(3);
    expect(prefs.load()?.model).toBe("gemini-4-neon-high");

    const cdDirPath = tempDir("agy-c18-cd-");
    const cdRename = flakyWinRename();
    const cooldowns = new FileCooldownStore(cdDirPath, undefined, cdRename);
    cooldowns.save({ Flash: 9_999_999 }, 100);
    expect(cdRename.attempts).toBe(3);
    expect(new FileCooldownStore(cdDirPath).load()).toEqual({ Flash: 9_999_999 });
  });
});

describe("C18: FileRunStore retries transient win32 rename locks", () => {
  it("retries EBUSY on win32 and persists the record", async () => {
    const { FileRunStore } = await import("../src/run-store.js");
    const { mkdtempSync, renameSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const pathMod = await import("node:path");
    const dir = mkdtempSync(pathMod.join(tmpdir(), "c18-runstore-"));
    let attempts = 0;
    try {
      const store = new FileRunStore(dir, {
        renameOpts: {
          platform: "win32",
          sleepMs: () => {},
          rename: (from, to) => {
            attempts++;
            if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
            renameSync(from, to);
          },
        },
      });
      store.save({
        runId: "run_mxfc18aa_0123abcd",
        pid: process.pid,
        state: "completed",
        tool: "delegate",
        lane: "read",
        priority: "normal",
        cwd: dir,
        timeoutSec: 60,
        enqueuedAt: 1,
      });
      expect(attempts).toBe(3);
      expect(store.get("run_mxfc18aa_0123abcd")?.state).toBe("completed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
