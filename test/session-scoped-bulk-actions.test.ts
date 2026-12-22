// Several host sessions can share one daemon. A bulk action (`cancel_run` with
// `all`/`all_queued`/`drain`, `steer_run` with `all_active`) must stay inside the
// session that asked for it; a run named by its ID stays reachable from any session.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import type { ClientSession } from "../src/delegation-types.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

const textOf = (r: ToolResponse) =>
  ((r as CallToolResult).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const structuredOf = (r: ToolResponse) =>
  (r as CallToolResult).structuredContent as Record<string, unknown>;

/** An agy that runs until it is killed. */
const heldSpawn: SpawnAgy = () => {
  let resolveWait!: (r: { code: number | null }) => void;
  const done = new Promise<{ code: number | null }>((r) => {
    resolveWait = r;
  });
  const proc: AgyProcess = {
    pid: 7272,
    stdout: () => "",
    stderr: () => "",
    wait: () => done,
    kill: () => resolveWait({ code: 143 }),
  };
  return proc;
};

function sharedBridge(maxConcurrency = 8) {
  const { cfg, delegator } = makeDelegator({
    spawn: heldSpawn,
    cfg: { ...testConfig, maxConcurrency },
    timing: FAST_TIMING,
  });
  live.push(delegator);
  const session = (client?: ClientSession) => {
    const call = (tool: string, args: Record<string, unknown>) =>
      createToolHandler(toolNamed(tool), cfg, delegator, client ? { client } : {})(args);
    return {
      call,
      start: async (prompt: string) => {
        const text = textOf(await call("delegate", { prompt, cwd: "/tmp", background: true }));
        const runId = /run:\s*(run_\S+)/.exec(text)?.[1];
        if (!runId) throw new Error(`no run started: ${text}`);
        return runId;
      },
    };
  };
  const stateOf = (runId: string) =>
    delegator.listRuns({ limit: 50 }).find((r) => r.runId === runId)?.state;
  const until = (runId: string, state: string) =>
    expect.poll(() => stateOf(runId), { timeout: 5_000 }).toBe(state);
  return { delegator, session, stateOf, until };
}

describe("bulk actions on a bridge that several sessions share", () => {
  it("cancel_run all stops the caller's runs and names the runs it left alone", async () => {
    const { session, stateOf, until } = sharedBridge();
    const a = session({});
    const b = session({});
    const mine = await a.start("a's work");
    const theirs = await b.start("b's work");
    await until(mine, "running");
    await until(theirs, "running");

    const res = await a.call("cancel_run", { all: true });

    await until(mine, "cancelled");
    expect(stateOf(theirs)).toBe("running");
    expect(textOf(res)).toContain(mine);
    expect(textOf(res)).toContain("left alone: 1 active run(s) that other host sessions started");
    expect(textOf(res)).not.toContain(theirs);
    expect(structuredOf(res).outcomes).toEqual([
      expect.objectContaining({ run_id: mine, status: "cancelled" }),
    ]);
  });

  it("says that nothing of this session matched when only other sessions have runs", async () => {
    const { session, stateOf, until } = sharedBridge();
    const theirs = await session({}).start("b's work");
    await until(theirs, "running");

    const text = textOf(await session({}).call("cancel_run", { all: true }));

    expect(text).toContain("no matching active or queued runs of this session to cancel");
    expect(text).toContain("left alone: 1 active run(s)");
    expect(stateOf(theirs)).toBe("running");
  });

  it("cancel_run all with pause leaves another session's run running", async () => {
    const { session, stateOf, until } = sharedBridge();
    const a = session({});
    const mine = await a.start("a's work");
    const theirs = await session({}).start("b's work");
    await until(mine, "running");
    await until(theirs, "running");

    await a.call("cancel_run", { all: true, pause: true });

    await until(mine, "paused");
    expect(stateOf(theirs)).toBe("running");
  });

  it("cancel_run all_queued dequeues only the caller's waiting runs", async () => {
    const { session, stateOf, until } = sharedBridge(1);
    const a = session({});
    const b = session({});
    const running = await b.start("b runs");
    await until(running, "running");
    const mine = await a.start("a waits");
    const theirs = await b.start("b waits");
    await until(mine, "queued");
    await until(theirs, "queued");

    const res = await a.call("cancel_run", { all_queued: true });

    await until(mine, "cancelled");
    expect(stateOf(theirs)).toBe("queued");
    expect(stateOf(running)).toBe("running");
    // The other session's running run does not match all_queued, so it is not counted.
    expect(textOf(res)).toContain("left alone: 1 active run(s)");
  });

  it("cancel_run all also stops every leg of the caller's own delegate_many", async () => {
    const { delegator, session, until } = sharedBridge();
    const a = session({});
    await a.call("delegate_many", { tasks: ["leg one", "leg two"], cwd: "/tmp", background: true });
    const ids = () => delegator.listRuns({ state: "active", limit: 50 }).map((r) => r.runId);
    await expect.poll(() => ids().length, { timeout: 5_000 }).toBeGreaterThanOrEqual(3);
    const started = ids();

    const res = await a.call("cancel_run", { all: true });

    expect(textOf(res)).not.toContain("left alone");
    for (const id of started) await until(id, "cancelled");
  });

  it("steer_run all_active reaches the caller's runs only", async () => {
    const { session, until } = sharedBridge();
    const a = session({});
    const b = session({});
    const mine = await a.start("a's work");
    const theirs = await b.start("b's work");
    await until(mine, "running");
    await until(theirs, "running");

    const res = await a.call("steer_run", { all_active: true, message: "rename everything" });

    expect(structuredOf(res)).toMatchObject({ total: 1, accepted: 1 });
    expect(textOf(res)).toContain(mine);
    expect(textOf(res)).not.toContain(theirs);
    expect(textOf(res)).toContain("left alone: 1 active run(s)");

    const none = await session({}).call("steer_run", { all_active: true, message: "anyone?" });
    expect((none as CallToolResult).isError).toBeUndefined();
    expect(structuredOf(none)).toMatchObject({ total: 0, accepted: 0 });
    expect(textOf(none)).toContain("no active runs of this session to steer");
    expect(textOf(none)).toContain("left alone: 2 active run(s)");
  });

  it("steer_run all_active reaches the caller's run behind hundreds of newer ones", async () => {
    const { session, until } = sharedBridge(1);
    const a = session({});
    const b = session({});
    const mine = await a.start("a's work");
    await until(mine, "running");
    const others = 205;
    for (let i = 0; i < others; i++) await b.start(`b waits ${i}`);

    const res = await a.call("steer_run", { all_active: true, message: "still there?" });

    expect(structuredOf(res)).toMatchObject({ total: 1, accepted: 1 });
    expect(textOf(res)).toContain(mine);
    expect(textOf(res)).toContain(`left alone: ${others} active run(s)`);
  });

  it("a run named by its ID stays reachable from another session", async () => {
    const { session, until } = sharedBridge();
    const theirs = await session({}).start("b's work");
    await until(theirs, "running");
    const a = session({});

    const steered = await a.call("steer_run", { run_ids: [theirs], message: "on purpose" });
    expect(structuredOf(steered)).toMatchObject({ total: 1, accepted: 1 });
    await a.call("cancel_run", { run_id: theirs });
    await until(theirs, "cancelled");
  });

  it("drain refuses new runs of the caller only, and counts the whole bridge", async () => {
    const { session, until } = sharedBridge();
    const a = session({});
    const b = session({});
    const theirs = await b.start("b's work");
    await until(theirs, "running");

    const drained = await a.call("cancel_run", { drain: true });
    // An update restarts the bridge for every session, so b's run must block it.
    expect(structuredOf(drained)).toMatchObject({
      draining: true,
      safe_to_update: false,
      in_flight: 1,
    });
    expect(textOf(drained)).toContain("new runs of this session only");

    for (const [tool, args] of [
      ["delegate", { prompt: "new", cwd: "/tmp" }],
      ["delegate_many", { tasks: ["one", "two"], cwd: "/tmp" }],
    ] as const) {
      const refused = await a.call(tool, args);
      expect((refused as CallToolResult).isError).toBe(true);
      expect(textOf(refused)).toContain("Bridge is draining");
    }
    const other = await b.start("b goes on");
    await until(other, "running");

    for (const detail of ["live", "full"])
      expect(textOf(await a.call("agy_status", { detail }))).toContain("this session only");
    const drainOf = async (s: typeof a) =>
      structuredOf(await s.call("agy_status", { detail: "live" })).drain;
    // Exactly the fields of the published output schema.
    expect(await drainOf(a)).toEqual({
      draining: true,
      since: expect.any(Number),
      inFlight: 2,
      queued: 0,
      safeToUpdate: false,
    });
    expect(await drainOf(b)).toBeUndefined();

    // Another session cannot end the drain of this one.
    await b.call("cancel_run", { drain: false });
    expect(await drainOf(a)).toMatchObject({ draining: true });
    await a.call("cancel_run", { drain: false });
    await until(await a.start("a goes on"), "running");
  });

  it("an idle bridge is safe to update only when no other attached session can start runs", async () => {
    const { session } = sharedBridge();
    let othersAccept = true;
    const a = session({ othersAccept: () => othersAccept });
    const drained = await a.call("cancel_run", { drain: true });
    expect(structuredOf(drained)).toMatchObject({ in_flight: 0, queued: 0, safe_to_update: false });
    expect(textOf(drained)).not.toContain("SAFE TO UPDATE");
    expect(textOf(await a.call("agy_status", { detail: "live" }))).not.toContain("SAFE TO UPDATE");

    othersAccept = false;
    const status = await a.call("agy_status", { detail: "live" });
    expect(structuredOf(status).drain).toMatchObject({ safeToUpdate: true });
    // True now, but it cannot promise anything about a session that attaches later.
    for (const reply of [status, await a.call("cancel_run", { drain: true })]) {
      expect(textOf(reply)).toContain("SAFE TO UPDATE");
      expect(textOf(reply)).toMatch(/attaches later.*daemon stop --drain/);
    }
  });

  it("a stopping daemon refuses new runs of every session, and no session can undo it", async () => {
    const { delegator, session } = sharedBridge();
    delegator.setDraining(true, { lock: true });
    for (const s of [session({}), session({}), session()]) {
      // Everyone is refused already, so this must not promise that others go on.
      const drained = textOf(await s.call("cancel_run", { drain: true }));
      expect(drained).toContain("drain mode: ON");
      expect(drained).not.toContain("this session only");
      expect(textOf(await s.call("agy_status", { detail: "full" }))).not.toContain(
        "this session only",
      );
      expect(textOf(await s.call("delegate", { prompt: "new", cwd: "/tmp" }))).toContain(
        "Bridge is draining",
      );
      expect(textOf(await s.call("cancel_run", { drain: false }))).toContain("daemon shutdown");
    }
  });

  it("a direct server has one session, so bulk actions reach every run", async () => {
    const { session, until } = sharedBridge();
    const only = session();
    const first = await only.start("one");
    const second = await only.start("two");
    await until(first, "running");
    await until(second, "running");

    const res = await only.call("cancel_run", { all: true });

    await until(first, "cancelled");
    await until(second, "cancelled");
    expect(textOf(res)).not.toContain("left alone");
  });
});
