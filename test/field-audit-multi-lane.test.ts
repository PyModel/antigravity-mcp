import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { canonical } from "../src/egress.js";
import { renderWriteSummaryLines } from "../src/render.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { captureFileManifest, diffFileManifests } from "../src/write-tracker.js";
import { fakeAgy, fixtureGit, makeDelegator, toolNamed, valueOf } from "./support.js";

const tempDirs: string[] = [];
const liveDelegators: Delegator[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;
const textOf = (r: ToolResponse): string => {
  const first = asCall(r).content[0];
  return first && first.type === "text" ? first.text : "";
};

afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function initGitRepoWithWorktrees(): { repo: string; wtA: string; wtB: string } {
  const base = tempDir("agy-i1-");
  const repo = path.join(base, "repo");
  mkdirSync(repo);
  fixtureGit(repo, ["init", "-q"]);
  fixtureGit(repo, ["config", "user.email", "test@example.test"]);
  fixtureGit(repo, ["config", "user.name", "Test"]);
  writeFileSync(path.join(repo, "a.txt"), "init\n");
  fixtureGit(repo, ["add", "."]);
  fixtureGit(repo, ["commit", "-q", "-m", "init"]);
  const wtA = path.join(base, "wt-a");
  const wtB = path.join(base, "wt-b");
  fixtureGit(repo, ["worktree", "add", "-q", "-b", "lane-a", wtA]);
  fixtureGit(repo, ["worktree", "add", "-q", "-b", "lane-b", wtB]);
  return { repo, wtA, wtB };
}

describe("I1: write-lock visibility and per-lane scratch_dir worktree parallelism", () => {
  it("reports the exact write-lock path and holder run_id at dispatch, in get_run, and in agy_status", async () => {
    const repo = tempDir("agy-i1-lock-");
    fixtureGit(repo, ["init", "-q"]);
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstRunning = new Promise<void>((r) => (firstStarted = r));
    const holdFirst = new Promise<void>((r) => (releaseFirst = r));

    let calls = 0;
    const agy = fakeAgy(() => {
      if (calls++ === 0) {
        firstStarted();
        return { answer: "first done", hold: holdFirst };
      }
      return { answer: "second done" };
    });

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      cfg: { maxConcurrency: 6, maxWriteConcurrency: 5 },
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    const firstRes = textOf(
      await delegate({ prompt: "lane 1", cwd: repo, write: true, background: true }),
    );
    const firstId = /run:\s*(run_\S+)/.exec(firstRes)![1]!;
    await firstRunning;

    const secondRes = textOf(
      await delegate({ prompt: "lane 2", cwd: repo, write: true, background: true }),
    );
    const secondId = /run:\s*(run_\S+)/.exec(secondRes)![1]!;

    const canonRepo = canonical(repo);
    // Dispatch immediately warns why it is queued despite 5 write slots.
    expect(secondRes).toContain(`blocked by write lock on ${canonRepo}`);
    expect(secondRes).toContain(`held by ${firstId}`);

    // get_run also exposes the exact blocker.
    const secondGet = textOf(await getRun({ run_id: secondId }));
    expect(secondGet).toContain(`blocked by write lock on ${canonRepo}`);
    expect(secondGet).toContain(`held by ${firstId}`);

    // agy_status lists the blocker for the queued run.
    const statusTxt = textOf(await status({ detail: "full" }));
    expect(statusTxt).toContain(`blocked by write lock on ${canonRepo}`);
    expect(statusTxt).toContain(`held by ${firstId}`);

    releaseFirst();
    const settled = textOf(await getRun({ run_id: secondId, wait_sec: 5 }));
    expect(settled).toContain("state: completed");
  });

  it("runs separate git worktrees in parallel even when each has its own scratch_dir under the main repo", async () => {
    const { repo, wtA, wtB } = initGitRepoWithWorktrees();
    const scratchA = path.join(repo, ".scratch", "lane-a");
    const scratchB = path.join(repo, ".scratch", "lane-b");
    mkdirSync(scratchA, { recursive: true });
    mkdirSync(scratchB, { recursive: true });

    let active = 0;
    let peak = 0;
    let bothHit!: () => void;
    const both = new Promise<void>((r) => (bothHit = r));

    const agy = fakeAgy(() => {
      active++;
      peak = Math.max(peak, active);
      if (active >= 2) bothHit();
      return {
        answer: "ok",
        hold: Promise.race([both, new Promise<void>((r) => setTimeout(r, 150))]).finally(() => {
          active--;
        }),
      };
    });

    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 4, maxWriteConcurrency: 4 },
    });
    liveDelegators.push(delegator);

    await Promise.all([
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "work A" },
        cwd: wtA,
        writableDirs: [scratchA],
        write: true,
        timeoutSec: 60,
      }),
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "work B" },
        cwd: wtB,
        writableDirs: [scratchB],
        write: true,
        timeoutSec: 60,
      }),
    ]);

    expect(peak).toBe(2);
  });

  it("keeps separate git worktrees parallel even under unconfined writeScope=workspace with per-lane scratch_dir", async () => {
    const { repo, wtA, wtB } = initGitRepoWithWorktrees();
    const scratchA = path.join(repo, ".scratch", "ws-a");
    const scratchB = path.join(repo, ".scratch", "ws-b");
    mkdirSync(scratchA, { recursive: true });
    mkdirSync(scratchB, { recursive: true });

    let active = 0;
    let peak = 0;
    let bothHit!: () => void;
    const both = new Promise<void>((r) => (bothHit = r));

    const agy = fakeAgy(() => {
      active++;
      peak = Math.max(peak, active);
      if (active >= 2) bothHit();
      return {
        answer: "ok",
        hold: Promise.race([both, new Promise<void>((r) => setTimeout(r, 150))]).finally(() => {
          active--;
        }),
      };
    });

    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 4, maxWriteConcurrency: 4, writeConfinement: "workspace" },
    });
    liveDelegators.push(delegator);

    await Promise.all([
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "work A" },
        cwd: wtA,
        writableDirs: [scratchA],
        write: true,
        writeScope: "workspace",
        timeoutSec: 60,
      }),
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "work B" },
        cwd: wtB,
        writableDirs: [scratchB],
        write: true,
        writeScope: "workspace",
        timeoutSec: 60,
      }),
    ]);

    expect(peak).toBe(2);
  });
});

