import { describe, expect, it } from "vitest";
import { renderCancelResult } from "../src/render.js";
import { RunManager } from "../src/run-manager.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";

function record(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_x",
    pid: 424242,
    state: "running",
    tool: "delegate",
    lane: "write",
    priority: "normal",
    cwd: "/repo",
    timeoutSec: 600,
    enqueuedAt: 1,
    ...over,
  };
}

describe("cancel_run on a run this process does not execute", () => {
  it("says another process owns a live run instead of calling it finished", async () => {
    const store = new MemoryRunStore();
    store.save(record({ runId: "run_other", state: "running" }));
    store.save(record({ runId: "run_done", state: "completed" }));
    const runs = new RunManager(store, true);
    const res = await runs.cancel({ runId: "run_other" });
    expect(res.alreadyFinished).toEqual([]);
    expect(res.otherProcess).toEqual([{ runId: "run_other", state: "running", pid: 424242 }]);
    const text = renderCancelResult(res, "n0nce1");
    expect(text).toContain("run_other is running in another bridge process (pid 424242)");
    expect(text).not.toContain("already finished");

    const done = await runs.cancel({ runId: "run_done" });
    expect(done.alreadyFinished).toEqual([{ runId: "run_done", state: "completed" }]);
    expect(done.otherProcess).toEqual([]);
  });
});
