// A finished write must not run again through its idempotency_key, and an
// interrupt must not end a run that has no session to continue yet.
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

const textOf = (r: ToolResponse) =>
  ((r as CallToolResult).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");

describe("retry_failed on a key whose run was resumed", () => {
  const record = (runId: string, over: Partial<RunRecord>): RunRecord => ({
    runId,
    pid: process.pid,
    state: "interrupted",
    tool: "delegate",
    lane: "write",
    priority: "normal",
    cwd: process.cwd(),
    timeoutSec: 60,
    enqueuedAt: Date.now() - 60_000,
    startedAt: Date.now() - 59_000,
    finishedAt: Date.now() - 30_000,
    ...over,
  });

  /** Sends the key again with retry_failed after `resumes` followed the interrupted run. */
  const retryAfter = async (resumes: RunRecord[]) => {
    const store = new MemoryRunStore();
    store.save(
      record("run_keyed_first", {
        idempotencyKey: "K1",
        ...(resumes[0] ? { resumedByRunId: resumes[0].runId } : {}),
      }),
    );
    for (const r of resumes) store.save(r);
    const agy = fakeAgy({ answer: "written again" });
    const { cfg, delegator } = makeDelegator({
      cfg: { ...testConfig, askModel: false },
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const res = await createToolHandler(
      toolNamed("delegate"),
      cfg,
      delegator,
    )({ prompt: "write it", write: true, idempotency_key: "K1", retry_failed: true });
    return { text: textOf(res), launches: agy.runs.length };
  };

  it("answers with the resumed run when that run finished the work", async () => {
    const { text, launches } = await retryAfter([
      record("run_resume_done", { state: "completed", output: "finished by the resume" }),
    ]);
    expect(launches).toBe(0);
    expect(text).toContain("run_resume_done");
    expect(text).toContain("finished by the resume");
  });

  it("follows a chain of resumes to the last one", async () => {
    const { text, launches } = await retryAfter([
      record("run_resume_one", { resumedByRunId: "run_resume_two" }),
      record("run_resume_two", { state: "completed", output: "finished by the second" }),
    ]);
    expect(launches).toBe(0);
    expect(text).toContain("finished by the second");
  });

  it("starts the next attempt when the resume failed too, and names that run", async () => {
    const { text, launches } = await retryAfter([record("run_resume_bad", { state: "failed" })]);
    expect(launches).toBe(1);
    expect(text).toContain("attempt: #2 (retry of run_resume_bad)");
  });

  it.each([
    ["was read-only", { state: "completed", lane: "read", output: "only looked" }],
    ["was cancelled before it started", { state: "cancelled", startedAt: undefined }],
  ] as [string, Partial<RunRecord>][])(
    "still retries the write when its resume %s",
    async (_name, over) => {
      const { text, launches } = await retryAfter([record("run_resume_noop", over)]);
      expect(launches).toBe(1);
      expect(text).toContain("attempt: #2 (retry of run_keyed_first)");
    },
  );

  it("attaches to the resume while it is still running", async () => {
    const store = new MemoryRunStore();
    store.save(
      record("run_keyed_first", {
        idempotencyKey: "K1",
        sessionId: "sess-keyed",
        partialOutput: "half of the work",
      }),
    );
    const agy = fakeAgy({ neverExit: true });
    const { cfg, delegator } = makeDelegator({
      cfg: { ...testConfig, askModel: false },
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const call = async (tool: string, input: Record<string, unknown>) =>
      textOf(await createToolHandler(toolNamed(tool), cfg, delegator)(input));
    const resumed = await call("follow_up", {
      resume_run_id: "run_keyed_first",
      question: "finish it",
      write: true,
      write_scope: "unrestricted",
      background: true,
    });
    const resumeId = /run:\s*(run_\S+)/.exec(resumed)![1]!;
    await expect.poll(() => agy.runs.length).toBe(1);

    const again = await call("delegate", {
      prompt: "write it",
      write: true,
      idempotency_key: "K1",
      retry_failed: true,
      background: true,
    });
    expect(again).toContain(resumeId);
    expect(agy.runs.length).toBe(1);
  });

  it("does not loop on records that name each other", async () => {
    const { launches } = await retryAfter([
      record("run_resume_loop", { resumedByRunId: "run_keyed_first" }),
    ]);
    expect(launches).toBe(1);
  });
});

describe("steer_run interrupt before agy reports its session id", () => {
  const init = `${JSON.stringify({ event: "init", init: { conversation_id: "sess-early" } })}\n`;
  const step = (text: string) =>
    `${JSON.stringify({ event: "step_update", step_update: { step_index: 1, step_type: "PLANNER_RESPONSE", state: "ACTIVE", text_delta: text } })}\n`;
  const answer = (response: string) =>
    `${JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        conversation_id: "sess-early",
        response,
        num_turns: 1,
        duration_seconds: 0.1,
      },
    })}\n`;

  const start = async (args: Record<string, unknown> = {}) => {
    interface Child {
      args: string[];
      kills: number;
      emit(s: string): void;
      exit(): void;
      fail(stderr: string): void;
    }
    const children: Child[] = [];
    const spawn: SpawnAgy = (_file, argv) => {
      let out = "";
      let err = "";
      let exit!: (r: { code: number | null }) => void;
      const done = new Promise<{ code: number | null }>((r) => (exit = r));
      const child = {
        args: argv,
        kills: 0,
        emit: (s: string) => void (out += s),
        exit: () => exit({ code: 0 }),
        fail: (stderr: string) => {
          err = stderr;
          exit({ code: 1 });
        },
      };
      children.push(child);
      const proc: AgyProcess = {
        pid: 6161,
        stdout: () => out,
        stderr: () => err,
        wait: () => done,
        kill: () => {
          child.kills++;
          exit({ code: null });
        },
      };
      return proc;
    };
    const { cfg, delegator } = makeDelegator({
      cfg: { ...testConfig, askModel: false },
      spawn,
      timing: { ...FAST_TIMING, pollMs: 5 },
    });
    live.push(delegator);
    const call = (tool: string, input: Record<string, unknown>) =>
      createToolHandler(toolNamed(tool), cfg, delegator)(input);
    const tool = args.session_id ? "follow_up" : "delegate";
    const question = args.session_id ? { question: "go on" } : { prompt: "work" };
    const started = textOf(await call(tool, { ...question, ...args, background: true }));
    const runId = /run:\s*(run_\S+)/.exec(started)![1]!;
    await expect.poll(() => children.length).toBe(1);
    return { children, call, runId };
  };

  it("keeps the turn alive and delivers the message when the turn ends", async () => {
    const { children, call, runId } = await start();
    const reply = textOf(
      await call("steer_run", { run_id: runId, message: "also add tests", mode: "interrupt" }),
    );
    expect(reply).toContain("the active turn was not interrupted");
    expect(reply).toContain("queued as steer #1");
    expect(children[0]!.kills).toBe(0);

    children[0]!.emit(init + answer("first answer"));
    children[0]!.exit();
    await expect.poll(() => children.length).toBe(2);
    expect(children[1]!.args).toContain("sess-early");
    children[1]!.emit(init + answer("with tests"));
    children[1]!.exit();

    const done = await call("get_run", { run_id: runId, wait_sec: 10 });
    expect(textOf(done)).toContain("state: completed");
    expect(textOf(done)).toContain("with tests");
    expect(textOf(done)).toContain("1 delivered");
  });

  it("interrupts again while the turn with the first message starts", async () => {
    const { children, call, runId } = await start({ session_id: "sess-early" });
    const interrupt = async (message: string) =>
      textOf(await call("steer_run", { run_id: runId, message, mode: "interrupt" }));
    expect(await interrupt("change course")).toContain("interrupting active turn");
    await expect.poll(() => children.length).toBe(2);
    expect(await interrupt("stop that too")).toContain("interrupting active turn");
    expect(children[1]!.kills).toBeGreaterThan(0);
    // Nothing shows that agy had the first message when it was stopped.
    await expect.poll(() => children.length).toBe(3);
    children[2]!.emit(init + answer("stopped"));
    children[2]!.exit();
    const done = textOf(await call("get_run", { run_id: runId, wait_sec: 10 }));
    expect(done).toContain("state: completed");
    expect(done).toContain("1 delivered");
    expect(done).toContain("interrupted before agy confirmed the message");
  });

  it("keeps a rejected answer out of the output file", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-rejected-")));
    try {
      const run = { session_id: "sess-early", cwd: dir, output_path: "out.md", write: true };
      const { children, call, runId } = await start(run);
      children[0]!.emit(init + step("half of the answer"));
      await expect
        .poll(async () => textOf(await call("get_run", { run_id: runId })))
        .toContain("half of the answer");
      await call("steer_run", { run_id: runId, message: "change course", mode: "interrupt" });
      await expect.poll(() => children.length).toBe(2);
      children[1]!.emit((init + answer("from elsewhere")).replaceAll("sess-early", "sess-other"));
      children[1]!.exit();
      const done = await call("get_run", { run_id: runId, wait_sec: 10 });
      expect((done as CallToolResult).isError).toBe(true);
      const saved = readFileSync(path.join(dir, "out.md"), "utf8");
      expect(saved).toContain("half of the answer");
      expect(saved).not.toContain("from elsewhere");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not call a run complete when the turn with the message fails", async () => {
    const { children, call, runId } = await start({ session_id: "sess-early" });
    await call("steer_run", { run_id: runId, message: "change course", mode: "interrupt" });
    await expect.poll(() => children.length).toBe(2);
    children[1]!.fail("dial tcp 192.0.2.1:443: connection refused\n");
    // The one retry of a network error.
    await expect.poll(() => children.length).toBe(3);
    children[2]!.emit(init.replace("sess-early", "sess-other"));
    children[2]!.fail("dial tcp 192.0.2.1:443: connection refused\n");
    const done = await call("get_run", { run_id: runId, wait_sec: 10 });
    expect(textOf(done)).not.toContain("state: completed");
    expect(textOf(done)).toContain("connection refused");
    expect(textOf(done)).toContain("sess-early");
    expect(textOf(done)).not.toContain("sess-other");
    expect((done as CallToolResult).isError).toBe(true);
  });

  it("fails a call that waits, too, when the message cannot be sent", async () => {
    const { children, call } = await start({ session_id: "sess-other" });
    // The interrupted turn reports no usage, so the token budget cannot be shared.
    const waiting = call("follow_up", {
      question: "go on",
      session_id: "sess-early",
      max_tokens: 1_000,
    });
    await expect.poll(() => children.length).toBe(2);
    const listed = textOf(await call("list_runs", {}));
    const ids = [...new Set(listed.match(/run_[\w-]+/g))];
    for (const run_id of ids) {
      await call("steer_run", { run_id, message: "change course", mode: "interrupt" });
    }
    const done = await waiting;
    expect((done as CallToolResult).isError).toBe(true);
    expect(textOf(done)).toContain("no turn continued it");
    expect(textOf(done)).toContain("token use is unknown");
    expect(textOf(done)).toContain("untrusted partial output begins");
    expect((done as CallToolResult).structuredContent).toMatchObject({
      complete: false,
      session_id: "sess-early",
      finished_reason: "steered_interrupt",
    });
  });

  it("does not take the session of a failed attempt for that of its retry", async () => {
    const { children, call, runId } = await start({ write: false });
    children[0]!.emit(init.replace("sess-early", "sess-dead"));
    await expect
      .poll(async () => textOf(await call("get_run", { run_id: runId })))
      .toContain("sess-dead");
    children[0]!.fail("dial tcp 192.0.2.1:443: connection refused\n");
    await expect.poll(() => children.length).toBe(2);

    const reply = textOf(
      await call("steer_run", { run_id: runId, message: "also add tests", mode: "interrupt" }),
    );
    expect(reply).toContain("the active turn was not interrupted");
    expect(children[1]!.kills).toBe(0);
    children[1]!.emit(init + answer("first answer"));
    children[1]!.exit();
    await expect.poll(() => children.length).toBe(3);
    expect(children[2]!.args).toContain("sess-early");
    children[2]!.emit(init + answer("with tests"));
    children[2]!.exit();
    const done = textOf(await call("get_run", { run_id: runId, wait_sec: 10 }));
    expect(done).toContain("with tests");
  });

  it("says the same in a broadcast", async () => {
    const { children, call, runId } = await start();
    const reply = textOf(
      await call("steer_run", { run_ids: [runId], message: "also add tests", mode: "interrupt" }),
    );
    expect(reply).toContain("not interrupted yet, queued as steer #1");
    expect(children[0]!.kills).toBe(0);
  });

  it("still interrupts at once when the session is known", async () => {
    const { children, call, runId } = await start({ session_id: "sess-early" });
    const reply = textOf(
      await call("steer_run", { run_id: runId, message: "change course", mode: "interrupt" }),
    );
    expect(reply).toContain("interrupting active turn");
    expect(children[0]!.kills).toBeGreaterThan(0);
  });
});