function promptOf(args: string[]): string {
  const flag = args.find((a) => a.startsWith("--print="));
  return flag ? flag.slice("--print=".length) : (valueOf(args, "-p") ?? "");
}

describe("I3/E4: queued steer folding and explicit dropped steer reporting", () => {
  it("folds steers queued before turn 1 directly into turn 1 prompt without a second turn", async () => {
    let releaseBlocker!: () => void;
    const blockerHold = new Promise<void>((r) => (releaseBlocker = r));
    const agy = fakeAgy((args) =>
      promptOf(args).includes("blocker")
        ? { answer: "blocker done", hold: blockerHold }
        : { answer: "steered turn 1 answer" },
    );
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 1 },
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    await delegate({ prompt: "blocker", cwd: "/repo", background: true });
    const queuedOut = textOf(
      await delegate({ prompt: "main task", cwd: "/repo", background: true }),
    );
    const runId = /run:\s*(run_\S+)/.exec(queuedOut)![1]!;

    const steerReply = textOf(await steer({ run_id: runId, message: "Also enforce TestOffline" }));
    expect(steerReply).toContain("folded into turn 1");

    releaseBlocker();
    const done = textOf(await getRun({ run_id: runId, wait_sec: 5 }));
    expect(done).toContain("state: completed");
    expect(done).toContain("steering: 1 delivered");

    const ownRuns = agy.runs.filter((r) => !promptOf(r).includes("blocker"));
    expect(ownRuns).toHaveLength(1);
    expect(promptOf(ownRuns[0]!)).toContain("Also enforce TestOffline");
    const rec = (await delegator.getRun(runId)).record;
    expect(rec.steering?.[0]).toMatchObject({ status: "delivered", afterTurn: 0 });
  });

  it("surfaces scrubbed undelivered steer text and structuredContent.steering when a run times out", async () => {
    let started!: () => void;
    const isStarted = new Promise<void>((r) => (started = r));
    const agy = fakeAgy(() => {
      started();
      return { neverExit: true, stdout: "", answer: "" };
    });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { defaultTimeoutSec: 0.05 },
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const startOut = textOf(
      await delegate({ prompt: "long task", cwd: "/repo", background: true }),
    );
    const runId = /run:\s*(run_\S+)/.exec(startOut)![1]!;
    await isStarted;
    const fakeKey = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    await steer({ run_id: runId, message: `Switch branch and avoid key ${fakeKey}` });

    const res = asCall(await getRun({ run_id: runId, wait_sec: 5 }));
    const txt = textOf(res);
    expect(txt).toContain("state: timed_out");
    expect(txt).toContain("STEERING NOT APPLIED");
    expect(txt).toContain("undelivered steer #1");
    expect(txt).toContain("Switch branch");
    expect(txt).not.toContain("abcdefghijklmnopqrstuvwxyz");
    const structured = res.structuredContent as { steering?: { status: string; text: string }[] };
    expect(structured?.steering?.[0]).toMatchObject({ status: "dropped" });
    expect(structured?.steering?.[0]?.text).toContain("Switch branch");
    expect(structured?.steering?.[0]?.text).not.toContain("abcdefghijklmnopqrstuvwxyz");
  });

  it("reports dropped steer text on synchronous tool failure", async () => {
    let started!: () => void;
    let release!: () => void;
    const isStarted = new Promise<void>((r) => (started = r));
    const hold = new Promise<void>((r) => (release = r));
    const agy = fakeAgy(() => {
      started();
      return { envelope: { status: "ERROR", error: "upstream boom" }, exitCode: 3, hold };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const pending = delegate({ prompt: "sync task", cwd: "/repo" });
    await isStarted;
    const runId = delegator.activeRuns()[0]!.runId;
    delegator.steerRun(runId, "Please include unit tests");
    release();

    const res = asCall(await pending);
    const txt = textOf(res);
    expect(res.isError).toBe(true);
    expect(txt).toContain("STEERING NOT APPLIED");
    expect(txt).toContain("Please include unit tests");
    const structured = res.structuredContent as { steering?: { status: string; text: string }[] };
    expect(structured?.steering?.[0]).toMatchObject({
      status: "dropped",
      text: "Please include unit tests",
    });
  });
});

describe("I4/E7: git-aware write tracking and scratch_dir noise exclusion", () => {
  it("captures edited tracked files even when a gitignored directory exceeds the file scan cap", async () => {
    const repo = tempDir("agy-i4-cap-");
    fixtureGit(repo, ["init", "-q"]);
    fixtureGit(repo, ["config", "user.email", "test@example.test"]);
    fixtureGit(repo, ["config", "user.name", "Test"]);
    writeFileSync(path.join(repo, ".gitignore"), "00_cache/\n");
    mkdirSync(path.join(repo, "00_cache"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      writeFileSync(path.join(repo, "00_cache", `blob-${String(i).padStart(2, "0")}.bin`), `v${i}`);
    }
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "before a\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "before b\n");
    fixtureGit(repo, ["add", ".gitignore", "src/a.ts", "src/b.ts"]);
    fixtureGit(repo, ["commit", "-q", "-m", "init"]);

    const before = await captureFileManifest([repo], { maxFiles: 15 });
    writeFileSync(path.join(repo, "src", "a.ts"), "after a\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "after b\n");
    writeFileSync(path.join(repo, "src", "c.ts"), "new file c\n");
    const after = await captureFileManifest([repo], { previous: before, maxFiles: 15 });

    const summary = await diffFileManifests(before, after, { cwd: repo });
    const changed = summary.changedFiles.map((f) => f.path);
    expect(changed).toContain(path.join("src", "a.ts"));
    expect(changed).toContain(path.join("src", "b.ts"));
    expect(changed).toContain(path.join("src", "c.ts"));
    expect(summary.totalChanged).toBe(3);
    const rendered = renderWriteSummaryLines(summary).join("\n");
    expect(rendered).toContain("git tracked/untracked files captured");
  });

  it("excludes scratch_dir writes inside cwd from writeSummary changedFiles unless listed in write_paths", async () => {
    const repo = tempDir("agy-i4-scratch-");
    fixtureGit(repo, ["init", "-q"]);
    mkdirSync(path.join(repo, "src"), { recursive: true });
    const scratch = path.join(repo, ".scratch", "lane-1");
    mkdirSync(scratch, { recursive: true });
    writeFileSync(path.join(repo, "src", "app.ts"), "v1\n");

    const agy = fakeAgy(() => {
      writeFileSync(path.join(repo, "src", "app.ts"), "v2\n");
      writeFileSync(path.join(scratch, "gate.log"), "noisy scratch log\n");
      return { answer: "edited app" };
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const res = await delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "edit app" },
      cwd: repo,
      writableDirs: [scratch],
      write: true,
      timeoutSec: 60,
    });
    const paths = (res.writeSummary?.changedFiles ?? []).map((f) => f.path);
    expect(paths).toEqual([path.join("src", "app.ts")]);
  });
});
