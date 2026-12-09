import { afterEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCooldownStore } from "../src/cooldown-store.js";
import { sharedHoldUntil, UpstreamBreaker } from "../src/upstream-breaker.js";
import { AgyFailure } from "../src/failure.js";
import { MemoryCooldownStore, QuotaError } from "../src/quota.js";
import { runAgy, type AgyProcess, type SpawnAgy } from "../src/runner.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { renderStatus } from "../src/render.js";
import type { Delegator } from "../src/delegation.js";
import {
  FAST_TIMING,
  fakeAgy,
  fullCaps,
  LOG_429,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

// Open Code Review findings on the upstream breaker (#108), one block per finding.

const network = () =>
  new AgyFailure("network", "There was a network issue connecting to the server");
const auth = () => new AgyFailure("unauthenticated", "authentication failed or timed out");
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const PENDING = Symbol("still-pending");
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, pause(ms).then(() => PENDING)]);
const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});
const asCall = (r: ToolResponse) => r as CallToolResult;
const statusText = (delegator: Delegator, upstream: ReturnType<Delegator["status"]>["upstream"]) =>
  renderStatus({ ...delegator.status(), upstream }, null, "n", "v", "p");

describe("C1: the status line matches what admit does after one sign-in failure", () => {
  it("says the rest wait, not that they fail at once", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), { maxWaitMs: 5_000, baseHoldMs: 0 });
    b.recordOutcome(auth());
    const probe = await b.admit();
    const ac = new AbortController();
    const waiter = b.admit(ac.signal).catch((e: unknown) => e);
    expect(await within(waiter, 150)).toBe(PENDING);
    ac.abort();
    await waiter;
    probe.release();
    const { delegator } = makeDelegator();
    live.push(delegator);
    const one = statusText(delegator, b.state());
    expect(one).not.toMatch(/fail at once/);
    expect(one).toMatch(/the rest wait for it/);
    const two = statusText(delegator, { kind: "unauthenticated", failures: 2, holdSec: 0 });
    expect(two).toMatch(/the rest fail at once/);
  });
});

describe("C2: a hold set by another bridge is reported as theirs", () => {
  it("marks the state shared and says another bridge saw the failures", () => {
    const store = new MemoryCooldownStore();
    new UpstreamBreaker(store, { maxWaitMs: 5_000, baseHoldMs: 1_500 }).recordOutcome(network());
    const other = new UpstreamBreaker(store, { maxWaitMs: 5_000, baseHoldMs: 1_500 });
    expect(other.state()).toMatchObject({ kind: "network", failures: 0, shared: true });
    const { delegator } = makeDelegator();
    live.push(delegator);
    expect(statusText(delegator, other.state())).toMatch(/another bridge on this machine/);
    expect(statusText(delegator, other.state())).not.toMatch(/0 failure/);
  });

  it("counts a sign-in failure during the outage in the outage's failures, worded as such", () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 5_000,
      baseHoldMs: 1_500,
    });
    b.recordOutcome(network());
    b.recordOutcome(auth());
    expect(b.state()).toMatchObject({ kind: "network", failures: 2 });
    const { delegator } = makeDelegator();
    live.push(delegator);
    expect(statusText(delegator, b.state())).toMatch(/2 failure\(s\) in a row while unreachable/);
  });
});

describe("C7: a wait that ends behind a sign-in probe says sign-in, not network", () => {
  it("fails the waiter as unauthenticated with the sign-in advice", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), { maxWaitMs: 100, baseHoldMs: 0 });
    b.recordOutcome(auth());
    const probe = await b.admit();
    const err = (await b.admit().catch((e: unknown) => e)) as AgyFailure;
    expect(err.kind).toBe("unauthenticated");
    expect(err.finishedReason).toBe("not_started");
    expect(err.message).toMatch(/sign in/);
    expect(err.message).not.toMatch(/network/);
    probe.release();
  });
});

