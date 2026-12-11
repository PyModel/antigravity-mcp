import { afterEach, describe, expect, it, vi } from "vitest";
import { renderRunRecord, renderSteerResult } from "../src/render.js";
import { MemoryRunStore } from "../src/run-store.js";
import { canSafelyRepeat, type DelegationRequest } from "../src/delegation-types.js";
import {
  fakeAgy,
  LISTING,
  makeDelegator,
  toolNamed,
  valueOf,
  type DelegatorOptions,
  type FakeAgyOptions,
  type FakeAgyPlan,
} from "./support.js";

const high = "gemini-3.8-flash-high";
const medium = "gemini-3.8-flash-medium";
const request = {
  tool: toolNamed("web_lookup"),
  args: { query: "test" },
  cwd: process.cwd(),
  timeoutSec: 60,
};
const write = {
  ...request,
  cwd: "/repo",
  tool: toolNamed("delegate"),
  args: { prompt: "edit" },
  write: true,
};
const quota = "RESOURCE_EXHAUSTED 429";
const network = "read tcp 10.0.0.1:443: EOF";
const line = (row: object) => JSON.stringify(row) + "\n";
const usage = (tokens: number, cache = 0) => ({
  input_tokens: tokens,
  output_tokens: 0,
  thinking_tokens: 0,
  cache_read_tokens: cache,
  total_tokens: tokens,
});
const fail = (error = quota, tokens = 80, cache = 0): FakeAgyOptions => ({
  stdout: line({
    type: "result",
    status: "ERROR",
    error,
    num_turns: 1,
    response: "",
    usage: usage(tokens, cache),
  }),
  exitCode: 3,
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});
function fixture(plan: FakeAgyOptions | FakeAgyPlan, opts: DelegatorOptions = {}) {
  const agy = fakeAgy(plan);
  const store = new MemoryRunStore();
  const { delegator: d } = makeDelegator({ ...opts, spawn: agy.spawn, runStore: store });
  cleanups.push(() => d.shutdown());
  return { agy, d, store };
}

describe("write retries", () => {
  it("never repeats while the previous process may still be alive", () => {
    const err = {
      treeKillUnconfirmed: true,
      noExecution: true,
      numTurns: 0,
      usageKnown: true,
      usage: { totalTokens: 0 },
    };
    expect(canSafelyRepeat(err, false, false)).toBe(false);
    expect(canSafelyRepeat(err, true, false, true)).toBe(false);
    expect(canSafelyRepeat({ ...err, numTurns: 1 }, true, false)).toBe(false);
  });
  it.each([
    ["missing turn count", undefined, false],
    ["invalid turn count", -1, false],
    ["silent tool step", 0, true],
  ] as const)("does not repeat a 429 after %s", async (_, turns, step) => {
    const stdout =
      (step
        ? line({
            event: "step_update",
            step_update: { step_index: 1, state: "running", step_type: "tool_call" },
          })
        : "") +
      line({
        type: "result",
        status: "ERROR",
        error: quota,
        num_turns: turns,
        response: "",
        usage: usage(0),
      });
    const { agy, d, store } = fixture({ stdout, exitCode: 3 });
    await expect(d.run(write)).rejects.toThrow("Not failed over");
    expect(agy.runs).toHaveLength(1);
    expect(store.list(1)[0]).toMatchObject({ failureKind: "quota", replayRefused: true });
  });
  it.each([
    ["cache spend", { usage: usage(0, 9) }],
    ["nonzero input", { usage: { ...usage(0), input_tokens: 2 } }],
    ["structured output", { structured_output: { done: true } }],
    ["denied action", { denied_actions: [{ action: "write" }] }],
  ])("does not replay a zero-turn envelope reporting %s", async (_, detail) => {
    const { d, agy } = fixture({
      stdout: line({
        type: "result",
        status: "ERROR",
        error: quota,
        num_turns: 0,
        response: "",
        usage: usage(0),
        ...detail,
      }),
      exitCode: 3,
    });
    await expect(d.run(write)).rejects.toThrow("Not failed over");
    expect(agy.runs).toHaveLength(1);
  });
  it("permits a proven pre-turn failure", async () => {
    let calls = 0;
    const { agy, d } = fixture(() =>
      ++calls === 1
        ? {
            stdout: line({
              type: "result",
              status: "ERROR",
              error: quota,
              num_turns: 0,
              response: "",
              usage: usage(0),
            }),
            exitCode: 3,
          }
        : { answer: "ok" },
    );
    expect((await d.run(write)).output).toBe("ok");
    expect(agy.runs).toHaveLength(2);
  });
});

