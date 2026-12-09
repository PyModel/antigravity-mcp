import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { ModelRegistry } from "../src/models.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler } from "../src/server.js";
import type { Config } from "../src/config.js";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { fakeAgy, FAST_TIMING, fullCaps, LISTING, testConfig, toolNamed } from "./support.js";

type ToolResponse = Awaited<ReturnType<ReturnType<typeof createToolHandler>>>;
const asCall = (res: ToolResponse): CallToolResult => res as CallToolResult;
const textOf = (res: ToolResponse): string => {
  const first = asCall(res).content[0];
  return first && first.type === "text" ? first.text : "";
};

const live: Delegator[] = [];
afterEach(async () => {
  await Promise.all(live.splice(0).map((d) => d.shutdown()));
});

function parent(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_pr102_parent",
    pid: process.pid,
    state: "completed",
    tool: "delegate_many",
    lane: "read",
    priority: "high",
    cwd: process.cwd(),
    timeoutSec: 60,
    enqueuedAt: Date.now() - 5_000,
    startedAt: Date.now() - 4_000,
    finishedAt: Date.now() - 1_000,
    output: "saved fan-out answer",
    fanoutParent: true,
    ...over,
  };
}

function setup(records: RunRecord[], cfgOver: Partial<Config> = {}) {
  const store = new MemoryRunStore();
  for (const r of records) store.save(r);
  const agy = fakeAgy((args) => ({ answer: `fresh ${args.length}` }));
  const cfg: Config = { ...testConfig, askModel: false, warmSessions: false, ...cfgOver };
  const delegator = new Delegator(cfg, new ModelRegistry(async () => LISTING), fullCaps, {
    spawn: agy.spawn,
    timing: FAST_TIMING,
    runStore: store,
    snapshot: async () => ({ method: "none" as const }),
  });
  live.push(delegator);
  const many = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
  return { agy, many };
}

const models = ["gemini-3.8-flash-high", "gemini-3.1-pro-high"];

describe("PR #102 review: fan-out replay", () => {
  it("M5: a leg or single run sharing the key is not replayed as the whole fan-out", async () => {
    const { agy, many } = setup([
      parent({
        runId: "run_pr102_oldleg",
        idempotencyKey: "k-leg",
        tool: "delegate",
        fanoutParent: undefined,
        output: "one leg only",
      }),
    ]);
    const res = asCall(await many({ prompt: "q", models, idempotency_key: "k-leg" }));
    // A record that is not a fan-out parent never stands in for one: fresh legs run.
    expect(agy.runs).toHaveLength(2);
    expect(textOf(res)).not.toContain("one leg only");
  });

  it("M10 + m20: replaying an interrupted parent is an error with strict-mode text", async () => {
    const { agy, many } = setup(
      [parent({ idempotencyKey: "k-int", state: "interrupted", error: "server exited" })],
      { onFailure: "strict" },
    );
    const res = asCall(await many({ prompt: "q", models, idempotency_key: "k-int" }));
    expect(agy.runs).toHaveLength(0);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/strict mode\] Delegation failed/);
  });

  it("m19: a detaching retry of a parent another server still runs gets get_run instructions", async () => {
    const { agy, many } = setup([
      parent({
        idempotencyKey: "k-active",
        pid: process.ppid,
        state: "running",
        finishedAt: undefined,
        output: undefined,
      }),
    ]);
    const res = asCall(
      await many({ prompt: "q", models, idempotency_key: "k-active", background: true }),
    );
    expect(agy.runs).toHaveLength(0);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("run_pr102_parent");
    expect(textOf(res)).toMatch(/get_run/);
  });

  it("m16: a saved answer is returned even when one of its models left the inventory", async () => {
    const { agy, many } = setup([parent({ idempotencyKey: "k-gone" })]);
    const res = asCall(
      await many({ prompt: "q", models: ["retired-model-high"], idempotency_key: "k-gone" }),
    );
    expect(agy.runs).toHaveLength(0);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("saved fan-out answer");
  });
});
