import { afterEach, describe, it, expect, vi } from "vitest";
import { LogTail } from "../src/logtail.js";
import type { Config } from "../src/config.js";
import { InvalidRequestError } from "../src/failure.js";
import {
  turnMessage,
  WarmSessions,
  WarmTimeout,
  WarmTurnUncertain,
  WarmUnavailable,
  type SessionProcess,
  type SessionSpawnOptions,
} from "../src/warm.js";

const TURN = { timeoutMs: 60_000 };
import { fullCaps, oldCaps, testConfig } from "./support.js";

const cfg: Config = { ...testConfig, warmSessions: true, warmMax: 2, warmIdleSec: 300 };
const livePools: WarmSessions[] = [];
function trackPool(pool: WarmSessions): WarmSessions {
  livePools.push(pool);
  return pool;
}
afterEach(() => {
  for (const pool of livePools.splice(0)) pool.shutdown();
});

/** A resident agy that answers whatever the driver writes to it. */
function fakeSession() {
  const spawned: ({ args: string[] } & SessionSpawnOptions)[] = [];
  const written: string[] = [];
  const kills: string[] = [];
  let activeEmit: (chunk: string) => void = () => {};
  let activeExit: () => void = () => {};

  const spawnSession = (
    _file: string,
    args: string[],
    opts: { cwd: string; env?: Record<string, string> },
  ): SessionProcess => {
    spawned.push({ args, ...opts });
    let procEmit: (chunk: string) => void = () => {};
    let procExit: () => void = () => {};
    return {
      write: (line) => {
        activeEmit = procEmit;
        activeExit = procExit;
        written.push(line);
      },
      onData: (cb) => {
        procEmit = cb;
        activeEmit = cb;
      },
      onExit: (cb) => {
        procExit = cb;
        activeExit = cb;
      },
      kill: (signal) => {
        kills.push(signal);
      },
    };
  };

  const result = (response: string, conversationId = "conv-1", totalTokens = 2) =>
    `${JSON.stringify({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "SUCCESS",
        response,
        num_turns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: totalTokens,
        },
      },
    })}\n`;

  const step = (text: string, usage?: Record<string, number>) =>
    `${JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: text,
        usage,
      },
    })}\n`;

  // `activeEmit` forwards through the closure to whichever resident received the
  // latest write, so reusing an earlier session in multi-session tests answers it.
  return {
    spawnSession,
    spawned,
    written,
    kills,
    answer: (r: string, totalTokens?: number) => activeEmit(result(r, "conv-1", totalTokens)),
    emit: (chunk: string) => activeEmit(chunk),
    result,
    step,
    die: () => activeExit(),
  };
}

describe("turnMessage", () => {
  it("uses the exact envelope agy accepts, found by probing its rejections", () => {
    expect(turnMessage("hello")).toBe('{"event":"user","message":{"content":"hello"}}\n');
  });
});

