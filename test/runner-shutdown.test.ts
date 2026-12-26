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
const resultLine = (json: string) =>
  JSON.stringify({ event: "result", result: JSON.parse(json) }) + "\n";
const quotaWithUsage = (usage: unknown) =>
  JSON.stringify({ ...JSON.parse(zeroTurnQuota), usage }) + "\n";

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
  it.each([
    ["wrapped", resultLine(finalAnswer), resultLine(zeroTurnQuota)],
    ["bare", finalAnswer, zeroTurnQuota],
    ["mixed", finalAnswer, resultLine(zeroTurnQuota).trimEnd()],
    [
      "lower streamed usage before final spend",
      '{"event":"step_update","step_update":{"step_type":"agent_response","usage":{"total_tokens":5}}}\n' +
        resultLine(finalAnswer),
      resultLine(zeroTurnQuota),
    ],
  ])("keeps work preceding a contradictory zero-turn error (%s)", async (_, first, last) => {
    const agy = fakeAgy(() =>
      agy.runs.length === 1 ? { stdout: first + last } : { answer: "second write" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: {
          noExecution: false,
          partialOutput: "edited",
          numTurns: 1,
          usage: { totalTokens: 55 },
          usageKnown: false,
        },
      });
      expect(agy.runs).toHaveLength(1);
    } finally {
      delegator.shutdown();
    }
  });

  it.each([
    ["error then success", zeroTurnQuota, finalAnswer],
    ["two successes", finalAnswer, envelopeJson({ response: "newer", totalTokens: 10 })],
  ])("never reports success after conflicting terminal results (%s)", async (_, first, last) => {
    const agy = fakeAgy({ stdout: resultLine(first) + resultLine(last) });
    await expect(
      runAgy(
        { prompt: "edit", cwd: "/repo", timeoutSec: 60, streamEvents: true },
        testConfig,
        fullCaps,
        { spawn: agy.spawn, timing: FAST_TIMING },
      ),
    ).rejects.toMatchObject({
      kind: "agy_error",
      finishedReason: "duplicate_result",
      noExecution: false,
      usageKnown: false,
      usage: { totalTokens: 55 },
      partialOutput: JSON.parse(last).response,
    });
    expect(agy.runs).toHaveLength(1);
  });

  it("counts separate terminal results across polls even if both claim zero turns", async () => {
    const { spawn, fallback } = stoppingChild({
      log: LOG_429 + "\n",
      initial: resultLine(zeroTurnQuota),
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

  it.each([
    ["string counter", { total_tokens: "55" }],
    ["unknown representation", { tokens: 55 }],
    ["null", null],
    ["negative", { ...JSON.parse(zeroTurnQuota).usage, output_tokens: -1 }],
    ["incomplete", { total_tokens: 0 }],
  ] as const)("does not treat malformed usage as zero spend (%s)", async (_, usage) => {
    const agy = fakeAgy(() =>
      agy.runs.length === 1 ? { stdout: quotaWithUsage(usage) } : { answer: "second write" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    try {
      await expect(delegator.run(write)).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: { noExecution: false, usageKnown: false },
      });
      expect(agy.runs).toHaveLength(1);
    } finally {
      delegator.shutdown();
    }
  });

  it.each([
    ["bare duplicates", finalAnswer + zeroTurnQuota],
    ["bad usage in a wrapped result", resultLine(quotaWithUsage({ total_tokens: "55" }))],
  ])("also blocks unsafe replay with json output (%s)", async (_, stdout) => {
    await expect(
      runAgy(
        { prompt: "edit", cwd: "/repo", timeoutSec: 60, mode: "accept-edits" },
        testConfig,
        fullCaps,
        { spawn: fakeAgy({ stdout }).spawn, timing: FAST_TIMING },
      ),
    ).rejects.toMatchObject({ noExecution: false });
  });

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
