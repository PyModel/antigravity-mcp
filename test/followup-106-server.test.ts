// PR #106 review: how the delegate tools answer a replayed (idempotency_key) run.
import { afterEach, describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { Delegator } from "../src/delegation.js";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createServerRuntime, createToolHandler, type ToolResponse } from "../src/server.js";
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

  it("waits for a delegate_many parent another server runs", async () => {
    const store = new MemoryRunStore();
    const rec = {
      ...foreignRunning("k-foreign-many"),
      runId: "run_foreign00011",
      tool: "delegate_many",
      fanoutParent: true,
      fanout: { total: 1, completed: 0, answered: 0, legs: [{ label: "a", state: "running" }] },
    } as RunRecord;
    store.save(rec);
    const agy = fakeAgy({ answer: "fresh answer" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const handler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    setTimeout(
      () =>
        store.save({
          ...rec,
          state: "completed",
          finishedAt: Date.now(),
          output: "their fan-out answer",
          fanout: {
            total: 1,
            completed: 1,
            answered: 1,
            legs: [{ label: "a", state: "completed" }],
          },
        } as RunRecord),
      150,
    );
    const res = (await handler({
      prompt: "do it",
      models: ["gemini-3.8-flash-high"],
      idempotency_key: "k-foreign-many",
      wait_sec: 10,
    })) as CallToolResult;
    expect(textOf(res)).toContain("their fan-out answer");
    expect(textOf(res)).not.toContain("get_run");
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

describe("C15: the bridge reports the caller's client_ref on its run", () => {
  for (const name of ["delegate", "delegate_many"] as const) {
    it(`tags a live ${name} run with the client_ref its call sent`, async () => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const agy = fakeAgy({ answer: "ok", hold });
      const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
      live.push(delegator);
      const handler = createToolHandler(toolNamed(name), cfg, delegator);
      const res = handler({
        prompt: "do it",
        client_ref: "toolu_abc123",
        ...(name === "delegate_many" ? { models: ["gemini-3.8-flash-high"] } : {}),
      });
      await expect.poll(() => delegator.activeRuns().length).toBeGreaterThan(0);
      expect(delegator.activeRuns().map((r) => r.clientRef)).toContain("toolu_abc123");
      release();
      await res;
    });
  }

  it("R6: refuses a client_ref that redaction would rewrite", async () => {
    const { cfg, delegator } = makeDelegator({ spawn: fakeAgy({ answer: "ok" }).spawn });
    live.push(delegator);
    const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    // Token-shaped, built at run time so no fixture looks like a credential.
    const tokenShaped = ["ghp", "_", "a".repeat(36)].join("");
    const res = (await handler({ prompt: "do it", client_ref: tokenShaped })) as CallToolResult;
    expect(res.isError).toBe(true);
  });

  it("R5: a cancelled write-lock probe leaves no live run behind", async () => {
    const bin = mkdtempSync(path.join(tmpdir(), "agy-fu-hang-"));
    writeFileSync(path.join(bin, "git"), "#!/bin/sh\nsleep 5\n");
    chmodSync(path.join(bin, "git"), 0o755);
    const old = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${old ?? ""}`;
    const agy = fakeAgy({ answer: "ok" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, cfg: { writeLock: "repo" } });
    live.push(delegator);
    const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    try {
      await handler({ prompt: "edit it", write: true, cwd: bin }, { signal: ac.signal } as never);
      expect(delegator.activeRuns()).toHaveLength(0);
      expect(agy.runs).toHaveLength(0);
    } finally {
      process.env.PATH = old;
      rmSync(bin, { recursive: true, force: true });
    }
  }, 20_000);

  it("refuses a client_ref that is not a plain token", async () => {
    const { cfg, delegator } = makeDelegator({ spawn: fakeAgy({ answer: "ok" }).spawn });
    live.push(delegator);
    const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = (await handler({ prompt: "do it", client_ref: "has space" })) as CallToolResult;
    expect(res.isError).toBe(true);
  });

  it("says so in agy_status, and an argument the bridge does not know is dropped unread", async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "agy-fu-ref-"));
    const runtime = createServerRuntime({
      AGY_PATH: "/nonexistent-agy",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_UPDATE_CHECK: "off",
      XDG_CACHE_HOME: path.join(tmp, "cache"),
      XDG_CONFIG_HOME: path.join(tmp, "config"),
    });
    const server = runtime.createMcpServer("legacy");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client(
      { name: "ref-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    await client.connect(ct);
    try {
      const status = (await client.callTool({
        name: "agy_status",
        arguments: {},
      })) as CallToolResult;
      const features = (status.structuredContent as { server?: { features?: string[] } })?.server
        ?.features;
      expect(features).toContain("client_ref");
      // What an older bridge does with the monitor's client_ref: the same SDK
      // drops a key its schema lacks instead of refusing the call.
      const unknown = (await client.callTool({
        name: "list_runs",
        arguments: { not_a_real_argument: "toolu_abc" },
      })) as CallToolResult;
      expect(textOf(unknown)).not.toMatch(/invalid|unrecognized/i);
    } finally {
      await client.close();
      runtime.shutdown();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