describe("C11: an injected clock that never moves does not hang admission", () => {
  it("fails a held run at its wait limit", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 100,
      baseHoldMs: 1_000,
      now: () => 1_000_000,
    });
    b.recordOutcome(network());
    const err = await within(
      b.admit().catch((e: unknown) => e),
      1_500,
    );
    expect(err).toBeInstanceOf(AgyFailure);
    expect((err as AgyFailure).finishedReason).toBe("not_started");
  });

  it("settles a delegator run whose retry waits on the breaker", async () => {
    const agy = fakeAgy({
      envelope: { status: "ERROR", error: "There was a network issue connecting to the server" },
      exitCode: 1,
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      now: () => 1_000_000,
      timing: { upstreamHoldMs: 1_000 },
      cfg: { upstreamWaitSec: 0.1 },
    });
    live.push(delegator);
    const run = delegator
      .run({ tool: toolNamed("web_lookup"), args: { query: "d" }, cwd: "/repo", timeoutSec: 30 })
      .catch((e: unknown) => e);
    expect(await within(run, 2_000)).toBeInstanceOf(Error);
  });
});

describe("C13: a recovery lifts the shared hold and wakes sleeping runs", () => {
  it("lets this bridge and others start at once after a healthy run", async () => {
    const store = new MemoryCooldownStore();
    const b = new UpstreamBreaker(store, { maxWaitMs: 5_000, baseHoldMs: 1_500 });
    b.recordOutcome(network());
    b.recordHealthy();
    expect(b.state()).toBeUndefined();
    expect(sharedHoldUntil(store.load())).toBe(0);
    const other = new UpstreamBreaker(store, { maxWaitMs: 5_000, baseHoldMs: 1_500 });
    const t0 = Date.now();
    await b.admit();
    await other.admit();
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("wakes a run sleeping out the hold as soon as another run recovers", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), {
      maxWaitMs: 5_000,
      baseHoldMs: 2_000,
    });
    b.recordOutcome(network());
    const t0 = Date.now();
    const sleeper = b.admit();
    await pause(50);
    b.recordHealthy();
    expect(await within(sleeper, 500)).toMatchObject({ probe: false });
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("keeps a hold written after the recovery", () => {
    const store = new MemoryCooldownStore();
    const a = new UpstreamBreaker(store, { maxWaitMs: 5_000, baseHoldMs: 1_500 });
    let t = 1_000;
    const later = new UpstreamBreaker(store, {
      maxWaitMs: 5_000,
      baseHoldMs: 1_500,
      now: () => t,
    });
    const healthyAt = new UpstreamBreaker(store, { maxWaitMs: 5_000, now: () => 500 });
    a.recordOutcome(network());
    healthyAt.recordHealthy();
    later.recordOutcome(network());
    t = 1_001;
    expect(sharedHoldUntil(store.load())).toBeGreaterThan(t);
  });
});

describe("C18: sign-in failures after an outage's hold become a sign-out", () => {
  it("reaches unauthenticated after two sign-in failures past the hold", async () => {
    const b = new UpstreamBreaker(new MemoryCooldownStore(), { maxWaitMs: 2_000, baseHoldMs: 10 });
    b.recordOutcome(network());
    await pause(30);
    for (let i = 0; i < 3; i++) {
      const lease = await b.admit();
      b.recordOutcome(auth());
      lease.release();
    }
    expect(b.state()).toMatchObject({ kind: "unauthenticated", failures: 2 });
    const probe = await b.admit();
    const err = (await b.admit().catch((e: unknown) => e)) as AgyFailure;
    expect(err.kind).toBe("unauthenticated");
    probe.release();
  });
});

describe("C9/C15: warm runs pass through the breaker", () => {
  const resultLine = (r: Record<string, unknown>) =>
    `${JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv-1",
        num_turns: 1,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: 2,
        },
        ...r,
      },
    })}\n`;
  const resident = (r: Record<string, unknown>) => {
    let emit: (c: string) => void = () => {};
    return () => ({
      write: () => queueMicrotask(() => emit(resultLine(r))),
      onData: (cb: (c: string) => void) => (emit = cb),
      onExit: () => {},
      kill: () => {},
    });
  };
  const followUp = () => ({
    tool: toolNamed("follow_up"),
    args: { session_id: "conv-1", question: "more?" },
    cwd: "/repo",
    timeoutSec: 30,
    conversationId: "conv-1",
  });

  it("a warm network failure trips the breaker", async () => {
    const { delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "cold" }).spawn,
      cfg: { warmSessions: true },
      spawnSession: resident({
        status: "ERROR",
        response: "",
        error: "There was a network issue connecting to the server, please try again.",
        finished_reason: "error",
      }),
    });
    live.push(delegator);
    await delegator.run(followUp()).catch(() => {});
    expect(delegator.status().upstream).toMatchObject({ kind: "network", failures: 1 });
  });

  it("a warm follow-up waits out the hold, and its success clears the breaker", async () => {
    const { delegator } = makeDelegator({
      spawn: fakeAgy({
        envelope: { status: "ERROR", error: "There was a network issue connecting to the server" },
        exitCode: 1,
      }).spawn,
      cfg: { warmSessions: true },
      timing: { upstreamHoldMs: 300 },
      spawnSession: resident({ status: "SUCCESS", response: "warm answer" }),
    });
    live.push(delegator);
    await delegator
      .run({ tool: toolNamed("web_lookup"), args: { query: "d" }, cwd: "/repo", timeoutSec: 30 })
      .catch(() => {});
    expect(delegator.status().upstream).toMatchObject({ kind: "network" });
    const t0 = Date.now();
    const d = await delegator.run(followUp());
    expect(d.warm).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(200);
    expect(delegator.status().upstream).toBeUndefined();
  });
});

