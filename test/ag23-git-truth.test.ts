// AG-23: write-tracking captures git truth (HEAD before/after, branch, commits,
// git diff --stat, git status --porcelain) and surfaces write summaries on
// cancel_run and server shutdown.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, makeDelegator, toolNamed } from "./support.js";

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
const SECRET = "ghp_1234567890abcdefghij1234567890";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function makeTempGitRepo(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag23-git-")));
  dirs.push(dir);
  git(dir, ["init", "-b", "main"]);
  writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
  git(dir, ["add", "app.ts"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

describe("AG-23: git truth in WriteSummary and cancel/shutdown summaries", () => {
  it("captures pre/post HEAD, commits, git diff --stat, and porcelain, scrubbing commit subjects", async () => {
    const dir = makeTempGitRepo();
    const beforeHead = git(dir, ["rev-parse", "HEAD"]);

    const agy = fakeAgy(() => {
      // Simulate a write run that makes one commit and leaves one dirty tracked edit + untracked file.
      writeFileSync(path.join(dir, "app.ts"), "export const v = 2;\nexport const extra = true;\n");
      git(dir, ["add", "app.ts"]);
      git(dir, ["commit", "-m", `feat: add extra token=${SECRET}`]);
      writeFileSync(path.join(dir, "app.ts"), "export const v = 3;\nexport const extra = true;\n");
      writeFileSync(path.join(dir, "untracked.txt"), "scratch note\n");
      return {
        envelope: { status: "SUCCESS", response: "implemented feature", num_turns: 1 },
        exitCode: 0,
      };
    });

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const res = await delegate({ prompt: "edit app", cwd: dir, write: true });
    expect(asCall(res).isError).toBeUndefined();
    const txt = textOf(res);
    const afterHead = git(dir, ["rev-parse", "HEAD"]);

    expect(txt).toContain(
      `git truth: HEAD ${beforeHead.slice(0, 12)} -> ${afterHead.slice(0, 12)}`,
    );
    expect(txt).toContain("branch: main");
    expect(txt).toContain("1 commit(s)");
    expect(txt).toContain("git diff --stat:");
    expect(txt).toContain("app.ts");
    expect(txt).toContain("git status --porcelain");
    expect(txt).toContain("?? untracked.txt");
    expect(txt).not.toContain(SECRET);

    const rec = store.list(5)[0]!;
    expect(rec.writeSummary?.git?.beforeHead).toBe(beforeHead);
    expect(rec.writeSummary?.git?.afterHead).toBe(afterHead);
    expect(rec.writeSummary?.git?.commits).toHaveLength(1);
    expect(rec.writeSummary?.git?.commits?.[0]?.subject).toContain("[redacted github token]");
    expect(rec.writeSummary?.git?.commits?.[0]?.subject).not.toContain(SECRET);
    expect(rec.writeSummary?.git?.diffStat).toContain("app.ts");
    expect(rec.writeSummary?.git?.porcelain?.some((l) => l.includes("untracked.txt"))).toBe(true);
  });

  it("surfaces collected writeSummary and git diff stat directly in cancel_run", async () => {
    const dir = makeTempGitRepo();
    let resolveSpawned!: () => void;
    const spawned = new Promise<void>((r) => {
      resolveSpawned = r;
    });

    const spawn: SpawnAgy = () => {
      // Modify a tracked file while the write run is executing.
      writeFileSync(path.join(dir, "app.ts"), "export const v = 99;\n");
      resolveSpawned();
      let resolveWait!: (r: { code: number | null }) => void;
      const waitPromise = new Promise<{ code: number | null }>((r) => {
        resolveWait = r;
      });
      const proc: AgyProcess = {
        pid: 6262,
        stdout: () => "",
        stderr: () => "",
        wait: () => waitPromise,
        kill: () => resolveWait({ code: 143 }),
      };
      return proc;
    };

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);

    const dispatched = await delegate({
      prompt: "long edit",
      cwd: dir,
      write: true,
      background: true,
    });
    const runId = runIdOf(textOf(dispatched))!;
    await spawned;

    const cancelled = await cancel({ run_id: runId });
    const txt = textOf(cancelled);
    expect(txt).toContain(runId);
    expect(txt).toContain("1 file(s) changed");
    expect(txt).toContain("git truth: HEAD");
    expect(txt).toContain("git diff --stat:");
    expect(txt).toContain("app.ts");
  });

  it("persists post-abort writeSummary when shutdown() cancels an active write run", async () => {
    const dir = makeTempGitRepo();
    let resolveSpawned!: () => void;
    const spawned = new Promise<void>((r) => {
      resolveSpawned = r;
    });

    const spawn: SpawnAgy = () => {
      writeFileSync(path.join(dir, "app.ts"), "export const v = 42;\n");
      resolveSpawned();
      let resolveWait!: (r: { code: number | null }) => void;
      const waitPromise = new Promise<{ code: number | null }>((r) => {
        resolveWait = r;
      });
      return {
        pid: 6363,
        stdout: () => "",
        stderr: () => "",
        wait: () => waitPromise,
        kill: () => resolveWait({ code: 143 }),
      };
    };

    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const dispatched = await delegate({
      prompt: "edit before shutdown",
      cwd: dir,
      write: true,
      background: true,
    });
    const runId = runIdOf(textOf(dispatched))!;
    await spawned;

    delegator.shutdown();

    // Give the async post-abort write-tracking collector a brief moment to settle and persist.
    for (let i = 0; i < 40; i++) {
      if (store.get(runId)?.writeSummary) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const rec = store.get(runId)!;
    expect(rec.state).toBe("cancelled");
    expect(rec.writeSummary?.totalChanged).toBe(1);
    expect(rec.writeSummary?.git?.diffStat).toContain("app.ts");
  });

  it("omits git truth cleanly in a non-git directory", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag23-nongit-")));
    dirs.push(dir);
    const agy = fakeAgy(() => {
      writeFileSync(path.join(dir, "note.txt"), "hello\n");
      return {
        envelope: { status: "SUCCESS", response: "wrote note", num_turns: 1 },
        exitCode: 0,
      };
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const res = await delegate({ prompt: "write note", cwd: dir, write: true });
    expect(asCall(res).isError).toBeUndefined();
    const rec = store.list(5)[0]!;
    expect(rec.writeSummary?.totalChanged).toBe(1);
    expect(rec.writeSummary?.git).toBeUndefined();
  });
});
