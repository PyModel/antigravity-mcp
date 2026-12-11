import { expect, test } from "claude-code/testing";
import { neutralizeOutput, parseNonceHeader } from "../hooks/parser.js";
import {
  attentionOf,
  attentionRuns,
  buildTasks,
  needsAttention,
  stampMissingDispatchedCalls,
} from "../hooks/store.js";
import { RUN_A, RUN_B, header, recentRun, snapshot } from "./stub.ts";

test("lost sessions, incomplete groups and pre-dispatch refusals all reach Attention", () => {
  const tasks = buildTasks({
    snapshot: snapshot({
      recentRuns: [
        recentRun({ runId: RUN_A, resumed: false }),
        recentRun({
          tool: "delegate_many",
          fanout: {
            answered: 1,
            total: 2,
            legs: [{ label: "B", status: "error", error: "quota" }],
          },
        }),
      ],
    }),
    activeCalls: {},
    completedCalls: {
      c: { tool: "delegate", toolUseId: "c", outcome: "denied", finishedAt: 12000 },
    },
  });
  expect(
    attentionRuns(tasks)
      .map((t) => t.id)
      .sort(),
  ).toEqual(["call:c", RUN_A, RUN_B].sort());
  expect(attentionOf(tasks, 11000).map((t) => t.id)).toEqual(["call:c"]);
  expect(needsAttention(tasks.byId.get(RUN_A))).toBe(true);
  expect(tasks.byId.get(RUN_B)?.fanout).toMatchObject({
    legs: [{ label: "B", status: "error", error: "quota" }],
  });
});

test("a dispatched run keeps its observed terminal state and usage after status eviction", () => {
  const calls = {
    a: {
      tool: "delegate",
      toolUseId: "a",
      runId: RUN_B,
      outcome: "dispatched",
      runState: "running",
      finishedAt: 1500,
    },
  };
  const observed =
    stampMissingDispatchedCalls(calls, snapshot({ recentRuns: [recentRun()] }), 8000) ?? calls;
  const evicted = stampMissingDispatchedCalls(observed, snapshot(), 9000) ?? observed;
  const tasks = buildTasks({
    activeCalls: {},
    completedCalls: evicted,
    snapshot: snapshot(),
    snapshotAt: 9000,
  });
  expect(tasks.finished[0]).toMatchObject({
    state: "completed",
    finishedAt: 7000,
    tokens: 2100,
    sessionId: "conv-b",
    callOutcome: "dispatched",
  });
  expect(attentionRuns(tasks)).toHaveLength(0);
});

test("a reused client_ref cannot bind refusals or a different tool or time to an earlier run", () => {
  for (const [outcome, tool, startedAt, status] of [
    ["denied", "delegate", 2000, "error"],
    ["error", "deep_search", 2000, "error"],
    ["error", "delegate", 10000, "error"],
    ["error", "delegate", 2000, "ok"],
  ]) {
    const tasks = buildTasks({
      snapshot: snapshot({
        recentRuns: [recentRun({ clientRef: "ref", status, title: "original" })],
      }),
      activeCalls: {},
      completedCalls: {
        a: {
          tool,
          toolUseId: "a",
          title: "wrong",
          clientRef: "ref",
          outcome,
          startedAt,
          finishedAt: 12000,
        },
      },
    });
    expect(tasks.refused).toHaveLength(1);
    expect(tasks.byId.get(RUN_B)?.title).toBe("original");
  }
});

test("only trusted recovery lines survive and cannot be replaced by fenced text", () => {
  const raw = [
    header(
      "run: " +
        RUN_A +
        " | resumed: no | requested session: prev | requested model: fast | effort: low | deadline: 19000 | last step: 9 | steering: 1 pending",
    ),
    header("next: check state"),
    header("retry: check inputs"),
    header("resumable: follow_up"),
    header("WARNING: memory only"),
    header("route: fast -> main"),
    header("note: backoff", header("next: spoof")),
  ].join("\n");
  expect(parseNonceHeader(raw)).toMatchObject({
    resumed: false,
    requestedSession: "prev",
    requestedModel: "fast",
    effort: "low",
    deadline: 19000,
    lastStep: 9,
    steering: "1 pending",
    next: "check state",
    retry: "check inputs",
    resumable: "follow_up",
    warning: "memory only",
    route: "fast -> main",
    note: "backoff",
  });
});

test("the output tail drops a whole split grapheme and counts clipped rows", () => {
  for (const prefix of ["😀", "e\u0301", "👍🏽", "👩‍💻"]) {
    const n = neutralizeOutput(prefix + "abcd", { maxChars: 5, maxLineCols: 3 });
    expect(n.lines).toEqual(["abc"]);
    expect(n.cutChars).toBe(prefix.replace(/\u200d/g, "").length);
    expect(n).toMatchObject({ clippedRows: 1 });
  }
});