describe("C10/C14: a run refused before agy started says nothing ran", () => {
  it("reports a missing agy as not started and not retryable", async () => {
    const { cfg, delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "x" }).spawn,
      caps: { ...fullCaps, notInstalled: true },
    });
    live.push(delegator);
    const r = asCall(
      await createToolHandler(toolNamed("delegate"), cfg, delegator)({ prompt: "x" }),
    );
    expect(r.structuredContent).toMatchObject({
      reason: "not_installed",
      started: false,
      retryable: false,
    });
  });

  it("reports a read-only enforcement refusal as not started, with no tree advice", async () => {
    const { cfg, delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "x" }).spawn,
      cfg: { readOnlyEnforcement: "require" },
    });
    live.push(delegator);
    const r = asCall(
      await createToolHandler(toolNamed("delegate"), cfg, delegator)({ prompt: "x" }),
    );
    expect(r.structuredContent).toMatchObject({ started: false, retryable: false });
    expect(r.structuredContent).toMatchObject({
      next_action: expect.stringMatching(/^Nothing ran/),
    });
  });
});

describe("C10/C14: every refusal before spawn is marked not started", () => {
  const unavailable = {
    available: false,
    reason: "no sandbox here",
    wrap: () => {
      throw new Error("unreachable");
    },
  };

  it("marks a confined run the machine cannot confine", async () => {
    const agy = fakeAgy({ answer: "x" });
    const err = (await runAgy(
      { prompt: "q", cwd: "/repo", confineTo: ["/repo"], timeoutSec: 30 },
      testConfig,
      fullCaps,
      { spawn: agy.spawn, confinement: unavailable },
    ).catch((e: unknown) => e)) as AgyFailure;
    expect(err).toBeInstanceOf(AgyFailure);
    expect(err.finishedReason).toBe("not_started");
    expect(agy.runs.length).toBe(0);
  });

  it("marks a write run refused under AGY_WRITE_CONFINEMENT=require", async () => {
    const agy = fakeAgy({ answer: "x" });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      confinement: unavailable,
      cfg: { writeConfinement: "require" },
    });
    live.push(delegator);
    const err = (await delegator
      .run({
        tool: toolNamed("delegate"),
        args: { prompt: "edit" },
        write: true,
        cwd: "/repo",
        timeoutSec: 30,
      })
      .catch((e: unknown) => e)) as AgyFailure;
    expect(err.message).toMatch(/AGY_WRITE_CONFINEMENT=require/);
    expect(err.finishedReason).toBe("not_started");
    expect(agy.runs.length).toBe(0);
  });
});

