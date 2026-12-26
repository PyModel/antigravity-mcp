import { describe, expect, it } from "vitest";
import { runAgy, type SpawnAgy } from "../src/runner.js";
import {
  envelopeJson,
  fakeAgy,
  FAST_TIMING,
  fullCaps,
  LOG_429,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";

const write = {
  tool: toolNamed("delegate"),
  args: { prompt: "edit" },
  cwd: "/repo",
  timeoutSec: 60,
  write: true,
};

const finalAnswer = envelopeJson({ response: "edited", totalTokens: 55, conversationId: "conv-1" });
const toolStep = JSON.stringify({
  event: "step_update",
  step_update: { step_index: 1, state: "done", step_type: "tool_call" },
});
const zeroTurnQuota = envelopeJson({
  status: "ERROR",
  error: LOG_429,
  numTurns: 0,
  totalTokens: 0,
});

function stoppingChild(options: {
  log?: string;
  initial?: string;
  flush?: string;
  exitOn?: "SIGTERM" | "SIGKILL" | "never";
  escalationFailed?: boolean;
}) {
  const first = fakeAgy({ log: options.log });
  const fallback = fakeAgy({ answer: "second write" });
  const signals: NodeJS.Signals[] = [];
  const spawn: SpawnAgy = (...args) => {
    if (first.runs.length) return fallback.spawn(...args);
    const proc = first.spawn(...args);
    let out = options.initial ?? "";
    let exit!: () => void;
    const done = new Promise<{ code: null }>((resolve) => {
      exit = () => resolve({ code: null });
    });
    return {
      ...proc,
      stdout: () => out,
      wait: () => done,
      kill: (signal) => {
        signals.push(signal);
        if (signal === (options.exitOn ?? "SIGTERM")) {
          queueMicrotask(() => {
            out += options.flush ?? "";
            exit();
          });
        }
        return signal !== "SIGKILL" || !options.escalationFailed;
      },
    };
  };
  return { spawn, signals, fallback };
}

describe("cold child shutdown", () => {
  it("keeps the final answer and spend when a throttled process flushes on exit", async () => {
    const { spawn, fallback } = stoppingChild({ log: LOG_429 + "\n", flush: finalAnswer });
    const { delegator } = makeDelegator({ spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: {
          partialOutput: "edited",
          conversationId: "conv-1",
          numTurns: 1,
          usage: { totalTokens: 55 },
        },
      });
      expect(fallback.runs).toHaveLength(0);
    } finally {
      delegator.shutdown();
    }
  });

  it("counts a silent tool step split across SIGTERM even without a final newline", async () => {
    const { spawn, fallback } = stoppingChild({
      log: LOG_429 + "\n",
      initial: toolStep.slice(0, 12),
      flush: toolStep.slice(12),
    });
    const { delegator } = makeDelegator({ spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({ name: "NotRepeatedError" });
      expect(fallback.runs).toHaveLength(0);
    } finally {
      delegator.shutdown();
    }
  });

  it("does not treat a truncated final tool record as a proven zero-turn shutdown", async () => {
    const { spawn, fallback } = stoppingChild({
      log: LOG_429 + "\n",
      flush: toolStep.slice(0, -2),
    });
    const { delegator } = makeDelegator({ spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({ name: "NotRepeatedError" });
      expect(fallback.runs).toHaveLength(0);
    } finally {
      delegator.shutdown();
    }
  });

  it.each([
    ["broken JSON", toolStep.slice(0, -2)],
    ["missing step type", JSON.stringify({ event: "step_update", step_update: { state: "done" } })],
  ])("blocks write replay after a newline-terminated malformed record (%s)", async (_, row) => {
    const agy = fakeAgy(() =>
      agy.runs.length === 1 ? { stdout: row + "\n" + zeroTurnQuota } : { answer: "second write" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: { noExecution: false, numTurns: 0 },
      });
      expect(agy.runs).toHaveLength(1);
    } finally {
      delegator.shutdown();
    }
  });

  it("remembers a corrupt step from a prior poll when shutdown produces a clean result", async () => {
    const { spawn, fallback } = stoppingChild({
      log: LOG_429 + "\n",
      initial: toolStep.slice(0, -2) + "\r\n",
      flush: zeroTurnQuota.trimEnd(),
    });
    const { delegator } = makeDelegator({ spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: { noExecution: false },
      });
      expect(fallback.runs).toHaveLength(0);
    } finally {
      delegator.shutdown();
    }
  });

  it("still allows failover for an intact startup error with a diagnostic preamble", async () => {
    const agy = fakeAgy(() =>
      agy.runs.length === 1
        ? { stdout: "error: " + LOG_429 + "\n\n" + zeroTurnQuota }
        : { answer: "safe fallback" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    try {
      expect((await delegator.run(write)).output).toBe("safe fallback");
      expect(agy.runs).toHaveLength(2);
    } finally {
      delegator.shutdown();
    }
  });

  it.each([
    ["escalation failed", "SIGKILL", true],
    ["no observed exit", "never", false],
  ] as const)(
    "blocks a second write when shutdown is unconfirmed (%s)",
    async (_, exitOn, escalationFailed) => {
      const { spawn, signals, fallback } = stoppingChild({
        log: LOG_429 + "\n",
        exitOn,
        escalationFailed,
      });
      const { delegator } = makeDelegator({ spawn });
      try {
        await expect(delegator.run(write)).rejects.toMatchObject({ treeKillUnconfirmed: true });
        expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
        expect(fallback.runs).toHaveLength(0);
      } finally {
        delegator.shutdown();
      }
    },
  );

  it("keeps evidence of work that arrives while stopping after an early login error", async () => {
    const { spawn } = stoppingChild({
      log: "error: not logged in, please login\n",
      flush: finalAnswer,
    });
    await expect(
      runAgy(
        { prompt: "q", cwd: "/repo", timeoutSec: 60, streamEvents: true },
        testConfig,
        fullCaps,
        { spawn, timing: { ...FAST_TIMING, authStallMs: 0 } },
      ),
    ).rejects.toMatchObject({
      kind: "unauthenticated",
      partialOutput: "edited",
      conversationId: "conv-1",
      usage: { totalTokens: 55 },
      usageKnown: true,
    });
  });

  it("retains the final envelope after cancellation without reporting success", async () => {
    const { spawn, signals } = stoppingChild({ flush: finalAnswer });
    const controller = new AbortController();
    const run = runAgy(
      { prompt: "q", cwd: "/repo", timeoutSec: 60, signal: controller.signal, streamEvents: true },
      testConfig,
      fullCaps,
      { spawn, timing: FAST_TIMING },
    );
    controller.abort();
    await expect(run).rejects.toMatchObject({
      finishedReason: "interrupted",
      partialOutput: "edited",
      conversationId: "conv-1",
      usage: { totalTokens: 55 },
      usageKnown: true,
    });
    expect(signals).toEqual(["SIGTERM"]);
  });
});
