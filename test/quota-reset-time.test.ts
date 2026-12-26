import { appendFileSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogTail } from "../src/logtail.js";
import { CooldownRegistry, QuotaError, QuotaResetTimes } from "../src/quota.js";
import { WarmQuotaDrain } from "../src/warm-stop.js";
import { envelopeJson, fakeAgy, makeDelegator, toolNamed, valueOf } from "./support.js";

const model = "gemini-3.8-flash-high";
const request = {
  tool: toolNamed("delegate"),
  args: { prompt: "first" },
  cwd: "/repo",
  timeoutSec: 60,
};
const followUp = {
  ...request,
  tool: toolNamed("follow_up"),
  args: { session_id: "conv-1", question: "more?" },
  conversationId: "conv-1",
};
const reset = "HTTP 429. Resets in 600s";
const short = "HTTP 429. Resets in 61s";
const invalid = "HTTP 429. Resets in 5ms";
const worked =
  JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 1,
      state: "ACTIVE",
      step_type: "agent_response",
      text_delta: "worked",
    },
  }) + "\n";
const success =
  JSON.stringify({
    event: "result",
    result: JSON.parse(envelopeJson({ conversationId: "conv-1", response: "ok" })),
  }) + "\n";
const result = (error: string) =>
  JSON.stringify({
    event: "result",
    result: JSON.parse(
      envelopeJson({
        status: "ERROR",
        error,
        numTurns: 0,
        totalTokens: 0,
        conversationId: "conv-1",
      }),
    ),
  }) + "\n";

it("uses the time of a warm result even if unrelated output follows before exit", async () => {
  let now = 1_000_000;
  const times = new QuotaResetTimes(() => now);
  const drain = new WarmQuotaDrain("", 4096, times);
  now += 2_000;
  drain.append(result(reset));
  now += 3_000;
  drain.append("unrelated diagnostic\n");
  const failure = await drain.finish(
    new QuotaError(model, {}),
    {
      proc: { write() {}, onData() {}, onExit() {}, kill() {} },
    },
    "",
    100,
  );
  expect(failure).toMatchObject({ resetSeconds: 600, resetAt: 1_002_000 });
});

it.each([
  ["retained", "old " + reset, reset + " end", 4, 1_000_000],
  ["repeated", reset, reset, reset.length, 1_002_000],
] as const)(
  "tracks a %s reset across a rolling stderr tail",
  async (_, before, after, dropped, at) => {
    let now = 1_000_000;
    const times = new QuotaResetTimes(() => now);
    times.observeStderr(before);
    const drain = new WarmQuotaDrain("", 4096, times);
    now += 2_000;
    const failure = await drain.finish(
      new QuotaError(model, {}),
      {
        proc: {
          write() {},
          onData() {},
          onExit() {},
          kill() {},
          stderr: () => after,
          stderrDropped: () => dropped,
        },
      },
      "",
      100,
    );
    expect(failure).toMatchObject({ resetSeconds: 600, resetAt: at });
  },
);