describe("C12: a plan run the breaker refused carries no tree warning", () => {
  it("does not blame the refused run for edits made while it waited", async () => {
    let digest = 0;
    const agy = fakeAgy({
      envelope: { status: "ERROR", error: "There was a network issue connecting to the server" },
      exitCode: 1,
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      timing: { upstreamHoldMs: 10_000 },
      cfg: { upstreamWaitSec: 0.1 },
      snapshot: async () => ({ method: "scan" as const, digest: String(digest++) }),
    });
    live.push(delegator);
    const req = {
      tool: toolNamed("delegate"),
      args: { prompt: "Inspect" },
      cwd: "/repo",
      timeoutSec: 30,
    };
    await delegator.run(req).catch(() => {});
    const runsBefore = agy.runs.length;
    const err = (await delegator.run(req).catch((e: unknown) => e)) as AgyFailure;
    expect(agy.runs.length).toBe(runsBefore);
    expect(err.finishedReason).toBe("not_started");
    expect(err.message).not.toMatch(/READ-ONLY VIOLATION|WORKING TREE CHANGED/);
    expect((err as { writeSummary?: unknown }).writeSummary).toBeUndefined();
  });
});

/** A process whose stdout grows on a schedule; never exits until killed. */
function scriptedAgy(log: string, schedule: { at: number; line: string }[]): SpawnAgy {
  return (_file, args) => {
    const logPath = valueOf(args, "--log-file");
    if (logPath) writeFileSync(logPath, log);
    const t0 = Date.now();
    let killed: (() => void) | undefined;
    const proc: AgyProcess = {
      stdout: () =>
        schedule
          .filter((s) => Date.now() - t0 >= s.at)
          .map((s) => s.line)
          .join(""),
      stderr: () => "",
      wait: () => new Promise((r) => (killed = () => r({ code: null }))),
      kill: () => killed?.(),
    };
    return proc;
  };
}

describe("C16: only a model step ends the quota watch", () => {
  const run = (schedule: { at: number; line: string }[], signal?: AbortSignal) =>
    runAgy(
      // A deadline past the logged reset, so only the stall can stop it.
      {
        prompt: "q",
        cwd: "/repo",
        model: "M",
        timeoutSec: 86_400,
        onSessionId: () => {},
        ...(signal ? { signal } : {}),
      },
      testConfig,
      fullCaps,
      {
        spawn: scriptedAgy(`${LOG_429}\n`, schedule),
        timing: { ...FAST_TIMING, quotaStallMs: 200 },
      },
    ).catch((e: unknown) => e);
  const stalled = (r: unknown) => r instanceof QuotaError && r.finishedReason === "quota_stall";

  it("still fails as quota after agy's init event", async () => {
    const r = await run([
      { at: 60, line: `${JSON.stringify({ event: "init", conversation_id: "c1" })}\n` },
    ]);
    expect(stalled(r)).toBe(true);
  });

  it("still fails as quota after agy echoes the prompt", async () => {
    const echo = {
      event: "step_update",
      step_update: { step_index: 0, state: "done", step_type: "user_input", text_delta: "q" },
    };
    const r = await run([{ at: 60, line: `${JSON.stringify(echo)}\n` }]);
    expect(stalled(r)).toBe(true);
  });

  it("stops watching once the model answers", async () => {
    const step = {
      event: "step_update",
      step_update: { step_index: 1, state: "done", step_type: "planner", text_delta: "hi" },
    };
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 600);
    const r = await run([{ at: 60, line: `${JSON.stringify(step)}\n` }], ac.signal);
    expect(r).not.toBeInstanceOf(QuotaError);
  });
});

