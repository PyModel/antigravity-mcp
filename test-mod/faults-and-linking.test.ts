// Tests for failed-call monitor linking (no duplicate ghost rows) and AG-07 persisted hook fault ring.
import { expect, test } from "claude-code/testing";
import { buildTasks } from "../hooks/store.js";
import {
  PLUGIN_DELEGATE,
  RUN_B,
  paneProps,
  recentRun,
  runCommand,
  snapshot,
  stubSession,
} from "./stub.ts";

async function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return (await view.findAll({ type: "Text" })).map((t) => t.text);
}

test("failed delegation with clientRef merges into one labeled failed row with no ghost refusal", () => {
  const tasks = buildTasks({
    snapshot: snapshot({
      server: { ...snapshot().server, features: ["client_ref"] },
      activeRuns: [],
      recentRuns: [
        recentRun({
          runId: RUN_B,
          startedAt: 10000,
          finishedAt: 12000,
          durationMs: 2000,
          status: "error",
          error: "agy failed: network reset",
          clientRef: "toolu_fail_1",
          failureKind: "network",
        }),
      ],
    }),
    snapshotAt: 20_000,
    activeCalls: {},
    completedCalls: {
      toolu_fail_1: {
        toolUseId: "toolu_fail_1",
        tool: "delegate",
        label: "fix auth bug",
        clientRef: "toolu_fail_1",
        outcome: "error",
        isError: true,
        startedAt: 10_000,
        finishedAt: 12_000,
        durationMs: 2_000,
      },
    },
  });

  expect(tasks.refused).toHaveLength(0);
  expect(tasks.finished).toHaveLength(1);
  expect(tasks.finished[0].id).toBe(RUN_B);
  expect(tasks.finished[0].state).toBe("failed");
  expect(tasks.finished[0].label).toBe("fix auth bug");
});

test("tool.call captures run_id from structuredContent on failed delegation without nonce header", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        recentRuns: [
          recentRun({
            runId: RUN_B,
            status: "error",
            error: "agy failed: connection refused",
          }),
        ],
      }),
  });
  on("tool.call", () => ({
    isError: true,
    result: {
      content: [{ type: "text", text: "agy failed: connection refused" }],
      structuredContent: { complete: false, reason: "network", run_id: RUN_B },
    },
  }));

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "toolu_sc_1",
    prompt: "investigate network",
  });
  await clock.advance(300);

  const pane = await $.ui.mount(paneProps(70, 20));
  const out = (await texts(pane)).join(" ");
  expect(out).toContain("investigate network");
  expect(out).not.toContain("not started");
  await pane.unmount();
});

test("a refused call shows its own reason, not a record mismatch", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
  });
  const reason = "Bridge is draining for a restart";
  on("tool.call", () => ({
    isError: true,
    result: {
      content: [{ type: "text", text: reason }],
      structuredContent: { complete: false, reason: "draining", record_text: reason },
    },
  }));

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "toolu_drain_1", prompt: "do it" });
  await clock.advance(300);

  const pane = await $.ui.mount(paneProps(110, 30));
  const out = (await texts(pane)).join(" ");
  expect(out).toContain("Bridge is draining");
  expect(out).not.toContain("mismatch");
  await pane.unmount();
});

test("AG-07: unavailable server faults persist in $.store and surface in /agy", async ($, on) => {
  const { saved } = stubSession(on, {
    connectResult: { isConnected: false, status: "failed", error: "connection refused" },
    placed: () => false,
  });

  await $.session.start({ surface: "terminal", isInteractive: false, cwd: "/work" });
  const res = (await runCommand($, "agy", "")) as { text?: string };
  expect(res?.text).toContain("recent hook faults:");
  expect(res?.text).toContain("[server_unavailable]");

  const stored = saved.get("recent_faults_v1") as Array<{ kind?: string }> | undefined;
  expect(Array.isArray(stored)).toBe(true);
  expect(stored?.some((f) => f.kind === "server_unavailable")).toBe(true);
});

test("AG-07: persisted faults hydrate on session.start and render in /agy and unavailable pane", async ($, on) => {
  const saved = new Map<string, unknown>([
    [
      "recent_faults_v1",
      [
        {
          at: 5000,
          lastAt: 5500,
          count: 2,
          kind: "poll_error",
          message: "prior session transport timeout",
        },
      ],
    ],
  ]);
  const { clock } = stubSession(on, {
    saved,
    connectResult: { isConnected: false, status: "failed", error: "bridge offline" },
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy", "");
  await clock.advance(300);

  // Unavailable pane renders the latest fault line.
  const pane = await $.ui.mount(paneProps(80, 20));
  const out = (await texts(pane)).join(" ");
  expect(out).toContain("Last fault [server_unavailable]:");
  await pane.unmount();

  // Persisted fault ring retains both the hydrated prior-session fault and the new fault.
  const stored = saved.get("recent_faults_v1") as Array<{ kind?: string; message?: string }>;
  expect(
    stored.some((f) => f.kind === "poll_error" && f.message === "prior session transport timeout"),
  ).toBe(true);
  expect(stored.some((f) => f.kind === "server_unavailable")).toBe(true);
});
