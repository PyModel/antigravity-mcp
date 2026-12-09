import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { executeFanout } from "../src/delegation-fanout.js";
import type { Delegation, DelegationRequest } from "../src/delegation-types.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { LiveRunTracker } from "../src/live-runs.js";
import { RunManager } from "../src/run-manager.js";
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

function setup(
  records: RunRecord[],
  cfgOver: Partial<Config> = {},
  plan: Parameters<typeof fakeAgy>[0] = (args) => ({ answer: `fresh ${args.length}` }),
) {
  const store = new MemoryRunStore();
  for (const r of records) store.save(r);
  const agy = fakeAgy(plan);
  const cfg: Config = { ...testConfig, askModel: false, warmSessions: false, ...cfgOver };
  const delegator = new Delegator(cfg, new ModelRegistry(async () => LISTING), fullCaps, {
    spawn: agy.spawn,
    timing: FAST_TIMING,
    runStore: store,
    snapshot: async () => ({ method: "none" as const }),
  });
  live.push(delegator);
  const many = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
  return { agy, many, delegator };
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

const waitUntil = async (cond: () => boolean) => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("PR #102 review: fan-out legs", () => {
  it("m18: a leg whose parent already cancelled never starts", async () => {
    const { agy, delegator } = setup([]);
    const ac = new AbortController();
    ac.abort();
    const out = await delegator.dispatch(
      {
        tool: toolNamed("delegate"),
        args: { prompt: "leg" },
        cwd: process.cwd(),
        timeoutSec: 60,
        signal: ac.signal,
        fanoutParent: { runId: "run_pr102_parent", legIndex: 0, legLabel: "a", totalLegs: 1 },
      },
      { background: true },
    );
    expect(out.kind).toBe("detached");
    const runId = out.kind === "detached" ? out.record.runId : "";
    const { done, record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(done).toBe(true);
    expect(record.state).not.toBe("completed");
    expect(record.startedAt).toBeUndefined();
    expect(agy.runs).toHaveLength(0);
  });

  it("m17: cancelling a retry stops its wait without cancelling the shared fan-out", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const { agy, many } = setup([], {}, () => ({ answer: "leg answer", hold }));
    const first = many({ prompt: "q", models, idempotency_key: "k-retry" });
    await waitUntil(() => agy.runs.length >= 2);
    const ac = new AbortController();
    const retry = many({ prompt: "q", models, idempotency_key: "k-retry" }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const settled = await Promise.race([
      retry.then(
        () => "settled",
        () => "settled",
      ),
      new Promise((r) => setTimeout(() => r("still waiting"), 1_000)),
    ]);
    expect(settled).toBe("settled");
    release();
    const res = asCall(await first);
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain("leg answer");
    expect(agy.runs).toHaveLength(2);
  });
});

describe("PR #102 review: leg state", () => {
  it("m15: a leg admitted before the parent observes it is published as running", async () => {
    const runs = new RunManager(new MemoryRunStore(), true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const done: Delegation = {
      output: "leg done",
      attempts: [],
      timedOut: false,
      deniedActions: [],
      usage: { ...EMPTY_USAGE },
      numTurns: 1,
      warm: false,
      redactions: 0,
    };
    let parentId = "";
    const fanout = executeFanout({
      req: {
        tool: { name: "delegate_many" },
        args: {},
        cwd: process.cwd(),
        timeoutSec: 60,
      } as unknown as DelegationRequest,
      legs: [{ label: "a", prompt: "p" }],
      models: new ModelRegistry(async () => ""),
      liveRuns: new LiveRunTracker(true),
      runs,
      now: () => Date.now(),
      dispatchLeg: async (legReq) => {
        parentId = legReq.fanoutParent!.runId;
        const child = runs.start(
          { tool: "delegate", lane: "read", priority: "high", cwd: "/repo", timeoutSec: 60 },
          async (ctx) => {
            ctx.markRunning("gemini-3.8-flash-high");
            await gate;
            return done;
          },
        );
        // dispatch took its snapshot while the child was queued; the child then started.
        const snapshot = { ...child.record, state: "queued" as const };
        await Promise.resolve();
        return { kind: "detached", runId: child.runId, record: snapshot };
      },
    });
    for (let i = 0; i < 100 && runs.get(parentId)?.fanout?.legs[0]?.runId === undefined; i++) {
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(runs.get(parentId)?.fanout?.legs[0]?.state).toBe("running");
    release();
    await fanout;
  });
});