describe("C17: a quota reset past the run's deadline fails the run at once", () => {
  it("fails as quota without waiting out the stall", async () => {
    const t0 = Date.now();
    const r = await runAgy(
      { prompt: "q", cwd: "/repo", model: "M", timeoutSec: 60, onSessionId: () => {} },
      testConfig,
      fullCaps,
      { spawn: scriptedAgy(`${LOG_429}\n`, []), timing: { ...FAST_TIMING } },
    ).catch((e: unknown) => e);
    expect(r).toBeInstanceOf(QuotaError);
    expect((r as QuotaError).finishedReason).toBe("quota_reset_after_deadline");
    expect((r as QuotaError).resetSeconds).toBe(4 * 3600 + 24 * 60);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe("C13 across processes: bridges sharing the file store", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const shared = () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-upstream-"));
    dirs.push(dir);
    return dir;
  };

  it("one bridge's hold blocks another, and its recovery lifts it", () => {
    const dir = shared();
    let t = 10_000;
    const opts = { maxWaitMs: 5_000, baseHoldMs: 1_500, now: () => t };
    const a = new UpstreamBreaker(new FileCooldownStore(dir), opts);
    const b = new UpstreamBreaker(new FileCooldownStore(dir), opts);
    a.recordOutcome(network());
    expect(b.holdUntil()).toBe(11_500);
    t = 10_100;
    a.recordHealthy();
    expect(b.holdUntil()).toBe(0);
    t = 10_200;
    b.recordOutcome(network());
    expect(a.holdUntil()).toBe(11_700);
  });

  it("gives a hold and a recovery in the same millisecond to the hold", () => {
    const dir = shared();
    let t = 9_000;
    const opts = { maxWaitMs: 5_000, baseHoldMs: 1_500, now: () => t };
    const a = new UpstreamBreaker(new FileCooldownStore(dir), opts);
    const b = new UpstreamBreaker(new FileCooldownStore(dir), opts);
    a.recordOutcome(network());
    t = 10_000;
    b.recordOutcome(network());
    a.recordHealthy();
    expect(sharedHoldUntil(new FileCooldownStore(dir).load())).toBe(11_500);
  });

  it("removes expired records on the next write", () => {
    const dir = shared();
    let t = 10_000;
    const a = new UpstreamBreaker(new FileCooldownStore(dir), {
      maxWaitMs: 5_000,
      baseHoldMs: 1_000,
      maxHoldMs: 1_000,
      now: () => t,
    });
    for (let i = 0; i < 5; i++) {
      a.recordOutcome(network());
      t += 10;
      a.recordHealthy();
      t += 10;
    }
    const files = () => readdirSync(join(dir, "cooldowns.d")).length;
    expect(files()).toBeGreaterThan(1);
    t += 5_000;
    a.recordOutcome(network());
    expect(files()).toBe(1);
  });
});

describe("C10/C14: only a failed spawn is marked not started", () => {
  const failing = (syscall: string) => {
    const e = new Error(`${syscall} EPERM`) as NodeJS.ErrnoException;
    e.code = "EPERM";
    e.syscall = syscall;
    return fakeAgy({ spawnError: e, exitCode: null });
  };
  const run = (agy: ReturnType<typeof fakeAgy>) =>
    runAgy({ prompt: "q", cwd: "/repo", timeoutSec: 30 }, testConfig, fullCaps, {
      spawn: agy.spawn,
    }).catch((e: unknown) => e) as Promise<AgyFailure>;

  it("marks a spawn error", async () => {
    expect((await run(failing("spawn agy"))).finishedReason).toBe("not_started");
  });

  it("does not mark an error from a process that started", async () => {
    expect((await run(failing("kill"))).finishedReason).not.toBe("not_started");
  });
});
