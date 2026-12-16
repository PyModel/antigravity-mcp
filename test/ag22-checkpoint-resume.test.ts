import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCheckpointHandoffPrompt,
  FileCheckpointStore,
  MemoryCheckpointStore,
} from "../src/checkpoint.js";
import { Delegator } from "../src/delegation.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry } from "../src/quota.js";
import { renderBulkResumeResult } from "../src/render-ops.js";
import { MAX_PROMPT_BYTES } from "../src/runner-args.js";
import { FileRunStore, MemoryRunStore, type RunRecord } from "../src/run-store.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { TOOLS_BY_NAME } from "../src/tools.js";
import {
  envelopeJson,
  fakeAgy,
  FAST_TIMING,
  fixtureGit,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
} from "./support.js";
import {
  buildTasks,
  lookOf,
  normalizeRunState,
  PROBLEM_STATES,
  TERMINAL_STATES,
} from "../hooks/store.js";

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");

interface ControlledChild {
  emitStdout(line: string): void;
  finish(opts?: { code?: number; response?: string; error?: string }): void;
}

function controlledSpawn(): {
  spawn: SpawnAgy;
  nextChild: () => Promise<ControlledChild>;
} {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  let count = 0;
  const spawn: SpawnAgy = () => {
    count++;
    let stdout = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((r) => {
      resolveWait = r;
    });
    const proc: AgyProcess = {
      pid: 9200 + count,
      stdout: () => stdout,
      stderr: () => "",
      wait: () => waitPromise,
      kill: () => {
        if (!done) {
          done = true;
          resolveWait({ code: 143 });
        }
        return true;
      },
    };
    const ctrl: ControlledChild = {
      emitStdout(line: string) {
        stdout += line;
      },
      finish(opts = {}) {
        if (done) return;
        done = true;
        if (opts.response !== undefined) stdout += `${envelopeJson({ response: opts.response })}\n`;
        resolveWait({ code: opts.code ?? 0 });
      },
    };
    const waiter = waiters.shift();
    if (waiter) waiter(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((r) => waiters.push(r)),
  };
}

const tempDirs: string[] = [];
const liveDelegators: Delegator[] = [];

function makeTempDir(prefix = "ag22-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(dir: string): string {
  fixtureGit(dir, ["init", "-b", "main"]);
  fixtureGit(dir, ["config", "user.email", "test@example.com"]);
  fixtureGit(dir, ["config", "user.name", "Test User"]);
  writeFileSync(path.join(dir, "README.md"), "# initial\n");
  fixtureGit(dir, ["add", "."]);
  fixtureGit(dir, ["commit", "-m", "init"]);
  return fixtureGit(dir, ["rev-parse", "HEAD"]).trim();
}

function runIdOf(text: string): string | undefined {
  return /run:\s*(run_\S+)/.exec(text)?.[1];
}

function recoveryRecord(cwd: string, runId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  const now = Date.now();
  return {
    runId,
    pid: process.pid,
    state: "paused",
    tool: "delegate",
    lane: "read",
    priority: "high",
    cwd,
    timeoutSec: 60,
    enqueuedAt: now - 5_000,
    finishedAt: now - 1_000,
    partialOutput: "partial work",
    ...overrides,
  };
}

afterEach(() => {
  while (liveDelegators.length) liveDelegators.pop()?.shutdown();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("AG-22: checkpointed pause/resume, per-turn progress & bulk recovery", () => {
  it("pauses an active run via cancel_run({ pause: true }), persists 0600 checkpoint, survives restart & maxRecords prune", async () => {
    const dir = makeTempDir();
    const runsPath = path.join(dir, "runs");
    const store = new FileRunStore(runsPath, { bootId: "boot-1", maxRecords: 2 });
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);
    const listRuns = createToolHandler(toolNamed("list_runs"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const dispatched = asCall(
      await delegate({
        prompt: "Build feature X carefully and report findings",
        cwd: dir,
        background: true,
      }),
    );
    const runId = runIdOf(textOf(dispatched))!;
    expect(runId).toBeTruthy();

    const child = await ctrl.nextChild();
    child.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-pause-1" })}\n`);
    child.emitStdout(
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "running",
          step_type: "agent_response",
          text_delta: "Investigated module A; token=sk-ant-1234567890abcdefghij",
        },
      })}\n`,
    );

    const pauseRes = asCall(await cancel({ run_id: runId, pause: true }));
    expect(pauseRes.isError).toBeUndefined();
    expect(textOf(pauseRes)).toContain("paused (1):");
    expect(textOf(pauseRes)).toContain(`follow_up(resume_run_id="${runId}")`);
    const sc = pauseRes.structuredContent as {
      paused_count?: number;
      outcomes: Array<{ run_id: string; status: string; state: string }>;
    };
    expect(sc.paused_count).toBe(1);
    expect(sc.outcomes[0]).toMatchObject({ run_id: runId, status: "paused", state: "paused" });

    // Checkpoint file exists with 0600 permissions and secrets scrubbed.
    const cpFile = path.join(store.checkpointDir(), `${runId}.json`);
    if (process.platform !== "win32") {
      expect(statSync(cpFile).mode & 0o777).toBe(0o600);
    }
    const cpStore = new FileCheckpointStore(store.checkpointDir());
    const spec = cpStore.get(runId);
    expect(spec).not.toBeNull();
    expect(spec!.briefExcerpt).toContain("Build feature X");
    expect(spec!.partialOutputTail).toContain("Investigated module A");
    expect(spec!.partialOutputTail).not.toContain("sk-ant-1234567890abcdefghij");
    expect(spec!.turns.length).toBeGreaterThanOrEqual(1);

    // list_runs({ state: "paused" }) and list_runs({ state: "recovery" }) both include it.
    const pausedList = asCall(await listRuns({ state: "paused" }));
    expect(textOf(pausedList)).toContain(runId);
    const recoveryList = asCall(await listRuns({ state: "recovery" }));
    expect(textOf(recoveryList)).toContain(runId);

    // get_run surfaces paused state, checkpoint summary, and follow_up(resume_run_id=...) next action.
    const fetched = asCall(await getRun({ run_id: runId }));
    expect(textOf(fetched)).toContain("state: paused");
    expect(textOf(fetched)).toContain("checkpoint:");
    expect(textOf(fetched)).toContain(`resume_run_id="${runId}"`);

    // Restart persistence: a new FileRunStore with a different bootId keeps state === "paused".
    const restartedStore = new FileRunStore(runsPath, { bootId: "boot-2", maxRecords: 2 });
    const afterRestart = restartedStore.get(runId);
    expect(afterRestart?.state).toBe("paused");

    // Un-resumed paused runs are exempt from maxRecords eviction.
    const now = Date.now();
    for (let i = 1; i <= 4; i++) {
      restartedStore.save({
        runId: `run_done_${i}`,
        pid: process.pid,
        bootId: "boot-2",
        state: "completed",
        tool: "delegate",
        lane: "read",
        priority: "high",
        cwd: dir,
        timeoutSec: 60,
        enqueuedAt: now + i * 1000,
        finishedAt: now + i * 1000,
      });
    }
    restartedStore.prune(now + 10_000);
    expect(restartedStore.get(runId)?.state).toBe("paused");
    expect(restartedStore.get("run_done_1")).toBeNull();
  });

  it("auto-pauses mid-work idle_stall and mid-work quota/auth failures, keeping zero-work failures as failed", async () => {
    const dir = makeTempDir();
    // 1) Mid-run idle_stall -> paused
    const ctrl = controlledSpawn();
    const store1 = new MemoryRunStore();
    const { cfg: cfg1, delegator: d1 } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store1,
      timing: { ...FAST_TIMING, idleStallMs: 80 },
    });
    liveDelegators.push(d1);
    const delegate1 = createToolHandler(toolNamed("delegate"), cfg1, d1);
    const pendingStall = delegate1({ prompt: "stall mid-work", cwd: dir, idle_timeout_sec: 60 });
    const child = await ctrl.nextChild();
    child.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-stall-p" })}\n`);
    child.emitStdout(
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Halfway done",
        },
      })}\n`,
    );
    await pendingStall;
    const stallRec = store1.list(5)[0]!;
    expect(stallRec.state).toBe("paused");
    expect(stallRec.finishedReason).toBe("idle_stall");
    expect(stallRec.checkpoint?.reason).toBe("idle_stall");

    // 2) Mid-work write quota failure -> paused (NotRepeatedError wraps QuotaError)
    const quotaAgy = fakeAgy(() => ({
      stdout: `${JSON.stringify({ event: "init", conversation_id: "sess-q-mid" })}\n`,
      stderr: "429 RESOURCE_EXHAUSTED quota exceeded",
      exitCode: 1,
    }));
    const store2 = new MemoryRunStore();
    const { cfg: cfg2, delegator: d2 } = makeDelegator({
      spawn: quotaAgy.spawn,
      runStore: store2,
      timing: FAST_TIMING,
    });
    liveDelegators.push(d2);
    const delegate2 = createToolHandler(toolNamed("delegate"), cfg2, d2);
    await delegate2({ prompt: "write task hitting quota", cwd: dir, write: true });
    const quotaRec = store2.list(5)[0]!;
    expect(quotaRec.state).toBe("paused");
    expect(quotaRec.failureKind).toBe("quota");
    expect(quotaRec.checkpoint?.reason).toBe("quota");

    // 3) Zero-work agy_error stays failed
    const errAgy = fakeAgy(() => ({
      stdout: envelopeJson({ status: "ERROR", error: "fatal crash", numTurns: 0 }),
      exitCode: 1,
    }));
    const store3 = new MemoryRunStore();
    const { cfg: cfg3, delegator: d3 } = makeDelegator({
      spawn: errAgy.spawn,
      runStore: store3,
      timing: FAST_TIMING,
    });
    liveDelegators.push(d3);
    const delegate3 = createToolHandler(toolNamed("delegate"), cfg3, d3);
    await delegate3({ prompt: "zero work error", cwd: dir });
    expect(store3.list(5)[0]!.state).toBe("failed");
  });

  it("resumes cheaply via checkpoint with live gitBefore diff, prompt_file reuse, quota-cooling switch & privilege ceiling", async () => {
    const repo = makeTempDir("ag22-git-");
    const beforeHead = initGitRepo(repo);
    const briefPath = path.join(repo, "BRIEF.md");
    writeFileSync(briefPath, "Implement module Z and verify tests.\n");

    const store = new MemoryRunStore();
    const cpStore = new MemoryCheckpointStore();
    const cooldowns = new CooldownRegistry();
    // Cool down the prior model so checkpoint resume routes around it automatically!
    cooldowns.set("gemini-4-neon-high", 600);

    // Seed an interrupted write run (simulating a SIGKILL crash where writeSummary was never collected,
    // only gitBefore + checkpoint spec survived!).
    const priorId = "run_crash_git_01";
    store.save({
      runId: priorId,
      pid: process.pid,
      state: "interrupted",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: repo,
      model: "gemini-4-neon-high",
      sessionId: "sess-old-heavy",
      promptFile: briefPath,
      timeoutSec: 300,
      enqueuedAt: Date.now() - 10_000,
      startedAt: Date.now() - 9_000,
      finishedAt: Date.now() - 2_000,
      lastStep: 4,
      partialOutput: "Created step1.txt and committed part 1.",
      gitBefore: { root: repo, branch: "main", beforeHead },
      checkpoint: {
        capturedAt: Date.now() - 2_000,
        reason: "server_exited",
        turnCount: 1,
        lastStep: 4,
        sessionId: "sess-old-heavy",
        model: "gemini-4-neon-high",
        promptFile: briefPath,
        hasBrief: true,
        resumable: true,
      },
    });
    cpStore.save({
      version: 1,
      runId: priorId,
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: repo,
      timeoutSec: 300,
      promptFile: briefPath,
      turns: [
        {
          turn: 1,
          at: Date.now() - 3_000,
          kind: "work",
          model: "gemini-4-neon-high",
          steps: 4,
          excerpt: "Finished scaffolding step1.txt",
        },
      ],
      partialOutputTail: "Created step1.txt and committed part 1.",
      updatedAt: Date.now() - 2_000,
    });

    // Simulate real workspace changes made before the crash: 1 commit + 1 dirty file.
    writeFileSync(path.join(repo, "step1.txt"), "part 1 committed\n");
    fixtureGit(repo, ["add", "step1.txt"]);
    fixtureGit(repo, ["commit", "-m", "feat: add step1"]);
    writeFileSync(path.join(repo, "wip.txt"), "uncommitted wip\n");

    const agy = fakeAgy(() => ({
      stdout: envelopeJson({
        response: "Resumed and finished step 2.",
        conversationId: "sess-fresh-2",
      }),
    }));
    const cfg = { ...testConfig, askModel: false };
    const models = new ModelRegistry(
      async () =>
        "gemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-4-6\tClaude Sonnet 4.6\n",
    );
    const delegator = new Delegator(cfg, models, fullCaps, {
      spawn: agy.spawn,
      runStore: store,
      checkpointStore: cpStore,
      cooldowns,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const followUp = createToolHandler(toolNamed("follow_up"), cfg, delegator);

    const res = asCall(
      await followUp({
        resume_run_id: priorId,
        question: "Finish wip.txt and run unit tests.",
      }),
    );
    expect(res.isError).toBeUndefined();
    const outText = textOf(res);
    expect(outText).toContain("Resumed and finished step 2.");
    expect(outText).toContain(`resumed from: ${priorId}`);

    // Verify agy ran a FRESH conversation (no --conversation flag) on the non-cooling model!
    expect(agy.runs).toHaveLength(1);
    const args = agy.runs[0]!;
    expect(args).not.toContain("--conversation");
    const modelIdx = args.indexOf("--model");
    expect(args[modelIdx + 1]).toBe("claude-sonnet-4-6");
    // Prompt includes prompt_file text + live git commit + dirty file + turn checkpoint + guidance.
    const promptArg = args[args.length - 1]!;
    expect(promptArg).toContain("Implement module Z");
    expect(promptArg).toContain("feat: add step1");
    expect(promptArg).toContain("wip.txt");
    expect(promptArg).toContain("Finished scaffolding step1.txt");
    expect(promptArg).toContain("Finish wip.txt and run unit tests.");

    // Prior run is now stamped with resumedByRunId.
    const updatedPrior = store.get(priorId)!;
    expect(updatedPrior.resumedByRunId).toBeTruthy();
    const successor = store.get(updatedPrior.resumedByRunId!)!;
    expect(successor.resumedFromRunId).toBe(priorId);
    expect(successor.state).toBe("completed");
    expect(successor.lane).toBe("read");

    // Privilege ceiling: a read-only prior run cannot escalate to write: true.
    store.save(
      recoveryRecord(repo, "run_ro_paused_1", {
        tool: "analyze_files",
        partialOutput: "partial analysis",
      }),
    );
    const escalated = asCall(await followUp({ resume_run_id: "run_ro_paused_1", write: true }));
    expect(escalated.isError).toBe(true);
    expect(textOf(escalated)).toContain("Cannot escalate read-only run");
  });

  it("supports opt-in resume_mode='session' and refuses cleanly when no session_id exists", async () => {
    const dir = makeTempDir();
    const store = new MemoryRunStore();
    const cpStore = new MemoryCheckpointStore();
    store.save(recoveryRecord(dir, "run_sess_ok", { sessionId: "sess-reopen-77" }));
    store.save(recoveryRecord(dir, "run_no_sess"));
    const agy = fakeAgy(() => ({
      stdout: envelopeJson({ response: "Continued in session.", conversationId: "sess-reopen-77" }),
    }));
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      checkpointStore: cpStore,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const followUp = createToolHandler(toolNamed("follow_up"), cfg, delegator);

    const ok = asCall(
      await followUp({
        resume_run_id: "run_sess_ok",
        resume_mode: "session",
        question: "Continue",
      }),
    );
    expect(ok.isError).toBeUndefined();
    expect(agy.runs[0]!).toContain("--conversation");
    expect(agy.runs[0]!).toContain("sess-reopen-77");

    const noSess = asCall(await followUp({ resume_run_id: "run_no_sess", resume_mode: "session" }));
    expect(noSess.isError).toBe(true);
    expect(textOf(noSess)).toContain('resume_mode (defaults to "checkpoint")');
  });

  it("bulk-recovers paused/interrupted runs with dry_run, safety skips, and idempotent second call", async () => {
    const dir = makeTempDir();
    const store = new MemoryRunStore();
    const cpStore = new MemoryCheckpointStore();
    store.save(recoveryRecord(dir, "run_bulk_paused_1"));
    store.save(recoveryRecord(dir, "run_bulk_intr_2", { state: "interrupted" }));
    store.save(recoveryRecord(dir, "run_bulk_unconf_3", { treeKillUnconfirmed: true }));
    store.save(
      recoveryRecord(dir, "run_bulk_fanout_4", { state: "interrupted", fanoutParent: true }),
    );

    const agy = fakeAgy(() => ({
      stdout: envelopeJson({ response: "Recovered ok.", conversationId: "sess-rec" }),
    }));
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      checkpointStore: cpStore,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const followUp = createToolHandler(toolNamed("follow_up"), cfg, delegator);

    // Dry run previews without dispatching or mutating resumedByRunId.
    const preview = asCall(
      await followUp({ resume_state: "paused_or_interrupted", cwd: dir, dry_run: true }),
    );
    expect(preview.isError).toBeUndefined();
    const previewSc = preview.structuredContent as {
      dry_run: boolean;
      would_resume: number;
      skipped: number;
      resumed_run_ids: string[];
    };
    expect(previewSc.dry_run).toBe(true);
    expect(previewSc.would_resume).toBe(2);
    expect(previewSc.skipped).toBe(2);
    expect(previewSc.resumed_run_ids).toEqual([]);
    expect(agy.runs).toHaveLength(0);

    // Real bulk recovery dispatches the 2 eligible runs in background mode.
    const execRes = asCall(await followUp({ resume_state: "paused_or_interrupted", cwd: dir }));
    expect(execRes.isError).toBeUndefined();
    const execSc = execRes.structuredContent as {
      resumed: number;
      skipped: number;
      resumed_run_ids: string[];
    };
    expect(execSc.resumed).toBe(2);
    expect(execSc.skipped).toBe(2);
    expect(execSc.resumed_run_ids).toHaveLength(2);

    // Wait for both background runs to finish.
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);
    for (const id of execSc.resumed_run_ids) {
      const done = asCall(await getRun({ run_id: id, wait_sec: 5 }));
      expect(textOf(done)).toContain("state: completed");
    }

    // Second bulk recovery call is idempotent: skips already-resumed runs.
    const second = asCall(await followUp({ resume_state: "paused_or_interrupted", cwd: dir }));
    const secondSc = second.structuredContent as { resumed: number; skipped: number };
    expect(secondSc.resumed).toBe(0);
    expect(secondSc.skipped).toBe(4);
  });

  it("rejects superseded IDs and never follows recovery links outside the requested selection", async () => {
    const dir = makeTempDir();
    const store = new MemoryRunStore();
    const now = Date.now();
    const save = (runId: string, state: RunRecord["state"], resumedByRunId?: string) =>
      store.save(recoveryRecord(dir, runId, { state, resumedByRunId }));
    save("run_older", "paused", "run_cancelled");
    save("run_cancelled", "cancelled");
    save("run_middle", "paused", "run_done");
    save("run_done", "completed");
    save("run_cycle_a", "paused", "run_cycle_b");
    save("run_cycle_b", "paused", "run_cycle_a");
    save("run_missing", "paused", "run_pruned");
    save("run_first", "paused", "run_last");
    save("run_last", "interrupted");
    const agy = fakeAgy(() => ({ stdout: envelopeJson({ response: "Recovered." }) }));
    const { delegator } = makeDelegator({ spawn: agy.spawn, runStore: store, timing: FAST_TIMING });
    liveDelegators.push(delegator);

    const ancestors = [
      "run_older",
      "run_middle",
      "run_cycle_a",
      "run_cycle_b",
      "run_missing",
      "run_first",
    ];
    for (const runId of ancestors) {
      await expect(delegator.resumeRun({ runId })).rejects.toThrow(/already resumed/);
    }
    const preview = await delegator.resumeRuns({ state: "paused", dryRun: true });
    expect(preview).toMatchObject({ skipped: ancestors.length, wouldResume: 0 });
    expect(preview.items.map((item) => item.priorRunId).sort()).toEqual([...ancestors].sort());
    const actual = await delegator.resumeRuns({ state: "paused" });
    expect(actual).toMatchObject({ skipped: ancestors.length, resumed: 0, failed: 0 });
    const explicit = await delegator.resumeRuns({ runIds: ancestors });
    expect(explicit).toMatchObject({ skipped: ancestors.length, resumed: 0, failed: 0 });
    expect(agy.runs).toHaveLength(0);
    const selected = await delegator.resumeRuns({ state: "interrupted", dryRun: true });
    expect(selected.items).toMatchObject([{ priorRunId: "run_last", action: "would_resume" }]);
    store.save({ ...store.get("run_last")!, enqueuedAt: now - 10_000, finishedAt: now - 8_000 });
    const limited = await delegator.resumeRuns({
      state: "paused_or_interrupted",
      limit: 1,
      dryRun: true,
    });
    expect(limited.items).toMatchObject([{ priorRunId: "run_last", action: "would_resume" }]);
  });

  it("defaults bulk session recovery to read-only and drops a writer's saved workspace output", async () => {
    const dir = makeTempDir();
    const store = new MemoryRunStore();
    const runId = "run_saved_writer";
    const outputPath = path.join(dir, "report.md");
    store.save(
      recoveryRecord(dir, runId, {
        lane: "write",
        sessionId: "sess-writer",
        outputPath,
        partialOutput: undefined,
      }),
    );
    const agy = fakeAgy(() => ({ stdout: envelopeJson({ response: "Recovered." }) }));
    const { delegator } = makeDelegator({ spawn: agy.spawn, runStore: store, timing: FAST_TIMING });
    liveDelegators.push(delegator);
    await expect(delegator.resumeRun({ runId, mode: "session", outputPath })).rejects.toThrow(
      /output_path/,
    );
    const result = await delegator.resumeRuns({ state: "paused", mode: "session" });
    expect(result).toMatchObject({ resumed: 1, skipped: 0, failed: 0 });
    const successor = result.resumedRunIds[0]!;
    await delegator.getRun(successor, { waitSec: 5 });
    expect(store.get(successor)?.lane).toBe("read");
    expect(store.get(successor)?.outputPath).toBeUndefined();
    expect(agy.runs[0]).toContain("plan");
  });

  it("validates follow_up schema mutual exclusions and preserves Claude mod paused state support", () => {
    const schema = TOOLS_BY_NAME.get("follow_up")!.schema;
    expect(() => schema.parse({})).toThrow();
    expect(() =>
      schema.parse({ session_id: "s1", question: "q", resume_run_id: "run_1" }),
    ).toThrow();
    expect(() => schema.parse({ resume_run_id: "run_1", dry_run: true })).toThrow();
    expect(() => schema.parse({ resume_run_ids: ["run_1"], resume_state: "paused" })).toThrow();
    expect(schema.parse({ session_id: "s1", question: "q" })).toMatchObject({
      session_id: "s1",
      question: "q",
    });
    expect(schema.parse({ resume_run_id: "run_1" })).toMatchObject({ resume_run_id: "run_1" });

    // Claude Code mod store recognizes "paused" cleanly.
    expect(TERMINAL_STATES.has("paused")).toBe(true);
    expect(PROBLEM_STATES.has("paused")).toBe(true);
    expect(normalizeRunState("paused")).toBe("paused");
    expect(lookOf("paused").word).toBe("paused");
    const tasks = buildTasks({
      snapshot: {
        activeRuns: [],
        recentRuns: [
          {
            runId: "run_mod_paused",
            tool: "delegate",
            mode: "accept-edits",
            warm: false,
            status: "paused",
            startedAt: 1000,
            finishedAt: 2000,
            durationMs: 1000,
            numTurns: 1,
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              thinkingTokens: 0,
              cacheReadTokens: 0,
              totalTokens: 2,
            },
            usageKnown: true,
            deniedActions: 0,
            deniedNames: [],
            redactions: 0,
            attempts: [],
          },
        ],
      },
      snapshotAt: 3000,
      activeCalls: {},
      completedCalls: {},
    });
    expect(tasks.finished[0]?.state).toBe("paused");
  });

  it("caps multi-byte UTF-8 checkpoint handoffs to MAX_PROMPT_BYTES and validates persisted specs", () => {
    const dir = makeTempDir();
    const bigUtf8Brief = "漢".repeat(32_000); // 96,000 UTF-8 bytes
    const bigUtf8Tail = "字".repeat(12_000); // 36,000 UTF-8 bytes
    const prior: RunRecord = {
      runId: "run_utf8_1",
      pid: process.pid,
      state: "paused",
      tool: "delegate",
      lane: "read",
      priority: "high",
      cwd: dir,
      timeoutSec: 120,
      enqueuedAt: Date.now() - 5_000,
      finishedAt: Date.now() - 1_000,
    };
    const prompt = buildCheckpointHandoffPrompt({
      prior,
      spec: {
        version: 1,
        runId: prior.runId,
        tool: "delegate",
        lane: "read",
        priority: "high",
        cwd: dir,
        timeoutSec: 120,
        briefExcerpt: bigUtf8Brief,
        partialOutputTail: bigUtf8Tail,
        turns: [],
        updatedAt: Date.now(),
      },
      hasPromptFile: false,
      question: "Keep focus tight",
      redactOutput: true,
      allowLeadingDash: true,
    });
    expect(Buffer.byteLength(prompt, "utf8")).toBeLessThanOrEqual(MAX_PROMPT_BYTES);
    expect(prompt).toContain("Keep focus tight");

    // Corrupt checkpoint with non-string briefExcerpt is treated as unavailable.
    const cpDir = path.join(dir, "cp");
    const fileStore = new FileCheckpointStore(cpDir);
    fileStore.save({
      version: 1,
      runId: "run_corrupt_1",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: dir,
      timeoutSec: 60,
      turns: [],
      updatedAt: Date.now(),
    });
    writeFileSync(
      path.join(cpDir, "run_corrupt_1.json"),
      JSON.stringify({ version: 1, runId: "run_corrupt_1", briefExcerpt: 12345 }),
    );
    expect(fileStore.get("run_corrupt_1")).toBeNull();
  });

  it("enforces write policy when checkpoint is missing, respects explicit write_scope/bulk overrides, skips superseded runs, and prevents concurrent duplicate bulk recovery", async () => {
    const dir = makeTempDir();
    const store = new MemoryRunStore();
    const cpStore = new MemoryCheckpointStore();
    const now = Date.now();
    // 1) Resuming writes without a checkpoint requires explicit write_scope or write_paths.
    store.save(recoveryRecord(dir, "run_w_nospec", { lane: "write", priority: "normal" }));
    // 2) Path-scoped run overridden with write_scope: "workspace" must not re-inherit writePaths.
    store.save(recoveryRecord(dir, "run_w_scope", { lane: "write", priority: "normal" }));
    cpStore.save({
      version: 1,
      runId: "run_w_scope",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: dir,
      writeScope: "paths",
      writePaths: [path.join(dir, "a.ts")],
      timeoutSec: 60,
      briefExcerpt: "Edit file a.ts",
      turns: [],
      updatedAt: now - 1_000,
    });
    // 3) Successor chain A -> B (paused) -> C (completed): bulk request for A alone skips A!
    store.save(recoveryRecord(dir, "run_chain_a", { resumedByRunId: "run_chain_b" }));
    store.save(recoveryRecord(dir, "run_chain_b", { resumedByRunId: "run_chain_c" }));
    store.save(recoveryRecord(dir, "run_chain_c", { state: "completed" }));
    // 4) Deleted prompt_file-only run rejected in dry_run preview & dispatch.
    store.save(
      recoveryRecord(dir, "run_missing_pf", {
        partialOutput: undefined,
        promptFile: path.join(dir, "deleted.md"),
      }),
    );
    // 5) Paused read run for concurrent bulk claim + bulk write:false override test.
    store.save(recoveryRecord(dir, "run_concurrent_p"));

    const agy = fakeAgy(() => ({
      stdout: envelopeJson({ response: "Recovered.", conversationId: "sess-r" }),
    }));
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      checkpointStore: cpStore,
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const followUp = createToolHandler(toolNamed("follow_up"), cfg, delegator);

    // Missing spec write run refused without explicit policy, allowed with write: false.
    const refused = asCall(await followUp({ resume_run_id: "run_w_nospec", write: true }));
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("saved checkpoint policy is unavailable");
    const roBulk = asCall(await followUp({ resume_run_ids: ["run_w_nospec"], write: false }));
    expect(roBulk.isError).toBeUndefined();
    const roSc = roBulk.structuredContent as { resumed: number; resumed_run_ids: string[] };
    expect(roSc.resumed).toBe(1);
    await delegator.getRun(roSc.resumed_run_ids[0]!, { waitSec: 5 });
    expect(agy.runs[0]!).toContain("plan");

    // Successor chain A -> B -> C skips A.
    const chainRes = asCall(await followUp({ resume_run_ids: ["run_chain_a"] }));
    const chainSc = chainRes.structuredContent as { resumed: number; skipped: number };
    expect(chainSc.resumed).toBe(0);
    expect(chainSc.skipped).toBe(1);

    // Deleted prompt_file rejected in dry_run preview.
    const missPreview = asCall(
      await followUp({ resume_run_ids: ["run_missing_pf"], dry_run: true }),
    );
    const missSc = missPreview.structuredContent as { would_resume: number; skipped: number };
    expect(missSc.would_resume).toBe(0);
    expect(missSc.skipped).toBe(1);

    // Concurrent bulk recovery on same paused read run dispatches at most ONE successor.
    const [b1, b2] = await Promise.all([
      followUp({ resume_run_ids: ["run_concurrent_p"] }),
      followUp({ resume_run_ids: ["run_concurrent_p"] }),
    ]);
    const totalResumed =
      (asCall(b1).structuredContent as { resumed: number }).resumed +
      (asCall(b2).structuredContent as { resumed: number }).resumed;
    expect(totalResumed).toBe(1);

    // Explicit write_scope: "workspace" without write_paths overrides inherited spec.writePaths.
    const wsRes = asCall(
      await followUp({ resume_run_id: "run_w_scope", write: true, write_scope: "workspace" }),
    );
    expect(wsRes.isError).toBeUndefined();

    // renderBulkResumeResult chunks >32 IDs into <=32-ID get_run calls.
    const ids = Array.from({ length: 35 }, (_, i) => `run_batch_${i + 1}`);
    const rendered = renderBulkResumeResult(
      {
        dryRun: false,
        mode: "checkpoint",
        total: 35,
        resumed: 35,
        wouldResume: 0,
        skipped: 0,
        failed: 0,
        resumedRunIds: ids,
        items: [],
      },
      "nonce123",
    );
    const getRunCalls = [...rendered.matchAll(/get_run\(run_ids=\[([^\]]+)\]/g)];
    expect(getRunCalls.length).toBe(2);
    expect(getRunCalls[0]![1]!.split(",").length).toBe(32);
    expect(getRunCalls[1]![1]!.split(",").length).toBe(3);

    // hooks/store.js attaches follow_up checkpoint resume to live delegate successor by clientRef.
    const hookTasks = buildTasks({
      snapshot: {
        server: { features: ["client_ref"] },
        activeRuns: [
          {
            runId: "run_cp_succ",
            tool: "delegate",
            mode: "plan",
            state: "running",
            clientRef: "tu-cp-1",
            startedAt: 1000,
          },
        ],
        recentRuns: [],
      },
      snapshotAt: 2000,
      activeCalls: {
        "tu-cp-1": {
          toolUseId: "tu-cp-1",
          tool: "follow_up",
          clientRef: "tu-cp-1",
          startedAt: 950,
        },
      },
      completedCalls: {},
    });
    expect(hookTasks.active).toHaveLength(1);
    expect(hookTasks.active[0]?.id).toBe("run_cp_succ");
    expect(hookTasks.active[0]?.toolUseId).toBe("tu-cp-1");
  });
});
