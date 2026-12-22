// AG-24: write lanes in separate worktrees must not serialize just because they read
// shared material (`reference_dirs`), and a caller can ask for a second writer on a
// busy worktree to be refused at dispatch (`on_write_conflict: "refuse"`).
import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Admission, WriteConflictError } from "../src/concurrency.js";
import type { Delegator } from "../src/delegation.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed, valuesOf } from "./support.js";

const live: Delegator[] = [];
const dirs: string[] = [];
const releases: Array<() => void> = [];
afterEach(() => {
  for (const r of releases.splice(0)) r();
  for (const d of live.splice(0)) d.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Two independent lanes plus a shared git repo holding briefs. */
function layout() {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag24-")));
  dirs.push(root);
  const laneA = path.join(root, "lane-a");
  const laneB = path.join(root, "lane-b");
  const shared = path.join(root, "shared");
  for (const d of [laneA, laneB, path.join(shared, "briefs")]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(shared, "briefs", "lane.md"), "brief\n");
  execFileSync("git", ["init", "-q", shared]);
  return { root, laneA, laneB, briefs: path.join(shared, "briefs") };
}

/** Every agy run stays open until the test ends. */
function holdingAgy() {
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  releases.push(release);
  return fakeAgy({ answer: "ok", hold });
}

function tools(agy: ReturnType<typeof fakeAgy>, cfg: Record<string, unknown> = {}) {
  const store = new MemoryRunStore();
  const made = makeDelegator({ spawn: agy.spawn, runStore: store, cfg });
  live.push(made.delegator);
  return {
    store,
    delegate: createToolHandler(toolNamed("delegate"), made.cfg, made.delegator),
    getRun: createToolHandler(toolNamed("get_run"), made.cfg, made.delegator),
  };
}

describe("AG-24a: reference_dirs are context, not write-lock roots", () => {
  it("two write lanes reading the same shared repo run in parallel", async () => {
    const { laneA, laneB, briefs } = layout();
    const agy = holdingAgy();
    const { delegate } = tools(agy);
    for (const cwd of [laneA, laneB]) {
      const res = await delegate({
        prompt: "do the lane",
        cwd,
        write: true,
        background: true,
        reference_dirs: [briefs],
      });
      expect(asCall(res).isError).toBeUndefined();
    }
    await expect.poll(() => agy.runs.length, { timeout: 5_000 }).toBe(2);
    for (const run of agy.runs) expect(valuesOf(run, "--add-dir")).toContain(briefs);
  });

  it("`dirs` keep their writable meaning and still serialize on the shared repo", async () => {
    const { laneA, laneB, briefs } = layout();
    const agy = holdingAgy();
    const { delegate, getRun } = tools(agy);
    await delegate({ prompt: "a", cwd: laneA, write: true, background: true, dirs: [briefs] });
    const second = textOf(
      await delegate({ prompt: "b", cwd: laneB, write: true, background: true, dirs: [briefs] }),
    );
    await expect.poll(() => agy.runs.length, { timeout: 5_000 }).toBe(1);
    await tick(100);
    expect(agy.runs.length).toBe(1);
    expect(textOf(await getRun({ run_id: runIdOf(second)! }))).toMatch(/blocked by write lock/);
  });

  it("reference_dirs are checked against AGY_ALLOWED_ROOTS before anything spawns", async () => {
    const { laneA, briefs } = layout();
    const agy = holdingAgy();
    const { delegate } = tools(agy, { allowedRoots: [laneA] });
    const res = await delegate({ prompt: "x", cwd: laneA, write: true, reference_dirs: [briefs] });
    expect(asCall(res).isError).toBe(true);
    expect(agy.runs.length).toBe(0);
  });

  it("a read-only run gets reference_dirs as workspace roots", async () => {
    const { laneA, briefs } = layout();
    const agy = fakeAgy({ answer: "read it" });
    const { delegate } = tools(agy);
    const res = await delegate({ prompt: "read", cwd: laneA, reference_dirs: [briefs] });
    expect(asCall(res).isError).toBeUndefined();
    expect(valuesOf(agy.runs[0]!, "--add-dir")).toContain(briefs);
  });
});

describe("AG-24b: on_write_conflict", () => {
  it('"refuse" fails a second writer on a busy worktree at dispatch, naming the holder', async () => {
    const { laneA } = layout();
    const agy = holdingAgy();
    const { delegate } = tools(agy);
    const first = textOf(
      await delegate({ prompt: "first", cwd: laneA, write: true, background: true }),
    );
    const holder = runIdOf(first)!;
    await expect.poll(() => agy.runs.length, { timeout: 5_000 }).toBe(1);

    const refused = await delegate({
      prompt: "second",
      cwd: laneA,
      write: true,
      background: true,
      on_write_conflict: "refuse",
    });
    expect(asCall(refused).isError).toBe(true);
    const msg = textOf(refused);
    expect(msg).toMatch(/write lock/i);
    expect(msg).toContain(holder);
    await tick(50);
    expect(agy.runs.length).toBe(1);
  });

  it('the default ("queue") still parks the second writer', async () => {
    const { laneA } = layout();
    const agy = holdingAgy();
    const { delegate, getRun } = tools(agy);
    await delegate({ prompt: "first", cwd: laneA, write: true, background: true });
    const second = textOf(
      await delegate({ prompt: "second", cwd: laneA, write: true, background: true }),
    );
    await expect.poll(() => agy.runs.length, { timeout: 5_000 }).toBe(1);
    await tick(50);
    expect(agy.runs.length).toBe(1);
    expect(textOf(await getRun({ run_id: runIdOf(second)! }))).toMatch(/state: queued/);
  });

  it('"refuse" starts normally when the worktree is free', async () => {
    const { laneA } = layout();
    const agy = fakeAgy({ answer: "done" });
    const { delegate } = tools(agy);
    const res = await delegate({
      prompt: "solo",
      cwd: laneA,
      write: true,
      on_write_conflict: "refuse",
    });
    expect(asCall(res).isError).toBeUndefined();
    expect(agy.runs.length).toBe(1);
  });

  it("two refuse-mode writers admitted in the same tick: the lock refuses the second", async () => {
    const admission = new Admission(4);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const opts = { lane: "write" as const, writeLockKeys: ["/repo"], refuseOnWriteConflict: true };
    const first = admission.run(undefined, () => held, { ...opts, id: "run_first" });
    const second = admission.run(undefined, async () => "started", { ...opts, id: "run_second" });
    await expect(second).rejects.toBeInstanceOf(WriteConflictError);
    await expect(second).rejects.toMatchObject({ finishedReason: "not_started" });
    await expect(second).rejects.toThrow(/run_first/);
    release();
    await first;
  });
});
