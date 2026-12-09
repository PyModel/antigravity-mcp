// Regressions for the PR #102 review of the AGY monitor mod.
import { expect, test } from "claude-code/testing";
import { clearStopPause } from "../hooks/poller.js";
import { register } from "../hooks/register.js";
import { writePaneOpen } from "../hooks/state.js";
import { NONCE, RUN_A, RUN_B, paneProps, recentRun, snapshot, stubSession } from "./stub.ts";

async function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return (await view.findAll({ type: "Text" })).map((t) => t.text);
}

function recordText(runId: string, output?: string) {
  const lines = [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: completed | tool: delegate | lane: write | priority: normal | model: gemini-4-neon-high | cwd: /work/app | run time: 5s (queued 0s) | tokens: 2100`,
  ];
  if (output !== undefined) {
    lines.push(
      `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
      output,
      `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
    );
  }
  return lines.join("\n");
}

test("M1: Stop during an in-flight status poll does not leave the reopened monitor without refreshes", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
    statusDelayMs: () => 1000,
    panes: () => [
      {
        id: "antigravity-mcp",
        title: "AGY monitor",
        isShown: true,
        isFocused: true,
        isPlaced: true,
      },
    ],
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  // The 250 ms tick is now awaiting its 1 s status reply.
  await clock.advance(400);
  await $.session.stop({ source: "user", isTurnRunning: true });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(2_000);
  const afterReopen = mcpCalls.filter((c) => c.tool === "agy_status").length;
  // An open, idle monitor polls every 10 s: three windows must bring at least two polls.
  await clock.advance(31_000);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBeGreaterThanOrEqual(
    afterReopen + 2,
  );
});

test("M2: inspecting another run never carries the previous run's output into its record", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        recentRuns: [recentRun({ runId: RUN_B }), recentRun({ runId: RUN_A })],
      }),
    getRunDelayMs: (args) => (args.run_id === RUN_A && args.include_output ? 60_000 : 0),
    getRun: (args) => ({
      text: recordText(
        String(args.run_id),
        args.include_output ? `OUTPUT-OF-${String(args.run_id)}` : undefined,
      ),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-task-${RUN_B}` });
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  expect(await texts(pane)).toContain(`OUTPUT-OF-${RUN_B}`);
  await pane.press({ key: "agy-back" });
  await pane.press({ key: `agy-task-${RUN_A}` });
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  // Output A takes a minute: while it loads, nothing of run B may show under A.
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).some((x) => x.includes(`OUTPUT-OF-${RUN_B}`))).toBe(false);
  await pane.unmount();
});

test("m4: /rewind (session.load) keeps an open monitor refreshing", async () => {
  let loadHook:
    | ((api: unknown, ev: unknown, next: (ev: unknown) => Promise<unknown>) => Promise<unknown>)
    | null = null;
  const collect = (event: string, second: unknown, third?: unknown) => {
    if (event === "session.load") {
      loadHook = (typeof second === "function" ? second : third) as typeof loadHook;
    }
    return { catch: () => {} };
  };
  register(collect as never);
  const atoms = new Map<string, unknown>();
  const scheduled: number[] = [];
  const fakeApi = {
    state: {
      get: async (q: { plugin: string; key: string }) => {
        const k = `${q.plugin}:${q.key}`;
        return atoms.has(k)
          ? { value: atoms.get(k), isSet: true, version: 1 }
          : { value: undefined, isSet: false, version: 0 };
      },
      set: async (q: Record<string, unknown>, ...rest: unknown[]) => {
        const k = `${String(q.plugin)}:${String(q.key)}`;
        const val = "value" in q ? q.value : "next" in q ? q.next : "data" in q ? q.data : rest[0];
        atoms.set(k, val);
        return { isSet: true, version: 2 };
      },
    },
    store: { get: async () => undefined, set: async () => undefined },
    clock: {
      now: async () => 0,
      after: (ms: number) => {
        scheduled.push(ms);
        return { cancel: () => {} };
      },
    },
  };
  clearStopPause();
  await writePaneOpen(fakeApi, true);
  await loadHook!(fakeApi, { id: "sess-2" }, async () => ({ id: "sess-2" }));
  expect(scheduled.length).toBeGreaterThan(0);
});