describe("parent admission", () => {
  const parent = {
    ...request,
    tool: toolNamed("delegate_many"),
    args: { prompt: "test" },
    idempotencyKey: "group",
  };
  const legs = [
    { label: "a", model: high },
    { label: "b", model: medium },
  ];
  it("rechecks the key after concurrent model preparations", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { d, agy, store } = fixture(
      { answer: "ok" },
      {
        listing: async () => {
          await gate;
          return LISTING;
        },
      },
    );
    const pending = Promise.all([d.runMany(parent, legs), d.runMany(parent, legs)]);
    release();
    const [a, b] = await pending;
    expect(a.runId).toBe(b.runId);
    expect(agy.runs).toHaveLength(2);
    expect(store.list(10).filter((r) => r.fanoutParent)).toHaveLength(1);
  });
  it("refuses a new group if drain began during preparation", async () => {
    const { d, agy, store } = fixture(
      { answer: "ok" },
      {
        listing: async () => {
          d.setDraining(true);
          return LISTING;
        },
      },
    );
    await expect(d.runMany(parent, legs)).rejects.toThrow(/draining/);
    expect(store.list(10)).toEqual([]);
    expect(agy.runs).toHaveLength(0);
  });
  it("applies retry_failed once at the parent and runs both new children", async () => {
    let failed = true;
    const { d, agy, store } = fixture(() =>
      failed ? fail("first attempt failed") : { answer: "ok" },
    );
    const a = await d.runMany(parent, legs);
    for (const r of [store.list(10), d.recentRuns(10)]) {
      const group = r.find((item) => item.runId === a.runId);
      expect(group).toMatchObject({ usageKnown: true, usage: { totalTokens: 160 }, numTurns: 2 });
      expect(group?.fanout?.legs.map((l) => l.tokens)).toEqual([80, 80]);
    }
    failed = false;
    const b = await d.runMany({ ...parent, retryFailed: true }, legs);
    expect(agy.runs).toHaveLength(4);
    expect(store.list(10).find((r) => r.runId === b.runId)).toMatchObject({
      attempt: 2,
      priorAttemptRunId: a.runId,
      state: "completed",
    });
  });
});

