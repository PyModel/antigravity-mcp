// AG-21a: drain mode (E33 / FR15) stops new dispatches cleanly while letting
// active runs finish and reports safe_to_update in cancel_run and agy_status.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, makeDelegator, testConfig, toolNamed } from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

interface ControlledChild {
  finish(response: string): void;
}

function controlledSpawn(): { spawn: SpawnAgy; nextChild: () => Promise<ControlledChild> } {
  const waiters: ((c: ControlledChild) => void)[] = [];
  const queue: ControlledChild[] = [];
  const spawn: SpawnAgy = () => {
    let stdout = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((r) => {
      resolveWait = r;
    });
    const proc: AgyProcess = {
      pid: 7171,
      stdout: () => stdout,
      stderr: () => "",
      wait: () => waitPromise,
      kill: () => {
        if (!done) {
          done = true;
          resolveWait({ code: 143 });
        }
      },
    };
    const ctrl: ControlledChild = {
      finish(response: string) {
        stdout += `${JSON.stringify({
          event: "result",
          result: {
            status: "SUCCESS",
            conversation_id: "sess-drain",
            response,
            num_turns: 1,
            duration_seconds: 0.1,
            usage: {
              input_tokens: 5,
              output_tokens: 5,
              thinking_tokens: 0,
              cache_read_tokens: 0,
              total_tokens: 10,
            },
          },
        })}\n`;
        if (!done) {
          done = true;
          resolveWait({ code: 0 });
        }
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    nextChild: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<ControlledChild>((resolve) => waiters.push(resolve)),
  };
}

describe("AG-21a: drain mode (E33 / FR15)", () => {
  it("refuses new dispatches while draining, lets active runs finish, and reports safe_to_update once idle", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({
      spawn: ctrl.spawn,
      cfg: { ...testConfig, maxConcurrency: 1 },
      timing: FAST_TIMING,
    });
    live.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const fanout = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const status = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    // Start one running job and one queued job.
    const d1 = await delegate({
      prompt: "active job",
      cwd: process.cwd(),
      idempotency_key: "existing-job",
      background: true,
    });
    const run1 = runIdOf(textOf(d1))!;
    const child1 = await ctrl.nextChild();

    const d2 = await delegate({ prompt: "queued job", cwd: process.cwd(), background: true });
    const run2 = runIdOf(textOf(d2))!;

    // Enter drain mode while dequeueing waiting runs; in-flight run1 continues.
    const drained = asCall(await cancel({ drain: true, all_queued: true }));
    expect(drained.isError).toBeUndefined();
    expect(textOf(drained)).toContain("drain mode: ON");
    expect(textOf(drained)).toContain("waiting for 1 in-flight, 0 queued");
    expect(drained.structuredContent).toMatchObject({
      draining: true,
      safe_to_update: false,
      in_flight: 1,
      queued: 0,
      cancelled_count: 1,
    });

    // Brand-new dispatches (single and delegate_many) are refused cleanly without spawning.
    const refused = asCall(await delegate({ prompt: "new work", cwd: process.cwd() }));
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Bridge is draining");
    expect(refused.structuredContent).toMatchObject({
      started: false,
      finished_reason: "not_started",
    });

    const refusedFanout = asCall(
      await fanout({
        cwd: process.cwd(),
        tasks: ["task a", "task b"],
      }),
    );
    expect(refusedFanout.isError).toBe(true);
    expect(textOf(refusedFanout)).toContain("Bridge is draining");

    // Attaching to the already-active idempotent run still works cleanly while draining.
    const reattach = await delegate({
      prompt: "active job",
      cwd: process.cwd(),
      idempotency_key: "existing-job",
      background: true,
    });
    expect(asCall(reattach).isError).toBeUndefined();
    expect(runIdOf(textOf(reattach))).toBe(run1);

    // agy_status shows draining (not yet safe to update) in both live and full modes.
    const stBusy = asCall(await status({ detail: "live" }));
    expect(textOf(stBusy)).toContain("drain mode: ON - waiting for 1 in flight, 0 queued");
    expect((stBusy.structuredContent as { drain?: unknown }).drain).toMatchObject({
      draining: true,
      safeToUpdate: false,
      inFlight: 1,
      queued: 0,
    });

    // Finish run 1: now safe_to_update becomes true!
    child1.finish("finished cleanly during drain");
    const done1 = await getRun({ run_id: run1, wait_sec: 5 });
    expect(textOf(done1)).toContain("state: completed");
    const done2 = await getRun({ run_id: run2 });
    expect(textOf(done2)).toContain("state: cancelled");

    const stReady = asCall(await status({ detail: "full" }));
    expect(textOf(stReady)).toContain("SAFE TO UPDATE");
    expect((stReady.structuredContent as { drain?: unknown }).drain).toMatchObject({
      draining: true,
      safeToUpdate: true,
      inFlight: 0,
      queued: 0,
    });

    // Exit drain mode: new dispatches work again.
    const resumed = asCall(await cancel({ drain: false }));
    expect(textOf(resumed)).toContain("drain mode: OFF");
    expect(resumed.structuredContent).toMatchObject({ draining: false, safe_to_update: false });

    const d3 = await delegate({ prompt: "resumed work", cwd: process.cwd(), background: true });
    expect(asCall(d3).isError).toBeUndefined();
    const child3 = await ctrl.nextChild();
    child3.finish("resumed ok");
  });
});
