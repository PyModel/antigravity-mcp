// Regression tests for Batch B-ledger-branch-1 findings S1-S11.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bridgeSpend, computeBurnRate } from "../src/bridge-spend.js";
import { Admission, QueueWaitTimeoutError } from "../src/concurrency.js";
import { SANDBOX_EXEC, sandboxConfinement } from "../src/confine.js";
import type { Delegator } from "../src/delegation.js";
import { writeConfinementPlanFor } from "../src/delegation-policy.js";
import { captureGitAfter, captureGitBefore } from "../src/git-truth.js";
import { QuotaError } from "../src/quota.js";
import { runAgy, type AgyProcess, type SpawnAgy } from "../src/runner.js";
import { MAX_PROMPT_BYTES } from "../src/runner-args.js";
import { MemoryRunStore, PROCESS_BOOT_ID, type RunRecord } from "../src/run-store.js";
import { resolveLinkedWorktreeCarveOuts } from "../src/sandbox-profiles.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, fullCaps, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

interface ControlledChild {
  args: string[];
  emitStdout(line: string): void;
  finish(opts?: { code?: number; response?: string; error?: string }): void;
}

function controlledSpawn(): {
  spawn: SpawnAgy;
  spawnedCount: () => number;
  nextChild: () => Promise<ControlledChild>;
} {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  let count = 0;
  const spawn: SpawnAgy = (_file, args) => {
    count++;
    let stdout = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((r) => {
      resolveWait = r;
    });
    const proc: AgyProcess = {
      pid: 9100 + count,
      stdout: () => stdout,
      stderr: () => "",
      wait: () => waitPromise,
      kill: () => {
        if (!done) {
          done = true;
          resolveWait({ code: 143 });
        }
      },
    };
    const ctrl: ControlledChild = {
      args,
      emitStdout(line: string) {
        stdout += line;
      },
      finish(opts = {}) {
        if (opts.error) {
          stdout += `${JSON.stringify({
            event: "result",
            result: {
              status: "ERROR",
              error: opts.error,
              response: opts.response ?? "",
              num_turns: 1,
              duration_seconds: 0.1,
            },
          })}\n`;
        } else if (opts.response !== undefined) {
          stdout += `${JSON.stringify({
            event: "result",
            result: {
              status: "SUCCESS",
              conversation_id: `sess-b1-${count}`,
              response: opts.response,
              num_turns: 1,
              duration_seconds: 0.1,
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
        if (!done) {
          done = true;
          resolveWait({ code: opts.code ?? (opts.error ? 1 : 0) });
        }
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    spawnedCount: () => count,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((resolve) => waiters.push(resolve)),
  };
}

describe("Batch B-ledger-branch-1 regressions", () => {
  it("S1: rejects forged .git gitdir/commondir pointers and symlinked common-dir subpaths", () => {
    const base = makeTempDir("agy-s1-");
    const wsRoot = path.join(base, "ws-root");
    const wsExternal = path.join(base, "ws-ext");
    const wsFakeCommon = path.join(base, "ws-fake-common");
    const victim = path.join(base, "victim");
    for (const d of [wsRoot, wsExternal, wsFakeCommon, victim]) mkdirSync(d, { recursive: true });

    // 1. Forged .git pointing to filesystem root.
    writeFileSync(path.join(wsRoot, ".git"), "gitdir: /\n");
    expect(resolveLinkedWorktreeCarveOuts([wsRoot])).toEqual({ dirs: [], files: [] });

    // 2. Forged .git pointing to an arbitrary external directory without back-pointer.
    writeFileSync(path.join(wsExternal, ".git"), `gitdir: ${victim}\n`);
    expect(resolveLinkedWorktreeCarveOuts([wsExternal])).toEqual({ dirs: [], files: [] });

    // 3. Forged in-workspace gitdir with a back-pointer but commondir pointing outside to victim.
    const fakeGit = path.join(wsFakeCommon, "fakegit");
    mkdirSync(fakeGit, { recursive: true });
    writeFileSync(path.join(wsFakeCommon, ".git"), "gitdir: ./fakegit\n");
    writeFileSync(path.join(fakeGit, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(path.join(fakeGit, "gitdir"), `${path.join(wsFakeCommon, ".git")}\n`);
    writeFileSync(path.join(fakeGit, "commondir"), `${victim}\n`);
    expect(resolveLinkedWorktreeCarveOuts([wsFakeCommon]).dirs).not.toContain(
      path.join(victim, "objects"),
    );

    // 4. Real linked worktree whose commonDir/objects is a symlink escaping to victim must not carve victim.
    const repo = path.join(base, "repo");
    const wt = path.join(base, "wt");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    writeFileSync(path.join(repo, "f.txt"), "hi\n");
    git(repo, ["add", "f.txt"]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["worktree", "add", "-b", "b1", wt]);
    const logsRefs = path.join(repo, ".git", "logs", "refs");
    rmSync(logsRefs, { recursive: true, force: true });
    symlinkSync(victim, logsRefs);
    const carves = resolveLinkedWorktreeCarveOuts([wt]);
    expect(carves.dirs).not.toContain(logsRefs);
    expect(carves.dirs).not.toContain(victim);
  });

  it("S2: drainState() and agy_status count pre-gate waiters so safe_to_update stays false", async () => {
    let currentLoad = 30;
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxHostLoad: 10 },
      readLoadAvg: () => currentLoad,
      gatePollMs: 25,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    await delegate({ prompt: "load gated", cwd: process.cwd(), background: true });
    await new Promise((r) => setTimeout(r, 40));

    const drained = asCall(await cancel({ drain: true }));
    expect(drained.structuredContent).toMatchObject({
      draining: true,
      safe_to_update: false,
      queued: 1,
    });
    const st = asCall(await status({ detail: "live" }));
    expect(textOf(st)).not.toContain("SAFE TO UPDATE");
    expect(
      (
        st.structuredContent as {
          concurrency: { queued: number };
          drain: { safeToUpdate: boolean };
        }
      ).concurrency.queued,
    ).toBe(1);
    expect((st.structuredContent as { drain: { safeToUpdate: boolean } }).drain.safeToUpdate).toBe(
      false,
    );

    // Dequeue the pre-gate waiter -> now safe_to_update becomes true.
    const cleared = asCall(await cancel({ drain: true, all_queued: true }));
    expect(cleared.structuredContent).toMatchObject({
      draining: true,
      safe_to_update: true,
      queued: 0,
    });
    currentLoad = 1;
  });

  it("S3: keeps synchronous admission when AGY_MAX_HOST_LOAD is below threshold and fails fast when remaining queue wait hits 0", async () => {
    const repo = makeTempDir("agy-s3-");
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxConcurrency: 2, maxHostLoad: 100 },
      readLoadAvg: () => 1.5,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const d1 = textOf(
      await delegate({ prompt: "first", cwd: repo, write: true, background: true }),
    );
    const id1 = runIdOf(d1)!;
    const d2 = textOf(
      await delegate({ prompt: "second", cwd: repo, write: true, background: true }),
    );
    // Even with AGY_MAX_HOST_LOAD configured (below threshold), second background dispatch
    // must enter admission synchronously and report write-lock blocker immediately.
    expect(d2).toContain(`blocked by write lock on ${repo}`);
    expect(d2).toContain(`held by ${id1}`);

    const child1 = await ctrl.nextChild();
    child1.finish({ response: "done 1" });
    const child2 = await ctrl.nextChild();
    child2.finish({ response: "done 2" });

    // Direct Admission.run check: queueWaitTimeoutMs === 0 on a busy slot must fail fast, not hang.
    const adm = new Admission(1);
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const first = adm.run(undefined, () => hold, { lane: "write", id: "r1" });
    await expect(
      adm.run(undefined, async () => "never", {
        lane: "write",
        id: "r2",
        queueWaitTimeoutMs: 0,
      }),
    ).rejects.toBeInstanceOf(QueueWaitTimeoutError);
    release();
    await first;
  });

  it("S4: collects writeSummary and output_path when cancelled mid-steer, and unwraps NotRepeatedError cause for output_path", async () => {
    const dir = makeTempDir("agy-s4-steer-");
    git(dir, ["init", "-b", "main"]);
    writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
    git(dir, ["add", "app.ts"]);
    git(dir, ["commit", "-m", "init"]);

    const outPath = path.join(dir, "report.md");
    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);

    const d = await delegate({
      prompt: "turn 1",
      cwd: dir,
      write: true,
      output_path: outPath,
      background: true,
    });
    const runId = runIdOf(textOf(d))!;
    const child1 = await ctrl.nextChild();
    writeFileSync(path.join(dir, "app.ts"), "export const x = 2;\n");
    await steer({ run_id: runId, message: "turn 2 steer" });
    child1.finish({ response: "TURN1_ANSWER" });

    // Wait for turn 2 to spawn, then cancel during turn 2.
    await ctrl.nextChild();
    const cancelled = textOf(await cancel({ run_id: runId }));
    expect(cancelled).toContain("1 file(s) changed");
    expect(cancelled).toContain("git truth: HEAD");
    expect(existsSync(outPath)).toBe(true);
    expect(readFileSync(outPath, "utf8")).toContain("TURN1_ANSWER");

    // NotRepeatedError wrapping a non-streamed error envelope with cause.partialOutput writes output_path.
    const dir2 = makeTempDir("agy-s4-nr-");
    const outPath2 = path.join(dir2, "nr-report.md");
    const agy = fakeAgy({
      envelope: {
        status: "ERROR",
        error: "network issue connecting to the server",
        response: "PARTIAL_ON_CAUSE",
        numTurns: 1,
        totalTokens: 10,
      },
      exitCode: 1,
    });
    const { cfg: cfg2, delegator: del2 } = makeDelegator({ spawn: agy.spawn });
    live.push(del2);
    const delTool2 = createToolHandler(toolNamed("delegate"), cfg2, del2);
    const res2 = asCall(
      await delTool2({ prompt: "edit", cwd: dir2, write: true, output_path: outPath2 }),
    );
    expect(res2.isError).toBe(true);
    expect(existsSync(outPath2)).toBe(true);
    expect(readFileSync(outPath2, "utf8")).toContain("PARTIAL_ON_CAUSE");
  });

  it("S5: allows combining after: [run1] with on_write_conflict: refuse on the same worktree", async () => {
    const repo = makeTempDir("agy-s5-");
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      gatePollMs: 20,
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const d1 = await delegate({ prompt: "step 1", cwd: repo, write: true, background: true });
    const run1 = runIdOf(textOf(d1))!;
    const child1 = await ctrl.nextChild();

    const d2 = asCall(
      await delegate({
        prompt: "step 2",
        cwd: repo,
        write: true,
        after: [run1],
        on_write_conflict: "refuse",
        background: true,
      }),
    );
    expect(d2.isError).toBeUndefined();
    const run2 = runIdOf(textOf(d2))!;

    child1.finish({ response: "step 1 done" });
    const child2 = await ctrl.nextChild();
    child2.finish({ response: "step 2 done" });
    expect(textOf(await getRun({ run_id: run2, wait_sec: 5 }))).toContain("state: completed");
  });

  it.skipIf(process.platform !== "darwin" || !existsSync(SANDBOX_EXEC))(
    "S6: macOS Seatbelt blocks write runs from writing into reference_dirs under tmpdir or cwd",
    () => {
      const base = makeTempDir("agy-s6-");
      const worktree = path.join(base, "wt");
      const briefsUnderTmp = path.join(base, "shared-briefs");
      const briefsUnderCwd = path.join(worktree, "readonly-briefs");
      for (const d of [worktree, briefsUnderTmp, briefsUnderCwd]) mkdirSync(d, { recursive: true });

      const confinement = sandboxConfinement(); // includes tmpdir() in baseWritableDirs
      const plan = writeConfinementPlanFor(
        {
          tool: toolNamed("delegate"),
          args: { prompt: "write" },
          cwd: worktree,
          referenceDirs: [briefsUnderTmp, briefsUnderCwd],
          write: true,
          writeScope: "workspace",
          timeoutSec: 60,
        },
        [worktree],
        testConfig,
        confinement,
      );
      expect(plan.spec).toBeDefined();

      const attemptTmp = confinement.wrapWrite!(
        "/bin/sh",
        ["-c", `echo pwn > "${path.join(briefsUnderTmp, "x.txt")}"`],
        plan.spec!,
      );
      expect(() => execFileSync(attemptTmp.file, attemptTmp.args, { stdio: "pipe" })).toThrow();

      const attemptNested = confinement.wrapWrite!(
        "/bin/sh",
        ["-c", `echo pwn > "${path.join(briefsUnderCwd, "y.txt")}"`],
        plan.spec!,
      );
      expect(() =>
        execFileSync(attemptNested.file, attemptNested.args, { stdio: "pipe" }),
      ).toThrow();
    },
  );

  it("S7: write runs can read prompt_file located inside reference_dirs while output_path still cannot target reference_dirs", async () => {
    const base = makeTempDir("agy-s7-");
    const lane = path.join(base, "lane");
    const briefs = path.join(base, "briefs");
    mkdirSync(lane, { recursive: true });
    mkdirSync(briefs, { recursive: true });
    const briefFile = path.join(briefs, "lane.md");
    writeFileSync(briefFile, "IMPLEMENT_FROM_REFERENCE_BRIEF\n");

    const agy = fakeAgy({ answer: "implemented" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const ok = asCall(
      await delegate({
        cwd: lane,
        write: true,
        reference_dirs: [briefs],
        prompt_file: briefFile,
      }),
    );
    expect(ok.isError).toBeUndefined();
    expect(textOf(ok)).toContain("implemented");

    // output_path targeting reference_dirs must still be rejected.
    const badOut = asCall(
      await delegate({
        prompt: "hi",
        cwd: lane,
        write: true,
        reference_dirs: [briefs],
        output_path: path.join(briefs, "out.md"),
      }),
    );
    expect(badOut.isError).toBe(true);
  });

  it("S8: steer_run mode: replace validates brief_precedence size and never falls back to superseded prompt on trailing append overflow", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxConcurrency: 1 },
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // Block slot 1.
    await delegate({ prompt: "blocker", cwd: process.cwd(), background: true });
    const child1 = await ctrl.nextChild();

    const d2 = await delegate({
      prompt: "SUPERSEDED_ORIGINAL_BRIEF",
      cwd: process.cwd(),
      brief_precedence: true,
      background: true,
    });
    const run2 = runIdOf(textOf(d2))!;

    // Replacement under MAX_STEER_REPLACE_CHARS (128k chars) and raw MAX_PROMPT_BYTES,
    // yet exceeding MAX_PROMPT_BYTES once brief_precedence header is prepended (2-byte UTF-8).
    const nearLimit = "é".repeat(Math.floor((MAX_PROMPT_BYTES - 50) / 2));
    const tooBig = asCall(await steer({ run_id: run2, mode: "replace", message: nearLimit }));
    expect(tooBig.isError).toBe(true);

    // Valid replacement + trailing append whose combined UTF-8 bytes exceed MAX_PROMPT_BYTES:
    // turn 1 MUST run the replacement (never SUPERSEDED_ORIGINAL_BRIEF), and overflow append goes to turn 2.
    const bigReplace = `NEW_REPLACEMENT_${"a".repeat(127_500)}`;
    const okReplace = asCall(await steer({ run_id: run2, mode: "replace", message: bigReplace }));
    expect(okReplace.isError).toBeUndefined();
    const trailingAppend = `OVERFLOW_APPEND_${"b".repeat(3_800)}`;
    const okAppend = asCall(await steer({ run_id: run2, message: trailingAppend }));
    expect(okAppend.isError).toBeUndefined();

    child1.finish({ response: "blocker done" });
    const child2Turn1 = await ctrl.nextChild();
    const turn1Prompt = child2Turn1.args[child2Turn1.args.length - 1] ?? "";
    expect(turn1Prompt).toContain("NEW_REPLACEMENT_");
    expect(turn1Prompt).not.toContain("SUPERSEDED_ORIGINAL_BRIEF");
    child2Turn1.finish({ response: "turn 1 done" });

    const child2Turn2 = await ctrl.nextChild();
    const turn2Prompt = child2Turn2.args[child2Turn2.args.length - 1] ?? "";
    expect(turn2Prompt).toContain("OVERFLOW_APPEND_");
    expect(turn2Prompt).not.toContain("NEW_REPLACEMENT_");
    child2Turn2.finish({ response: "turn 2 done" });

    expect(textOf(await getRun({ run_id: run2, wait_sec: 5 }))).toContain("state: completed");
  });

  it("S9: idleStallMs shorter than quotaStallMs still classifies a logged 429 as QuotaError", async () => {
    const spawn: SpawnAgy = (_file, args) => {
      const logIdx = args.indexOf("--log-file");
      const logPath = logIdx >= 0 ? args[logIdx + 1] : undefined;
      if (logPath) {
        writeFileSync(logPath, "HTTP 429 RESOURCE_EXHAUSTED: retry after 60s\n");
      }
      let resolveWait!: (r: { code: number | null }) => void;
      const waitPromise = new Promise<{ code: number | null }>((r) => {
        resolveWait = r;
      });
      return {
        pid: 9991,
        stdout: () => "",
        stderr: () => "",
        wait: () => waitPromise,
        kill: () => resolveWait({ code: 143 }),
      };
    };

    await expect(
      runAgy(
        {
          prompt: "hello",
          cwd: process.cwd(),
          mode: "plan",
          timeoutSec: 30,
          idleStallSec: 10,
          streamEvents: true,
        },
        testConfig,
        fullCaps,
        {
          spawn,
          timing: { ...FAST_TIMING, pollMs: 15, idleStallMs: 60, quotaStallMs: 5_000 },
        },
      ),
    ).rejects.toBeInstanceOf(QuotaError);
  });

  it("S10: computeBurnRate and bridgeSpend skip delegate_many fanout parents and compute budget runway from self spend", () => {
    const now = Date.now();
    const baseRec = (over: Partial<RunRecord>): RunRecord => ({
      runId: `run_s10_${Math.random().toString(36).slice(2, 10)}`,
      pid: process.pid,
      bootId: PROCESS_BOOT_ID,
      state: "completed",
      tool: "delegate",
      lane: "read",
      priority: "high",
      cwd: "/repo",
      timeoutSec: 60,
      enqueuedAt: now - 10_000,
      finishedAt: now - 5_000,
      usage: {
        inputTokens: 50_000,
        outputTokens: 50_000,
        thinkingTokens: 0,
        cacheReadTokens: 100_000,
        totalTokens: 100_000,
      },
      usageKnown: true,
      ...over,
    });

    const leg1 = baseRec({ runId: "run_leg_1" });
    const leg2 = baseRec({ runId: "run_leg_2" });
    const parent = baseRec({
      runId: "run_parent_1",
      tool: "delegate_many",
      fanoutParent: true,
      fanout: {
        total: 2,
        completed: 2,
        answered: 2,
        legs: [
          { label: "a", runId: "run_leg_1", state: "completed", tokens: 100_000 },
          { label: "b", runId: "run_leg_2", state: "completed", tokens: 100_000 },
        ],
      },
      usage: {
        inputTokens: 100_000,
        outputTokens: 100_000,
        thinkingTokens: 0,
        cacheReadTokens: 200_000,
        totalTokens: 200_000,
      },
    });
    const otherBridge = baseRec({
      runId: "run_other_1",
      pid: process.pid + 9999,
      bootId: "otherboot",
      usage: {
        inputTokens: 400_000,
        outputTokens: 400_000,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 800_000,
      },
    });

    const burn = computeBurnRate([parent, leg1, leg2], now, {
      spent: 200_000,
      budgetTokens: 1_000_000,
    });
    expect(burn).toEqual({
      windowHours: 1,
      runs: 2, // leg1 + leg2 (NOT parent!)
      tokensPerHour: 200_000,
      cacheReadPerHour: 200_000,
      budgetRunwayHours: 4,
    });

    const store = new MemoryRunStore();
    for (const r of [parent, leg1, leg2, otherBridge]) store.save(r);
    const { delegator } = makeDelegator({
      cfg: { ...testConfig, budgetTokens: 1_000_000 },
      runStore: store,
    });
    live.push(delegator);
    const st = delegator.status();
    // budgetRunwayHours must reflect THIS bridge's burn (200k tok/hr -> 5h on 1M budget),
    // not be halved/crushed by otherBridge's 800k tok/hr or double-counted parent.
    expect(st.burnRate?.runs).toBe(3);
    expect(st.burnRate?.tokensPerHour).toBe(1_000_000);
    expect(st.burnRate?.budgetRunwayHours).toBe(5);

    const rows = bridgeSpend(
      [parent, leg1, leg2],
      { pid: process.pid, bootId: PROCESS_BOOT_ID },
      now,
    );
    expect(rows).toEqual([
      { pid: process.pid, self: true, runs: 2, unknownRuns: 0, tokens: 200_000 },
    ]);
  });

  it("S11: captureGitAfter reports diffStat for a clean initial commit created from an unborn branch", async () => {
    const dir = makeTempDir("agy-s11-");
    git(dir, ["init", "-b", "main"]);
    const before = await captureGitBefore(dir);
    expect(before?.beforeHead).toBeUndefined();

    writeFileSync(path.join(dir, "hello.ts"), "export const hello = true;\n");
    git(dir, ["add", "hello.ts"]);
    git(dir, ["commit", "-m", "initial commit"]);

    const after = await captureGitAfter(before);
    expect(after?.commits).toHaveLength(1);
    expect(after?.diffStat).toContain("hello.ts");
  });
});