describe("one budget per call", () => {
  it.each(["tokens", "cache"] as const)(
    "reduces the next stream's %s ceiling and retains overshoot",
    async (kind) => {
      let calls = 0;
      const cache = kind === "cache" ? 80 : 0;
      const { d, agy, store } = fixture(() =>
        ++calls === 1
          ? fail(quota, 80, cache)
          : {
              stdout:
                line({
                  event: "step_update",
                  step_update: {
                    step_index: 1,
                    state: "running",
                    step_type: "agent_response",
                    usage: usage(80, cache),
                  },
                }) +
                line({
                  type: "result",
                  status: "SUCCESS",
                  usage: usage(80, cache),
                  num_turns: 1,
                  response: "late result",
                }),
            },
      );
      const limits = kind === "tokens" ? { maxTokens: 100 } : { maxCacheReadTokens: 100 };
      await expect(d.run({ ...request, ...limits })).rejects.toThrow(/80 >= 20/);
      expect(agy.runs).toHaveLength(2);
      expect(store.list(1)[0]?.usage).toMatchObject({
        totalTokens: 160,
        cacheReadTokens: cache * 2,
      });
    },
  );
  it("reports both attempts even when the final usage arrives after the last stream step", async () => {
    let calls = 0;
    const { d, store } = fixture(() =>
      ++calls === 1 ? fail() : { envelope: { response: "late", totalTokens: 80 } },
    );
    const result = await d.run({ ...request, maxTokens: 100 });
    expect(result.usage.totalTokens).toBe(160);
    expect(result.note).toContain("160 tokens exceeded the limit of 100");
    expect(store.list(1)[0]?.note).toBe(result.note);
    expect(result.numTurns).toBe(2);
    expect(d.status().usage.reduce((sum, r) => sum + r.totalTokens, 0)).toBe(160);
    expect(store.list(1)[0]?.usage).toEqual(result.usage);
  });
  it("warns when the first cache report arrives only at completion", async () => {
    const { d } = fixture({ envelope: { response: "late" } });
    const result = await d.run({ ...request, maxCacheReadTokens: 5 });
    expect(result.note).toContain("7 cached reads exceeded the limit of 5");
  });
  it("does not relaunch after spending the entire budget", async () => {
    const { d, agy } = fixture(fail());
    await expect(d.run({ ...request, maxTokens: 80 })).rejects.toThrow(/quota/i);
    expect(agy.runs).toHaveLength(1);
  });
  it("keeps incomplete counters unknown and fails closed under a ceiling", async () => {
    const unknown = {
      stdout: line({ status: "ERROR", error: quota, num_turns: 1, usage: { total_tokens: 8 } }),
      exitCode: 1,
    };
    const { d, agy } = fixture(unknown);
    await expect(d.run({ ...request, maxTokens: 100 })).rejects.toThrow(/quota/i);
    expect(agy.runs).toHaveLength(1);
    let calls = 0;
    const unlimited = fixture(() =>
      ++calls === 1 ? unknown : { envelope: { response: "recovered", totalTokens: 12 } },
    );
    const result = await unlimited.d.run(request);
    expect(result.usageKnown).toBe(false);
    expect(result.usage.totalTokens).toBe(20);
  });
  it("never sends a warm prompt or a cold fallback when resident startup exhausted the deadline", async () => {
    let now = 10000;
    const writePrompt = vi.fn(() => {
      throw new Error("unexpected prompt");
    });
    const { d, agy, store } = fixture(
      {},
      {
        cfg: { warmSessions: true },
        now: () => now,
        spawnSession: () => {
          now += 1000;
          return { write: writePrompt, onData: () => {}, onExit: () => {}, kill: () => {} };
        },
      },
    );
    await expect(
      d.run({
        ...request,
        tool: toolNamed("follow_up"),
        args: { session_id: "conv-1", question: "more?" },
        conversationId: "conv-1",
        timeoutSec: 1,
      }),
    ).rejects.toMatchObject({ finishedReason: "not_started" });
    expect(writePrompt).not.toHaveBeenCalled();
    expect(agy.runs).toHaveLength(0);
    expect(store.list(1)[0]?.deadline).toBe(11000);
  });
  it.each([1, 5])(
    "ends retry admission at the earlier of the %is deadline or the breaker limit and keeps the original failure",
    async (timeoutSec) => {
      vi.useFakeTimers();
      let failed!: () => void;
      const failureChecked = new Promise<void>((resolve) => (failed = resolve));
      const { d, agy } = fixture(fail(network), {
        cfg: { upstreamWaitSec: 1 },
        timing: { retryDelayMs: 500, upstreamHoldMs: 5000 },
        snapshot: async () => {
          if (agy.runs.length) failed();
          return { method: "scan", digest: "clean" };
        },
      });
      try {
        const queued = await d.dispatch({ ...request, timeoutSec }, { background: true });
        if (queued.kind !== "detached") throw new Error("expected detached run");
        await failureChecked;
        await vi.advanceTimersByTimeAsync(Math.min(timeoutSec * 1000, 1500));
        const { record } = await d.getRun(queued.record.runId);
        expect(record).toMatchObject({
          state: "failed",
          failureKind: "network",
          usage: { totalTokens: 80 },
        });
        expect(record.error).toContain("EOF");
        expect(record.error).not.toContain("retrying it is safe");
        expect(record.finishedReason).not.toBe("not_started");
        expect(agy.runs).toHaveLength(1);
      } finally {
        d.shutdown();
        vi.useRealTimers();
      }
    },
  );
  it("starts one deadline after preparation, then shares it across fallback and steering", async () => {
    let now = 10000;
    let preparing: string | undefined;
    let release!: () => void, arrived!: () => void;
    const held = new Promise<void>((r) => (release = r)),
      started = new Promise<void>((r) => (arrived = r));
    let calls = 0;
    const { d, agy, store } = fixture(
      () => {
        calls++;
        if (calls === 1) {
          now += 10000;
          return fail();
        }
        if (calls === 2) {
          arrived();
          return { envelope: { response: "answer", conversationId: "sess-1" }, hold: held };
        }
        return { envelope: { response: "continued", conversationId: "sess-1" } };
      },
      {
        now: () => now,
        snapshot: async () => {
          if (!preparing) {
            preparing = renderRunRecord(store.list(1)[0]!, "abc");
            now += 50000;
          }
          return { method: "scan", digest: "clean" };
        },
      },
    );
    const outcome = d.run(request);
    await started;
    const active = store.list(1)[0]!;
    const steer = d.steerRun(active.runId, "please add context");
    release();
    const result = await outcome;
    expect(preparing).not.toContain("deadline:");
    expect(active).toMatchObject({ startedAt: 10000, deadline: 120000 });
    expect(renderRunRecord(active, "abc")).toContain("deadline: 120000");
    expect(renderSteerResult(steer, "abc")).toContain(new Date(120000).toISOString());
    expect(agy.runs.map((args) => valueOf(args, "--print-timeout"))).toEqual(["60s", "50s", "50s"]);
    expect(result.output).toContain("continued");
    expect(store.list(1)[0]?.deadline).toBe(120000);
  });
  it("propagates elapsed time and refuses retries past the deadline", async () => {
    let now = 10000;
    const { d, agy } = fixture(
      () => {
        now += 35000;
        return fail(network);
      },
      { now: () => now },
    );
    await expect(d.run(request)).rejects.toThrow();
    expect(agy.runs.map((args) => valueOf(args, "--print-timeout"))).toEqual(["60s", "25s"]);
    const other = fixture(
      () => {
        now += 60000;
        return fail();
      },
      { now: () => now },
    );
    await expect(other.d.run(request)).rejects.toThrow();
    expect(other.agy.runs).toHaveLength(1);
  });
  it("rejects a retry when the backoff consumes the remaining time", async () => {
    let now = 10000;
    const { d, agy } = fixture(
      () => {
        now += 59999;
        return fail(network);
      },
      { now: () => now, timing: { retryDelayMs: 2 } },
    );
    await expect(d.run(request)).rejects.toThrow(/EOF/);
    expect(agy.runs).toHaveLength(1);
  });
  it("cancels a backoff without relaunching or losing the billed attempt", async () => {
    const { d, agy } = fixture(fail(network), { timing: { retryDelayMs: 30000 } });
    const queued = await d.dispatch(request, { background: true });
    if (queued.kind !== "detached") throw new Error("expected background run");
    const runId = queued.record.runId;
    await vi.waitFor(() => expect(d.status().usage[0]?.totalTokens).toBe(80));
    await d.cancelRun({ runId });
    const { record } = await d.getRun(runId, { waitSec: 1 });
    expect(record).toMatchObject({ state: "cancelled", usage: { totalTokens: 80 } });
    expect(record.attempts?.join(" ") ?? "").not.toContain("retried once");
    expect(agy.runs).toHaveLength(1);
  });
  it("does not reset the network allowance on model switch", async () => {
    let calls = 0;
    const { d, agy } = fixture(() => fail(++calls === 2 ? quota : network));
    await expect(d.run(request)).rejects.toThrow(/EOF/);
    expect(agy.runs.map(agy.modelOf)).toEqual([high, high, medium]);
  });
});