describe("WarmSessions", () => {
  it("is disabled when the config says so or agy cannot stream", () => {
    const s = fakeSession();
    expect(
      new WarmSessions({ ...cfg, warmSessions: false }, fullCaps, { spawnSession: s.spawnSession })
        .enabled,
    ).toBe(false);
    expect(new WarmSessions(cfg, oldCaps, { spawnSession: s.spawnSession }).enabled).toBe(false);
    expect(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }).enabled).toBe(true);
  });

  it("starts one resident process per conversation and reuses it for the next turn", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });

    const first = warm.turn("conv-1", "/repo", "question one", TURN);
    s.answer("answer one");
    expect(await first).toMatchObject({ response: "answer one" });

    const second = warm.turn("conv-1", "/repo", "question two", TURN);
    s.answer("answer two");
    expect(await second).toMatchObject({ response: "answer two" });

    expect(s.spawned).toHaveLength(1);
    expect(s.written).toEqual([turnMessage("question one"), turnMessage("question two")]);
    expect(warm.stats()).toEqual({ resident: 1, keys: ["conv-1"] });
    warm.shutdown();
  });

  it("keeps a fork busy and its log available until the final read finishes", async () => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    let finish!: (chunk: string) => void;
    const last = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const read = vi.spyOn(LogTail.prototype, "read").mockReturnValueOnce(last);
    try {
      const turn = warm.turn("conv-1", "/repo", "q", TURN);
      s.emit(s.result("fork", "conv-new"));
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(s.kills).toEqual([]);
      await expect(warm.turn("conv-1", "/repo", "again", TURN)).rejects.toThrow(/already running/);
      finish("final log line\n");
      expect(await turn).toMatchObject({ quotaLog: "final log line\n" });
      expect(s.kills.length).toBeGreaterThan(0);
      expect(warm.stats().resident).toBe(0);
    } finally {
      finish("");
      read.mockRestore();
    }
  });

  it("resumes the conversation it was given, in stream-json both ways", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const p = warm.turn("conv-9", "/repo", "q", TURN);
    s.answer("a");
    await p;
    const args = s.spawned[0]!.args;
    expect(args).toEqual(
      expect.arrayContaining([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--conversation",
        "conv-9",
        "--add-dir",
        "/repo",
        "--disable-slash-commands",
      ]),
    );
    warm.shutdown();
  });

  it("streams partial text to the progress callback before the result arrives", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const seen: string[] = [];
    const p = warm.turn("conv-1", "/repo", "q", { ...TURN, onProgress: (t) => seen.push(t) });
    s.emit(s.step("par"));
    s.emit(s.step("tial"));
    s.answer("partial");
    await p;
    expect(seen).toEqual(["par", "partial"]);
    warm.shutdown();
  });

  it("survives an NDJSON line split across two chunks", async () => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const seen: string[] = [];
    const p = warm.turn("conv-1", "/repo", "q", { ...TURN, onProgress: (t) => seen.push(t) });
    const stepLine = s.step("hello");
    s.emit(stepLine.slice(0, 20));
    s.emit(stepLine.slice(20));
    const resultLine = s.result("hello");
    const cut = Math.floor(resultLine.length / 2);
    s.emit(resultLine.slice(0, cut));
    s.emit(resultLine.slice(cut));
    expect(await p).toMatchObject({ response: "hello" });
    expect(seen).toEqual(["hello"]);
    warm.shutdown();
  });

  it("reports a process that dies after the turn was sent as uncertain, not as run-cold", async () => {
    // The prompt reached agy's stdin, so it may have run. A cold re-run could
    // apply its effects a second time; the caller has to be told instead.
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const p = warm.turn("conv-1", "/repo", "q", TURN);
    s.die();
    await expect(p).rejects.toThrow(WarmTurnUncertain);
    expect(warm.stats().resident).toBe(0);
    warm.shutdown();
  });

  it("refuses a second concurrent turn on one session instead of interleaving them", async () => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const first = warm.turn("conv-1", "/repo", "one", TURN);
    await expect(warm.turn("conv-1", "/repo", "two", TURN)).rejects.toThrow(InvalidRequestError);
    s.answer("done");
    await first;
    warm.shutdown();
  });

  it("evicts the least recently used session once the cap is reached", async () => {
    const s = fakeSession();
    let clock = 1_000;
    const warm = trackPool(
      new WarmSessions({ ...cfg, warmMax: 2 }, fullCaps, {
        spawnSession: s.spawnSession,
        now: () => (clock += 100),
      }),
    );
    for (const id of ["a", "b"]) {
      const p = warm.turn(id, "/repo", "q", TURN);
      s.emit(s.result("ok", id));
      await p;
    }
    // Re-touch "a" so "b" is strictly the least recently used resident.
    const touchA = warm.turn("a", "/repo", "q2", TURN);
    s.emit(s.result("ok-a2", "a"));
    await touchA;

    expect(warm.stats().resident).toBe(2);
    const p = warm.turn("c", "/repo", "q", TURN);
    s.emit(s.result("ok", "c"));
    await p;
    expect(warm.stats().resident).toBe(2);
    expect(warm.stats().keys.sort()).toEqual(["a", "c"]);
    expect(s.kills).toContain("SIGTERM");
    warm.shutdown();
  });

  it("kills every resident process on shutdown", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const p = warm.turn("conv-1", "/repo", "q", TURN);
    s.answer("ok");
    await p;
    warm.shutdown();
    // SIGKILL immediately, not on a deferred timer: on the way out there is no
    // later, and these children are detached with permissions skipped, so one
    // that ignores SIGTERM would outlive the bridge for good.
    expect(s.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(warm.stats().resident).toBe(0);
  });

  it("reports each turn's own usage, not agy's running total for the conversation", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const first = warm.turn("conv-1", "/repo", "one", TURN);
    s.answer("a", 7815);
    expect((await first).usage.totalTokens).toBe(7815);
    const second = warm.turn("conv-1", "/repo", "two", TURN);
    s.answer("b", 15709);
    expect((await second).usage.totalTokens).toBe(15709 - 7815);
    warm.shutdown();
  });

  it.each(["exit", "abort", "timeout"])("counts only the current warm turn on %s", async (end) => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const first = warm.turn("conv-1", "/repo", "one", TURN);
    s.answer("a", 100);
    await first;

    const ac = new AbortController();
    const seen: number[] = [];
    const seenSteps: number[] = [];
    const second = warm.turn("conv-1", "/repo", "two", {
      timeoutMs: end === "timeout" ? 10 : TURN.timeoutMs,
      signal: ac.signal,
      onProgress: (_, meta) => {
        seen.push(meta!.tokens);
        seenSteps.push(meta!.modelSteps ?? 0);
      },
    });
    // Live agy 1.6.4 emits per-step usage on step_update (not cumulative across
    // prior turns), so turn 2's step usage (30 < turn 1's 100) must be tracked
    // directly without subtracting turn 1's cumulative total.
    s.emit(s.step("partial", { total_tokens: 30, input_tokens: 20, output_tokens: 10 }));
    s.emit(s.step(" continued"));
    if (end === "exit") s.die();
    if (end === "abort") ac.abort();
    await expect(second).rejects.toMatchObject({
      usage: { totalTokens: 30, inputTokens: 20, outputTokens: 10 },
    });
    expect(seen).toEqual([30, 30]);
    expect(seenSteps).toEqual([1, 1]);
  });

  it("does not wipe usageSoFar when an intermediate turn lacks usage metadata", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const first = warm.turn("conv-1", "/repo", "one", TURN);
    s.answer("a", 500);
    expect((await first).usage.totalTokens).toBe(500);

    // Second turn omits usage (usageKnown: false) — must not reset baseline to 0.
    const second = warm.turn("conv-1", "/repo", "two", TURN);
    s.emit(
      `${JSON.stringify({
        event: "result",
        result: { conversation_id: "conv-1", status: "SUCCESS", response: "b", num_turns: 2 },
      })}\n`,
    );
    expect((await second).usageKnown).toBe(false);

    // Third turn reports cumulative 800 -> delta must be 300, not 800.
    const third = warm.turn("conv-1", "/repo", "three", TURN);
    s.answer("c", 800);
    expect((await third).usage.totalTokens).toBe(300);
    warm.shutdown();
  });

  it("classifies an async spawn error as WarmUnavailable rather than WarmTurnUncertain", async () => {
    let onExitCb: ((info?: { spawnError?: NodeJS.ErrnoException }) => void) | undefined;
    const warm = new WarmSessions(cfg, fullCaps, {
      spawnSession: () => ({
        write: () => {
          const err = Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" });
          queueMicrotask(() => onExitCb?.({ spawnError: err }));
        },
        onData: () => {},
        onExit: (cb) => {
          onExitCb = cb;
        },
        kill: () => {},
      }),
    });
    await expect(warm.turn("conv-1", "/repo", "q", TURN)).rejects.toThrow(WarmUnavailable);
    warm.shutdown();
  });

  it("attaches captured stderr and AGY_ERROR details when a resident dies mid-turn", async () => {
    let onExitCb: (() => void) | undefined;
    const stderrText =
      'fatal backend failure\nAGY_ERROR: {"status":"UNAVAILABLE","code":503,"error_id":"warm-1"}';
    const warm = new WarmSessions(cfg, fullCaps, {
      spawnSession: () => ({
        write: () => queueMicrotask(() => onExitCb?.()),
        onData: () => {},
        onExit: (cb) => {
          onExitCb = cb;
        },
        stderr: () => stderrText,
        kill: () => {},
      }),
    });
    const err = await warm.turn("conv-1", "/repo", "q", TURN).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WarmTurnUncertain);
    expect((err as Error).message).toContain("fatal backend failure");
    expect((err as { details?: { errorId?: string } }).details?.errorId).toBe("warm-1");
    warm.shutdown();
  });

  it("passes the extra environment to the resident process", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, {
      spawnSession: s.spawnSession,
      env: { AGY_DELEGATION_DEPTH: "1" },
    });
    const p = warm.turn("conv-1", "/repo", "q", TURN);
    s.answer("ok");
    await p;
    expect(s.spawned[0]!.env).toEqual({ AGY_DELEGATION_DEPTH: "1" });
    warm.shutdown();
  });

  it("does not reuse a resident for a session with another environment", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession });
    const first = warm.turn("conv-1", "/repo", "q", { ...TURN, baseEnv: { TOKEN: "a", X: "1" } });
    s.answer("ok");
    await first;
    // The same values in another order are the same environment.
    const again = warm.turn("conv-1", "/repo", "q", { ...TURN, baseEnv: { X: "1", TOKEN: "a" } });
    s.answer("ok");
    await again;
    expect(s.spawned).toHaveLength(1);
    expect(s.spawned[0]!.baseEnv).toEqual({ TOKEN: "a", X: "1" });

    await expect(
      warm.turn("conv-1", "/repo", "q", { ...TURN, baseEnv: { TOKEN: "b", X: "1" } }),
    ).rejects.toThrow(/different execution options/);
    expect(warm.stats().resident).toBe(0);
    warm.shutdown();
  });

  it("drops the session and reports the streamed text when a turn times out", async () => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const p = warm.turn("conv-1", "/repo", "q", { timeoutMs: 10 });
    s.emit(s.step("half an"));
    const err = (await p.catch((e: Error) => e)) as WarmTimeout;
    expect(err).toBeInstanceOf(WarmTimeout);
    expect(err.text).toBe("half an");
    expect(warm.stats().resident).toBe(0);
    expect(s.kills).toContain("SIGTERM");
    warm.shutdown();
  });

  it("drops the session and rejects as cancelled when the signal fires", async () => {
    const s = fakeSession();
    const warm = trackPool(new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession }));
    const ac = new AbortController();
    const p = warm.turn("conv-1", "/repo", "q", { ...TURN, signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toThrow(/cancelled/);
    expect(warm.stats().resident).toBe(0);
    warm.shutdown();
  });

  it("runs cold instead of exceeding the cap when every resident session is busy", async () => {
    const s = fakeSession();
    const warm = trackPool(
      new WarmSessions({ ...cfg, warmMax: 1 }, fullCaps, {
        spawnSession: s.spawnSession,
      }),
    );
    const first = warm.turn("a", "/repo", "q", TURN);
    await expect(warm.turn("b", "/repo", "q", TURN)).rejects.toThrow(WarmUnavailable);
    expect(warm.stats().resident).toBe(1);
    s.answer("ok");
    await first;
    warm.shutdown();
  });

  it("drops an idle session once its TTL expires", async () => {
    const s = fakeSession();
    const warm = trackPool(
      new WarmSessions({ ...cfg, warmIdleSec: 0.01 }, fullCaps, {
        spawnSession: s.spawnSession,
      }),
    );
    const p = warm.turn("conv-1", "/repo", "q", TURN);
    s.answer("ok");
    await p;
    await new Promise((r) => setTimeout(r, 30));
    expect(warm.stats().resident).toBe(0);
    expect(s.kills).toContain("SIGTERM");
    warm.shutdown();
  });
});

