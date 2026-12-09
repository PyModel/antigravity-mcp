// C15 (PR #106 review): an in-flight call takes exactly its own run, never
// another caller's, when the bridge reports each run's client_ref.
import { expect, test } from "claude-code/testing";
import { buildTasks } from "../hooks/store.js";
import { PLUGIN_DELEGATE, RUN_A, RUN_B, liveRun, snapshot, stubSession } from "./stub.ts";

const exactServer = { ...snapshot().server, features: ["client_ref"] };

function tasksFor(
  runs: Array<Record<string, unknown>>,
  calls: Array<Record<string, unknown>>,
  server = exactServer,
) {
  return buildTasks({
    snapshot: snapshot({ server, activeRuns: runs }),
    snapshotAt: 30_000,
    activeCalls: Object.fromEntries(calls.map((c) => [c.toolUseId, { tool: "delegate", ...c }])),
    completedCalls: {},
  });
}

test("C15: a call fitting an external run by time takes only the run that carries its reference", () => {
  // The case the review reproduced: runs A@10000 (another caller's) and B@20000;
  // call C@10000 fits both by time, call D@20000 fits only B.
  const tasks = tasksFor(
    [
      liveRun({ runId: RUN_A, startedAt: 10_000, clientRef: "toolu_external" }),
      liveRun({ runId: RUN_B, startedAt: 20_000, clientRef: "toolu_d" }),
    ],
    [
      { toolUseId: "toolu_c", clientRef: "toolu_c", label: "task C", startedAt: 10_000 },
      { toolUseId: "toolu_d", clientRef: "toolu_d", label: "task D", startedAt: 20_000 },
    ],
  );
  expect(tasks.byId.get(RUN_B)?.toolUseId).toBe("toolu_d");
  expect(tasks.byId.get(RUN_A)?.toolUseId).toBeUndefined();
  expect(tasks.byId.get(RUN_A)?.label ?? null).not.toBe("task C");
  // C's run is not listed yet: it shows as starting, on its own row.
  expect(tasks.byId.get("call:toolu_c")?.state).toBe("starting");
});

test("C15: calls started in the same moment each take their own run", () => {
  const tasks = tasksFor(
    [
      liveRun({ runId: RUN_A, startedAt: 25_200, clientRef: "toolu_s2" }),
      liveRun({ runId: RUN_B, startedAt: 25_200, clientRef: "toolu_s1" }),
    ],
    [
      { toolUseId: "toolu_s1", clientRef: "toolu_s1", label: "sim A", startedAt: 25_000 },
      { toolUseId: "toolu_s2", clientRef: "toolu_s2", label: "sim B", startedAt: 25_000 },
    ],
  );
  expect(tasks.byId.get(RUN_B)?.label).toBe("sim A");
  expect(tasks.byId.get(RUN_A)?.label).toBe("sim B");
  expect(tasks.byId.has("call:toolu_s1")).toBe(false);
  expect(tasks.byId.has("call:toolu_s2")).toBe(false);
});

test("C15: a bridge without client_ref keeps the timing match", () => {
  const tasks = tasksFor(
    [liveRun({ runId: RUN_A, startedAt: 10_600 })],
    [{ toolUseId: "toolu_old", clientRef: "toolu_old", label: "ours", startedAt: 10_500 }],
    snapshot().server,
  );
  expect(tasks.byId.get(RUN_A)?.toolUseId).toBe("toolu_old");
});

test("C15: the hook sends the call's id as client_ref and keeps a caller's own", async ($, on) => {
  const { clock } = stubSession(on, { status: () => snapshot({ server: exactServer }) });
  const seen: Array<unknown> = [];
  on("tool.call", async (_$, e) => {
    seen.push((e as Record<string, unknown>).client_ref);
    return { result: "ok" };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "toolu_ref_1", prompt: "one" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "toolu_ref_2",
    prompt: "two",
    client_ref: "mine",
  });
  await clock.advance(10);
  expect(seen).toEqual(["toolu_ref_1", "mine"]);
});

test("R1: a reference sent by two calls ties neither to a run", () => {
  const tasks = tasksFor(
    [
      liveRun({ runId: RUN_A, startedAt: 25_200, clientRef: "mine" }),
      liveRun({ runId: RUN_B, startedAt: 25_300, clientRef: "mine" }),
    ],
    [
      { toolUseId: "toolu_d1", clientRef: "mine", label: "first", startedAt: 25_000 },
      { toolUseId: "toolu_d2", clientRef: "mine", label: "second", startedAt: 25_100 },
    ],
  );
  expect(tasks.byId.get(RUN_A)?.toolUseId).toBeUndefined();
  expect(tasks.byId.get(RUN_B)?.toolUseId).toBeUndefined();
  expect(tasks.byId.get("call:toolu_d1")?.state).toBe("starting");
  expect(tasks.byId.get("call:toolu_d2")?.state).toBe("starting");
});
