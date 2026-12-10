// AG-26: logical-task idempotency with retry_failed attempt numbering, plus
// in-place queued prompt replacement (mode: "replace") and broadcast steer_run.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

interface ControlledChild {
  args: string[];
  emitStdout(line: string): void;
  finish(code?: number): void;
}

function controlledSpawn(): { spawn: SpawnAgy; nextChild: () => Promise<ControlledChild> } {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  const spawn: SpawnAgy = (_file, args) => {
    let stdout = "";
    const stderr = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((resolve) => {
      resolveWait = resolve;
    });
    const finish = (code: number | null) => {
      if (!done) {
        done = true;
        resolveWait({ code });
      }
    };
    const proc: AgyProcess = {
      pid: 5151,
      stdout: () => stdout,
      stderr: () => stderr,
      wait: () => waitPromise,
      kill: () => finish(1),
    };
    const ctrl: ControlledChild = {
      args,
      emitStdout(line: string) {
        stdout += line;
      },
      finish(code = 0) {
        finish(code);
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((resolve) => waiters.push(resolve)),
  };
}

function okEnvelope(response: string, conversationId = "sess-ag26"): string {
  return `${JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      conversation_id: conversationId,
      response,
      num_turns: 1,
      duration_seconds: 0.2,
      usage: {
        input_tokens: 10,
        output_tokens: 10,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 20,
      },
    },
  })}\n`;
}

describe("AG-26: idempotency retry_failed attempt numbering", () => {
  it("keeps default reuse of started failures, then advances attempts with retry_failed: true until completed", async () => {
    let calls = 0;
    const agy = fakeAgy(() => {
      calls++;
      if (calls === 1) {
        return {
          envelope: { status: "ERROR", error: "attempt 1 crashed", response: "partial 1" },
          exitCode: 1,
        };
      }
      if (calls === 2) {
        return {
          envelope: { status: "ERROR", error: "attempt 2 crashed", response: "partial 2" },
          exitCode: 1,
        };
      }
      return {
        envelope: { status: "SUCCESS", response: "attempt 3 succeeded", num_turns: 1 },
        exitCode: 0,
      };
    });

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    // Attempt 1 fails.
    const r1 = await delegate({
      prompt: "build feature",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-auth",
    });
    expect(asCall(r1).isError).toBe(true);
    expect(calls).toBe(1);
    const rec1 = store.list(5)[0]!;
    expect(rec1.attempt).toBe(1);

    // Default retry without retry_failed returns the deduplicated failed run and hints retry_failed.
    const dup = await delegate({
      prompt: "build feature",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-auth",
    });
    expect(calls).toBe(1);
    expect(textOf(dup)).toContain("deduplicated");
    expect(textOf(dup)).toContain("retry_failed: true");

    // Deliberate retry_failed: true starts attempt #2 linked to attempt #1.
    const r2 = await delegate({
      prompt: "build feature (fixed brief)",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-auth",
      retry_failed: true,
    });
    expect(asCall(r2).isError).toBe(true);
    expect(calls).toBe(2);
    const rec2 = store.list(5)[0]!;
    expect(rec2.attempt).toBe(2);
    expect(rec2.priorAttemptRunId).toBe(rec1.runId);

    // Attempt #3 succeeds and shows attempt metadata in its reply header.
    const r3 = await delegate({
      prompt: "build feature (fixed brief)",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-auth",
      retry_failed: true,
    });
    expect(asCall(r3).isError).toBeUndefined();
    expect(calls).toBe(3);
    expect(textOf(r3)).toContain(`attempt: #3 (retry of ${rec2.runId})`);
    expect(textOf(r3)).toContain("attempt 3 succeeded");

    // Once completed, even retry_failed: true reuses the completed run (never duplicates finished work).
    const r4 = await delegate({
      prompt: "build feature (fixed brief)",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-auth",
      retry_failed: true,
    });
    expect(calls).toBe(3);
    expect(textOf(r4)).toContain("deduplicated");
    expect(textOf(r4)).toContain("attempt 3 succeeded");
  });

  it("never spawns a second concurrent writer when an active run holds the idempotency_key", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const first = await delegate({
      prompt: "active task",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-active",
      background: true,
    });
    const runId1 = runIdOf(textOf(first))!;
    const child = await ctrl.nextChild();

    // Calling again with retry_failed: true attaches to the live run instead of spawning another.
    const second = await delegate({
      prompt: "active task",
      cwd: process.cwd(),
      write: true,
      idempotency_key: "lane-active",
      retry_failed: true,
      background: true,
    });
    expect(runIdOf(textOf(second))).toBe(runId1);
    expect(textOf(second)).toContain("deduplicated");

    child.emitStdout(okEnvelope("done"));
    child.finish(0);
  });

  it("rejects retry_failed without idempotency_key", async () => {
    const agy = fakeAgy({ envelope: { response: "unused" } });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const res = await delegate({
      prompt: "missing key",
      cwd: process.cwd(),
      retry_failed: true,
    });
    expect(asCall(res).isError).toBe(true);
    expect(textOf(res)).toContain("retry_failed requires idempotency_key");
  });
});

describe("AG-26: queued in-place prompt replacement and broadcast steer_run", () => {
  it("replaces a queued run's prompt in place with mode: replace, and refuses once turn 1 starts", async () => {
    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      cfg: { ...testConfig, maxConcurrency: 1 },
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // Run 1 occupies the single concurrency slot so run 2 waits in the queue.
    const d1 = await delegate({ prompt: "blocker", cwd: process.cwd(), background: true });
    const run1 = runIdOf(textOf(d1))!;
    const child1 = await ctrl.nextChild();

    const d2 = await delegate({
      prompt: "ORIGINAL_BRIEF_NEVER_SENT",
      cwd: process.cwd(),
      brief_precedence: true,
      background: true,
    });
    const run2 = runIdOf(textOf(d2))!;

    // Trying to replace running run 1 is refused.
    const badReplace = await steer({
      run_id: run1,
      mode: "replace",
      message: "too late",
    });
    expect(asCall(badReplace).isError).toBe(true);
    expect(textOf(badReplace)).toContain("turn 1 has already started");

    // Append an earlier steer, then replace the entire queued prompt, then append a trailing rule.
    await steer({ run_id: run2, message: "OLD_APPEND_SUPERSEDED" });
    const replaced = await steer({
      run_id: run2,
      mode: "replace",
      message: "NEW_REPLACEMENT_BRIEF",
    });
    expect(asCall(replaced).isError).toBeUndefined();
    expect(textOf(replaced)).toContain("queued prompt replaced in place");
    await steer({ run_id: run2, message: "TRAILING_RULE" });

    // Release run 1 so run 2 starts with the replaced prompt + trailing steer + brief precedence.
    child1.emitStdout(okEnvelope("blocker done", "sess-1"));
    child1.finish(0);

    const child2 = await ctrl.nextChild();
    const sentPrompt = child2.args[child2.args.length - 1] ?? "";
    expect(sentPrompt).toContain("NEW_REPLACEMENT_BRIEF");
    expect(sentPrompt).toContain("TRAILING_RULE");
    expect(sentPrompt).toContain("AUTHORITATIVE TASK BRIEF");
    expect(sentPrompt).not.toContain("ORIGINAL_BRIEF_NEVER_SENT");
    expect(sentPrompt).not.toContain("OLD_APPEND_SUPERSEDED");

    child2.emitStdout(okEnvelope("replaced done", "sess-2"));
    child2.finish(0);

    const r2 = await getRun({ run_id: run2, wait_sec: 5 });
    expect(textOf(r2)).toContain("state: completed");
    const rec2 = store.get(run2)!;
    expect(rec2.steering?.find((s) => s.text.includes("OLD_APPEND_SUPERSEDED"))?.status).toBe(
      "dropped",
    );
    expect(rec2.steering?.find((s) => s.mode === "replace")?.status).toBe("delivered");
  });

  it("broadcasts steers to explicit run_ids and all_active with per-run receipts", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxConcurrency: 1 },
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);

    // Empty all_active returns clean 0-count summary (not an error).
    const empty = asCall(await steer({ all_active: true, message: "hello everyone" }));
    expect(empty.isError).toBeUndefined();
    expect(textOf(empty)).toContain("0 of 0 accepted");

    const d1 = await delegate({ prompt: "run A", cwd: process.cwd(), background: true });
    const run1 = runIdOf(textOf(d1))!;
    const child1 = await ctrl.nextChild();

    const d2 = await delegate({ prompt: "run B", cwd: process.cwd(), background: true });
    const run2 = runIdOf(textOf(d2))!;

    // Broadcast to explicit run_ids including an unknown id: valid ones accept, unknown rejects.
    const explicit = asCall(
      await steer({
        run_ids: [run1, run2, "run_missing_9999"],
        message: "shared rule: no mock shortcuts",
      }),
    );
    expect(explicit.isError).toBeUndefined();
    expect(textOf(explicit)).toContain("2 of 3 accepted");
    const sc = explicit.structuredContent as {
      total: number;
      accepted: number;
      rejected: number;
      results: Array<{ run_id: string; accepted: boolean; reason?: string }>;
    };
    expect(sc.total).toBe(3);
    expect(sc.accepted).toBe(2);
    expect(sc.rejected).toBe(1);
    expect(sc.results.find((r) => r.run_id === "run_missing_9999")?.accepted).toBe(false);

    // Broadcast mode: "replace" to all_active: queued run2 accepts, running run1 rejects.
    const replaceAll = asCall(
      await steer({
        all_active: true,
        mode: "replace",
        message: "replaced queued brief via broadcast",
      }),
    );
    expect(replaceAll.isError).toBeUndefined();
    const sc2 = replaceAll.structuredContent as {
      total: number;
      accepted: number;
      rejected: number;
      results: Array<{ run_id: string; accepted: boolean }>;
    };
    expect(sc2.total).toBe(2);
    expect(sc2.accepted).toBe(1);
    expect(sc2.rejected).toBe(1);
    expect(sc2.results.find((r) => r.run_id === run2)?.accepted).toBe(true);
    expect(sc2.results.find((r) => r.run_id === run1)?.accepted).toBe(false);

    // Clean up children.
    child1.emitStdout(okEnvelope("done 1", "sess-b1"));
    child1.finish(0);
    // Run 1 had an appended steer, so steer turn spawns next, then run 2.
    const steerTurn1 = await ctrl.nextChild();
    steerTurn1.emitStdout(okEnvelope("steered 1", "sess-b1"));
    steerTurn1.finish(0);
    const child2 = await ctrl.nextChild();
    expect(child2.args[child2.args.length - 1]).toContain("replaced queued brief via broadcast");
    child2.emitStdout(okEnvelope("done 2", "sess-b2"));
    child2.finish(0);
  });
});