describe.each(["timer", "envelope"])("warm print timeout by %s", (mode) => {
  it.each(["log", "stderr"])("keeps the earlier %s reset time", async (source) => {
    let time = 1_000_000;
    const now = () => time;
    const cooldowns = new CooldownRegistry(undefined, now);
    const cold = fakeAgy({ envelope: { response: "ok", conversationId: "conv-1" } });
    let emit!: (text: string) => void;
    let sent!: () => void;
    const written = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const { delegator } = makeDelegator({
      cfg: { warmSessions: true },
      now,
      cooldowns,
      timing: { pollMs: 1_000 },
      accountQuota: async () => ({ available: false, reason: "offline" }),
      spawn: cold.spawn,
      spawnSession: () => ({
        write: () => sent(),
        onData: (cb) => {
          emit = cb;
        },
        onExit() {},
        stderr: () => (source === "stderr" ? reset : "HTTP 429"),
        kill() {
          return true;
        },
      }),
    });
    try {
      await delegator.run(request);
      vi.useFakeTimers();
      const read = vi
        .spyOn(LogTail.prototype, "read")
        .mockResolvedValue("")
        .mockResolvedValueOnce(source === "log" ? "Resets in 600s\n" : "");
      const failed = delegator.run({ ...followUp, timeoutSec: mode === "timer" ? 3 : 4 });
      const check = expect(failed).rejects.toMatchObject({
        name: "NotRepeatedError",
        cause: { name: "QuotaError", finishedReason: "print_timeout", resetSeconds: 600 },
      });
      await written;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledOnce();
      time += 2_000;
      await vi.advanceTimersByTimeAsync(2_000);
      if (mode === "envelope") {
        const event = JSON.parse(result("HTTP 429"));
        event.result.finished_reason = "print_timeout";
        emit(JSON.stringify(event) + "\n");
      }
      await check;
      expect(cooldowns.active()).toEqual([{ model, secondsLeft: 598 }]);
    } finally {
      delegator.shutdown();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});

it("limits the fresh minimum backoff to the failing model", () => {
  const cooldowns = new CooldownRegistry(undefined, () => 71_000);
  const observation = { ...cooldowns.observe(), resetAt: 1_000 };
  cooldowns.set(model, 5, "model_backoff", observation);
  cooldowns.set("sibling", 5, "estimate", observation);
  expect(cooldowns.active()).toEqual([{ model, secondsLeft: 60 }]);
});

describe.each(["cold", "warm"])("%s active turn", (mode) => {
  let shutdown: (() => void) | undefined;
  afterEach(() => {
    shutdown?.();
    shutdown = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function start(timeoutSec: number, initialReset: number) {
    const now = () => Date.now();
    // The registry clock can differ from the execution clock used for the deadline.
    const cooldowns = new CooldownRegistry(undefined, () => now() - 100_000);
    const cold = fakeAgy({ envelope: { response: "ok", conversationId: "conv-1" } });
    const kills: string[] = [];
    let sent!: () => void;
    const ready = new Promise<void>((resolve) => {
      sent = resolve;
    });
    let close!: () => void;
    const done = new Promise<void>((resolve) => {
      close = resolve;
    });
    let stdout = "";
    let emit = (chunk: string) => {
      stdout += chunk;
    };
    const kill = (signal: NodeJS.Signals) => {
      kills.push(signal);
      close();
      return true;
    };
    const { delegator } = makeDelegator({
      cfg: { warmSessions: true },
      now,
      cooldowns,
      timing: { pollMs: 1_000, quotaStallMs: 100_000 },
      accountQuota: async () => ({ available: false, reason: "offline" }),
      spawn:
        mode === "warm"
          ? cold.spawn
          : () => ({
              stdout: () => stdout,
              stderr: () => "",
              kill,
              wait: async () => {
                sent();
                await done;
                return { code: 0 };
              },
            }),
      spawnSession: () => ({
        write: () => sent(),
        onData: (cb) => {
          emit = cb;
        },
        onExit() {},
        kill,
      }),
    });
    shutdown = () => delegator.shutdown();
    if (mode === "warm") await delegator.run(request);
    vi.useFakeTimers();
    const read = vi
      .spyOn(LogTail.prototype, "read")
      .mockResolvedValue("")
      .mockResolvedValueOnce(`HTTP 429. Resets in ${initialReset}s\n`);
    const run = delegator
      .run({ ...(mode === "warm" ? followUp : { ...request, model }), timeoutSec })
      .catch((error: unknown) => error);
    await ready;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read).toHaveBeenCalledOnce();
    return {
      kills,
      read,
      cooldowns,
      emit,
      finish: (chunk: string) => {
        emit(chunk);
        close();
        return run;
      },
    };
  }

  it.each([
    ["expired reset", 5, "HTTP 429", 60],
    ["near-expiry reset", 80, "HTTP 429", 60],
    ["still-active reset", 150, "HTTP 429", 80],
    ["fresh terminal reset", 5, reset, 600],
  ] as const)("preserves the direct backoff with %s evidence", async (_, seconds, error, left) => {
    const turn = await start(240, seconds);
    await vi.advanceTimersByTimeAsync(1_000);
    turn.emit(worked);
    await vi.advanceTimersByTimeAsync(69_000);
    expect(turn.kills).toEqual([]);
    expect(await turn.finish(result(error))).toMatchObject({
      name: "NotRepeatedError",
      cause: { name: "QuotaError", partialOutput: "worked" },
    });
    expect(turn.cooldowns.active()).toEqual([{ model, secondsLeft: left }]);
  });

  it.each([
    ["idle poll", 60, "", false],
    ["poll with unrelated output", 60, "diagnostic\n", false],
    ["fresh 429 after progress", 120, "HTTP 429\n", true],
  ] as const)("keeps the original reset time during %s", async (_, timeout, later, progress) => {
    const turn = await start(timeout, 58);
    await vi.advanceTimersByTimeAsync(1_000);
    if (progress) {
      turn.emit(worked);
      await vi.advanceTimersByTimeAsync(68_000);
    }
    turn.read.mockResolvedValueOnce(later);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(turn.kills).toEqual([]);
    expect(await turn.finish(success)).toMatchObject({ output: "ok" });
  });

  it("acts on the same duration observed again past the active turn deadline", async () => {
    const turn = await start(60, 58);
    await vi.advanceTimersByTimeAsync(1_000);
    turn.read.mockResolvedValueOnce("HTTP 429. Resets in 58s\n");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(turn.kills[0]).toBe("SIGTERM");
    const failure = await turn.finish("");
    const expected = { name: "QuotaError", finishedReason: "quota_reset_after_deadline" };
    expect(failure).toMatchObject(mode === "warm" ? { cause: expected } : expected);
    expect(turn.cooldowns.active()).toEqual([{ model, secondsLeft: 60 }]);
  });
});

describe.each(["cold", "warm"])("%s reset evidence during shutdown", (mode) => {
  it.each([
    ["a new terminal reset", short, "", reset, "", "", 600],
    ["a new stderr reset", short, "", "HTTP 429", reset, "", 600],
    ["a new log reset", short, "", invalid, "", reset, 600],
    ["a reset split between reads", short, "", invalid, "", "n 600s", 600, "HTTP 429. Resets i"],
    ["a replaced stderr tail", short, "HTTP 429. Resets in 125s", invalid, reset, "", 600],
    ["the same duration repeated in the result", reset, "", reset, "", "", 600],
    ["the same duration repeated in the log", reset, "", invalid, "", reset, 600],
    ["only an early reset", reset, "", invalid, invalid, invalid, 598],
    [
      "unchanged early stderr above a late log",
      short,
      reset,
      invalid,
      reset + "\n" + invalid,
      short,
      598,
    ],
    ["a success during shutdown", short, "", reset, "", "", 0],
  ] as const)(
    "uses the right expiry for %s",
    async (_, earlyLog, initialStderr, error, lateStderr, lateLog, left, carry?: string) => {
      let time = 1_000_000;
      const now = () => time;
      const cooldowns = new CooldownRegistry(undefined, now);
      let stderr: string = initialStderr;
      const initialLog = earlyLog + "\n" + (carry ?? "");
      let stopped = false;
      const stop = (log: string) => {
        stopped = true;
        // The clear guard predates these two seconds. A reset observed now does not.
        time += 2_000;
        if (!left) cooldowns.clear([model]);
        stderr = lateStderr;
        if (lateLog) appendFileSync(log, lateLog);
      };
      const cold = fakeAgy(
        mode === "warm"
          ? { envelope: { response: "ok", conversationId: "conv-1" } }
          : { neverExit: true, log: initialLog },
      );
      const { delegator } = makeDelegator({
        cfg: { warmSessions: true },
        // A caller may inject the cooldown clock independently of the execution deadline.
        cooldowns,
        accountQuota: async () => ({ available: false, reason: "offline" }),
        spawn: (file, args, opts) => {
          const proc = cold.spawn(file, args, opts);
          if (mode === "warm") return proc;
          return {
            ...proc,
            stdout: () => (stopped ? result(error) : ""),
            stderr: () => stderr,
            kill(signal) {
              if (signal === "SIGTERM") stop(valueOf(args, "--log-file")!);
              return proc.kill(signal);
            },
          };
        },
        spawnSession: (_file, args) => {
          const log = valueOf(args, "--log-file")!;
          let emit!: (text: string) => void;
          let exit!: () => void;
          let close!: () => void;
          const done = new Promise<void>((resolve) => {
            close = resolve;
          });
          return {
            write: () => writeFileSync(log, initialLog),
            onData: (cb) => {
              emit = cb;
            },
            onExit: (cb) => {
              exit = cb;
            },
            stderr: () => stderr,
            wait: () => done,
            kill(signal) {
              if (signal !== "SIGTERM") return;
              stop(log);
              emit(result(error));
              close();
              exit();
              return true;
            },
          };
        },
      });
      try {
        if (mode === "warm") await delegator.run(request);
        const failed = delegator.run(mode === "warm" ? followUp : { ...request, model });
        const quota = { name: "QuotaError", resetSeconds: 600 };
        await expect(failed).rejects.toMatchObject(
          mode === "warm" ? { name: "NotRepeatedError", cause: quota } : quota,
        );
        expect(time).toBe(1_002_000);
        expect(cold.runs).toHaveLength(1);
        expect(cooldowns.active()).toEqual(left ? [{ model, secondsLeft: left }] : []);
        if (left) {
          time += left * 1_000 - 1;
          expect(cooldowns.cooling(model)).toBe(true);
          time++;
          expect(cooldowns.cooling(model)).toBe(false);
        }
      } finally {
        delegator.shutdown();
      }
    },
  );
});