describe("ambiguous turn outcomes (COR-M8)", () => {
  it("reports uncertainty instead of a safe-to-retry failure once the turn was sent", async () => {
    // A dropped session used to reject with WarmUnavailable in both cases, and
    // the caller acts on that by re-sending the prompt. Re-sending a turn agy
    // may already have processed applies a write follow-up twice.
    const f = fakeSession();
    const pool = new WarmSessions(cfg, fullCaps, { spawnSession: f.spawnSession });
    const turn = pool.turn("conv-1", "/repo", "do the thing", TURN);
    await Promise.resolve();
    expect(f.written).toHaveLength(1);
    pool.shutdown();
    await expect(turn).rejects.toBeInstanceOf(WarmTurnUncertain);
    // Still exactly one send: nothing replayed it.
    expect(f.written).toHaveLength(1);
  });
});

describe("WarmSessions mismatch", () => {
  const confinement = {
    available: true,
    wrap: (file: string, args: string[]) => ({ file, args }),
  };

  it("drops an idle resident when a turn needs a different cwd or confinement", async () => {
    for (const next of [
      { cwd: "/elsewhere", confineTo: ["/repo"] },
      { cwd: "/repo", confineTo: undefined },
    ]) {
      const s = fakeSession();
      const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession, confinement });
      const first = warm.turn("conv-1", "/repo", "q", { ...TURN, confineTo: ["/repo"] });
      s.answer("ok");
      await first;
      await expect(
        warm.turn("conv-1", next.cwd, "q2", { ...TURN, confineTo: next.confineTo }),
      ).rejects.toThrow(WarmUnavailable);
      expect(warm.stats().resident).toBe(0);
      expect(s.kills.length).toBeGreaterThan(0);
      warm.shutdown();
    }
  });

  it("reuses a resident when the same roots arrive in another order or spelling", async () => {
    const s = fakeSession();
    const warm = new WarmSessions(cfg, fullCaps, { spawnSession: s.spawnSession, confinement });
    const first = warm.turn("conv-1", "/repo", "q", { ...TURN, confineTo: ["/repo", "/other"] });
    s.answer("ok");
    await first;
    const second = warm.turn("conv-1", "/repo/", "q2", {
      ...TURN,
      confineTo: ["/other/", "/repo"],
    });
    s.answer("ok2");
    await second;
    expect(s.spawned).toHaveLength(1);
    warm.shutdown();
  });
});
