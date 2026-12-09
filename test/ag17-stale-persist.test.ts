// AG-17: a run left queued or running by a crashed server must become a terminal
// `interrupted` record on disk, with `finishedAt`, once any server reads it.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileRunStore, type RunRecord } from "../src/run-store.js";
import { reapStaleChildren } from "../src/stale-reaper.js";

const DEAD_PID = 999_999_999;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function storeDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "agy-ag17-"));
  dirs.push(d);
  return d;
}

function orphan(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_ag17_0001",
    pid: DEAD_PID,
    bootId: "crashed-server",
    state: "running",
    tool: "delegate",
    lane: "write",
    priority: "normal",
    cwd: "/repo",
    timeoutSec: 600,
    enqueuedAt: Date.now() - 60_000,
    ...over,
  };
}

const onDisk = (dir: string, runId: string): RunRecord =>
  JSON.parse(readFileSync(path.join(dir, `${runId}.json`), "utf8")) as RunRecord;

describe("AG-17: crash-interrupted runs are persisted terminal on disk", () => {
  it("startup recovery writes queued and running orphans back as interrupted with finishedAt", () => {
    const dir = storeDir();
    const store = new FileRunStore(dir);
    const enqueuedAt = Date.now() - 60_000;
    store.save(orphan({ runId: "run_ag17_queued", state: "queued", enqueuedAt }));
    store.save(
      orphan({
        runId: "run_ag17_running",
        enqueuedAt,
        startedAt: enqueuedAt + 1_000,
        childPid: DEAD_PID - 1,
        childPgid: DEAD_PID - 1,
        childLogPath: "/tmp/antigravity-mcp-x/run.log",
      }),
    );

    // What createServerRuntime runs on boot.
    reapStaleChildren(new FileRunStore(dir), { isAlive: () => false });

    for (const runId of ["run_ag17_queued", "run_ag17_running"]) {
      const rec = onDisk(dir, runId);
      expect(rec.state).toBe("interrupted");
      expect(rec.finishedReason).toBe("server_exited");
      expect(typeof rec.finishedAt).toBe("number");
      expect(rec.finishedAt!).toBeGreaterThanOrEqual(rec.startedAt ?? rec.enqueuedAt);
    }
    expect(onDisk(dir, "run_ag17_running").childPid).toBeUndefined();
  });

  it("a read heals the record on disk once, so finishedAt stays stable across reads", async () => {
    const dir = storeDir();
    new FileRunStore(dir).save(orphan({ runId: "run_ag17_read", state: "queued" }));

    const reader = new FileRunStore(dir);
    const first = reader.get("run_ag17_read")!;
    expect(first.state).toBe("interrupted");
    expect(typeof first.finishedAt).toBe("number");
    expect(onDisk(dir, "run_ag17_read")).toMatchObject({
      state: "interrupted",
      finishedAt: first.finishedAt,
    });

    await new Promise((r) => setTimeout(r, 5));
    expect(new FileRunStore(dir).get("run_ag17_read")!.finishedAt).toBe(first.finishedAt);
    expect(
      new FileRunStore(dir).list(10).find((r) => r.runId === "run_ag17_read")!.finishedAt,
    ).toBe(first.finishedAt);
  });

  it("a record whose owner is alive is never rewritten", () => {
    const dir = storeDir();
    const live = orphan({ runId: "run_ag17_live", pid: process.pid, bootId: undefined });
    const store = new FileRunStore(dir, { bootId: "this-server" });
    store.save({ ...live, bootId: "this-server" });
    const before = readFileSync(path.join(dir, "run_ag17_live.json"), "utf8");
    expect(store.get("run_ag17_live")!.state).toBe("running");
    store.list(10);
    expect(readFileSync(path.join(dir, "run_ag17_live.json"), "utf8")).toBe(before);
  });
});