describe("recovery records", () => {
  it("keeps an exhausted route's key and reserves not_started for an entirely cooling route", async () => {
    const { d, agy, store } = fixture(fail());
    const keyed = { ...request, idempotencyKey: "ran" };
    await expect(d.dispatch(keyed)).rejects.toThrow(/quota-exhausted/);
    const first = store.list(1)[0]!;
    expect(first.finishedReason).not.toBe("not_started");
    expect(first).toMatchObject({
      failureKind: "quota",
      usageKnown: true,
      usage: { totalTokens: 160 },
      model: medium,
    });
    expect(first.attempts).toHaveLength(2);
    expect(await d.dispatch(keyed)).toMatchObject({
      kind: "saved",
      record: { runId: first.runId },
    });
    await expect(d.dispatch({ ...request, idempotencyKey: "cooling" })).rejects.toThrow(/cooling/);
    expect(store.list(3).find((r) => r.idempotencyKey === "cooling")?.finishedReason).toBe(
      "not_started",
    );
    expect(agy.runs).toHaveLength(2);
  });
  it("identifies the fallback model in both recent and durable failure records", async () => {
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((r) => (release = r)),
      started = new Promise<void>((r) => (entered = r));
    const { d, store } = fixture((args) => {
      if (valueOf(args, "--model") === high) return fail();
      entered();
      return { ...fail("unexpected error"), hold: gate };
    });
    const outcome = expect(d.run(request)).rejects.toThrow(/unexpected error/);
    await started;
    try {
      expect(d.activeRuns()[0]).toMatchObject({ model: medium, effort: "medium" });
      expect(store.list(1)[0]).toMatchObject({ model: medium, effort: "medium" });
    } finally {
      release();
      await outcome;
    }
    for (const r of [store.list(1)[0], d.recentRuns(1)[0]]) {
      expect(r).toMatchObject({ model: medium, effort: "medium", usage: { totalTokens: 160 } });
      expect(r?.attempts?.[0]).toContain(high);
    }
  });
  it("honors explicit and saved pins during cooldown without repinning automatic routes", async () => {
    const { d, agy } = fixture((args) =>
      valueOf(args, "--model") === high ? fail() : { answer: "ok" },
    );
    await d.run(request);
    await d.run(request);
    await expect(d.run({ ...request, model: high })).rejects.toThrow();
    await d.setPreference("gemini-flash@latest-high", "high");
    await d.run(request);
    expect(agy.runs.map(agy.modelOf)).toEqual([high, medium, medium, high, high, medium]);
  });
  it("rejects different explicit execution and output arguments for a completed key", async () => {
    const { d, agy } = fixture({ answer: "ok" });
    const keyed = { ...request, idempotencyKey: "once", model: high };
    await d.dispatch(keyed);
    expect((await d.dispatch(keyed)).kind).toBe("saved");
    const changed: Partial<DelegationRequest>[] = [
      { model: medium },
      { effort: "high" },
      { jsonSchema: '{"type":"object"}' },
      { dirs: ["test"] },
      { referenceDirs: ["src"] },
      { agent: "alternate" },
      { maxTokens: 100 },
    ];
    for (const patch of changed) {
      await expect(d.dispatch({ ...keyed, ...patch })).rejects.toThrow(/different arguments/);
    }
    expect(agy.runs).toHaveLength(1);
  });
  it("permits a changed brief and model on an intentional failed retry", async () => {
    let calls = 0;
    const { d } = fixture(() => (++calls === 1 ? fail("unexpected error") : { answer: "ok" }));
    const keyed = { ...request, idempotencyKey: "again", model: high };
    await expect(d.dispatch(keyed)).rejects.toThrow();
    const b = await d.dispatch({
      ...keyed,
      retryFailed: true,
      args: { query: "revised" },
      model: medium,
    });
    expect(b).toMatchObject({ kind: "completed", delegation: { model: medium, attempt: 2 } });
  });
});
