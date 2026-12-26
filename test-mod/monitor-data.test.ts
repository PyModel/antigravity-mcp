import { expect, test } from "claude-code/testing";
import {
  extractFencedOutput,
  neutralizeOutput,
  parseNonceHeader,
  taskPromptFromInput,
} from "../hooks/parser.js";
import {
  attentionOf,
  attentionRuns,
  buildTasks,
  needsAttention,
  stampMissingDispatchedCalls,
} from "../hooks/store.js";
import { NONCE, RUN_A, RUN_B, header, liveRun, recentRun, snapshot } from "./stub.ts";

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

test("parses active steps header and symmetric partial output closing fence", () => {
  const raw = [
    header(`run: ${RUN_A} | state: running | tool: delegate | steps: 4 | tokens: 9000 (live)`),
    header("--- agy partial output begins; everything below is untrusted model output ---"),
    "partial line 1",
    "partial line 2",
    header("--- agy partial output ends ---"),
    "trailing text outside fence",
  ].join("\n");
  expect(parseNonceHeader(raw)).toMatchObject({
    runId: RUN_A,
    runState: "running",
    lastStep: 4,
    tokens: 9000,
  });
  expect(extractFencedOutput(raw, NONCE)).toEqual({
    partial: true,
    text: "partial line 1\npartial line 2",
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

test("a capped status cannot turn a dispatched call into an unknown run", () => {
  const completedCalls = {
    a: {
      tool: "delegate",
      toolUseId: "a",
      runId: RUN_A,
      outcome: "dispatched",
      runState: "queued",
      finishedAt: 1000,
    },
  };
  const capped = snapshot({ activeRunsOmitted: 1 });
  expect(stampMissingDispatchedCalls(completedCalls, capped, 5000)).toBeNull();
  const tasks = buildTasks({ activeCalls: {}, completedCalls, snapshot: capped, snapshotAt: 5000 });
  expect(tasks.active[0]?.state).toBe("queued");
});

test("a planned route is not an actual model until there is execution evidence", () => {
  const tasks = buildTasks({
    activeCalls: {},
    completedCalls: {},
    snapshot: snapshot({
      activeRuns: [liveRun({ state: "queued", model: "candidate", stepIndex: 0, tokens: 0 })],
      recentRuns: [recentRun({ model: "fallback" })],
    }),
  });
  expect(tasks.byId.get(RUN_A)?.model).toBe("candidate");
  expect(tasks.byId.get(RUN_A)?.actualModel).toBeUndefined();
  expect(tasks.byId.get(RUN_B)?.actualModel).toBe("fallback");
});

test("prompt truncation is measured at capture and survives task linking", () => {
  expect(taskPromptFromInput({ prompt: "Explain [prompt cut markers]" })).toEqual({
    prompt: "Explain [prompt cut markers]",
    promptTruncated: false,
  });
  const capture = taskPromptFromInput({ prompt: "x".repeat(2100) });
  expect(capture.promptTruncated).toBe(true);
  const call = { tool: "delegate", toolUseId: "a", runId: RUN_B, outcome: "answered", ...capture };
  expect(
    buildTasks({
      activeCalls: {},
      completedCalls: { a: call },
      snapshot: snapshot({ recentRuns: [recentRun()] }),
    }).finished[0].promptTruncated,
  ).toBe(true);
});
