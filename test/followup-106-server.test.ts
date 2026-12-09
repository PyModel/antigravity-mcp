// PR #106 review: how the delegate tools answer a replayed (idempotency_key) run.
import { afterEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { Delegator } from "../src/delegation.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

function savedRun(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_replay000001",
    pid: process.pid,
    state: "completed",
    tool: "delegate",
    lane: "read",
    priority: "normal",
    cwd: process.cwd(),
    timeoutSec: 60,
    enqueuedAt: Date.now() - 5000,
    finishedAt: Date.now() - 1000,
    output: "saved answer",
    ...over,
  } as RunRecord;
}

function handlerOver(store: MemoryRunStore) {
  const agy = fakeAgy({ answer: "fresh answer" });
  const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
  live.push(delegator);
  return { agy, handler: createToolHandler(toolNamed("delegate"), cfg, delegator) };
}

const textOf = (res: ToolResponse): string => {
  const first = (res as CallToolResult).content[0];
  return first && first.type === "text" ? first.text : "";
};

describe("C13: a replayed run that did not succeed answers as an error", () => {
  for (const state of ["interrupted", "failed", "timed_out"] as const) {
    it(`replays a ${state} run as an error, without running agy`, async () => {
      const store = new MemoryRunStore();
      store.save(savedRun({ state, idempotencyKey: `k-${state}`, error: "it stopped" }));
      const { agy, handler } = handlerOver(store);
      const res = (await handler({
        prompt: "do it",
        idempotency_key: `k-${state}`,
      })) as CallToolResult;
      expect(res.isError).toBe(true);
      expect(agy.runs).toHaveLength(0);
    });
  }

  it("replays a completed run as a success", async () => {
    const store = new MemoryRunStore();
    store.save(savedRun({ idempotencyKey: "k-ok" }));
    const { handler } = handlerOver(store);
    const res = (await handler({ prompt: "do it", idempotency_key: "k-ok" })) as CallToolResult;
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("saved answer");
  });
});

describe("C24: a replayed run another server still runs", () => {
  // The parent process stands in for another live server sharing the run store.
  function foreignRunning(key: string): RunRecord {
    const rec = savedRun({
      runId: "run_foreign00010",
      pid: process.ppid,
      state: "running",
      idempotencyKey: key,
    });
    delete (rec as Partial<RunRecord>).finishedAt;
    delete (rec as Partial<RunRecord>).output;
    return rec;
  }

  it("waits for it in the foreground and answers with its result", async () => {
    const store = new MemoryRunStore();
    const rec = foreignRunning("k-foreign");
    store.save(rec);
    const { agy, handler } = handlerOver(store);
    setTimeout(
      () =>
        store.save({ ...rec, state: "completed", finishedAt: Date.now(), output: "their answer" }),
      150,
    );
    const res = (await handler({
      prompt: "do it",
      idempotency_key: "k-foreign",
      wait_sec: 10,
    })) as CallToolResult;
    expect(textOf(res)).toContain("their answer");
    expect(agy.runs).toHaveLength(0);
  }, 20_000);

  it("detaches with the run id when the wait ends first", async () => {
    const store = new MemoryRunStore();
    store.save(foreignRunning("k-foreign-2"));
    const { handler } = handlerOver(store);
    const res = (await handler({
      prompt: "do it",
      idempotency_key: "k-foreign-2",
      wait_sec: 1,
    })) as CallToolResult;
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("run_foreign00010");
    expect(textOf(res)).toContain("get_run");
  }, 20_000);
});
