// Regressions for the PR #102 review of the AGY monitor mod.
import { expect, test } from "claude-code/testing";
import { clearStopPause } from "../hooks/poller.js";
import { register } from "../hooks/register.js";
import { writePaneOpen } from "../hooks/state.js";
import { buildTasks } from "../hooks/store.js";
import { filesBody, outputBody } from "../hooks/ui/pane-tabs.js";
import {
  NONCE,
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
  liveRun,
  paneProps,
  recentRun,
  snapshot,
  stubSession,
} from "./stub.ts";

interface UiNode {
  type?: string;
  key?: string;
  props?: Record<string, unknown>;
  children?: Array<UiNode | string>;
}

function collectNodes(node: UiNode | string, pred: (n: UiNode) => boolean, out: UiNode[] = []) {
  if (typeof node === "string") return out;
  if (pred(node)) out.push(node);
  for (const child of node.children ?? []) collectNodes(child, pred, out);
  return out;
}

function flatText(node: UiNode | string): string {
  return typeof node === "string" ? node : (node.children ?? []).map(flatText).join("");
}

const mk = (type: string) => (props: Record<string, unknown>) => ({
  type,
  props,
  children: (props.children as Array<UiNode | string>) ?? [],
});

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

test("m1: an in-flight call that fits an external run as well as its own attaches to neither", () => {
  // An external delegate (no call here) started at 10_100; this session's call
  // started at 10_500 and its run at 10_600. Both runs fit the call's window.
  const tasks = buildTasks({
    snapshot: snapshot({
      activeRuns: [
        liveRun({ runId: RUN_A, startedAt: 10_100, preview: "external work" }),
        liveRun({ runId: RUN_B, startedAt: 10_600, preview: "our work" }),
      ],
    }),
    snapshotAt: 11_000,
    activeCalls: {
      "tu-m1": { toolUseId: "tu-m1", tool: "delegate", label: "ours", startedAt: 10_500 },
    },
    completedCalls: {},
  });
  expect(tasks.byId.get(RUN_A)?.toolUseId).toBeUndefined();
  expect(tasks.byId.get(RUN_A)?.label ?? null).not.toBe("ours");
});

test("m3: a background delegate_many parent with no record does not claim answers came back inline", () => {
  const base = {
    Box: mk("Box"),
    Text: mk("Text"),
    Button: mk("Button"),
    cols: 60,
    rows: 24,
    budget: 20,
    now: 20_000,
    sep: " | ",
    tab: "files",
    act: {},
  };
  const parent = (callOutcome: string) => ({
    id: RUN_A,
    runId: RUN_A,
    tool: "delegate_many",
    state: "completed",
    callOutcome,
  });
  const detail = {
    runId: RUN_A,
    mode: "record",
    status: "error",
    error: `Unknown run_id "${RUN_A}".`,
  };
  const render = (callOutcome: string) => {
    const task = parent(callOutcome);
    const ctx = {
      ...base,
      selected: task,
      outputRunId: RUN_A,
      tasks: { byId: new Map([[RUN_A, task]]), active: [], recent: [task] },
      detail,
    };
    return [...filesBody(ctx), ...outputBody({ ...ctx, detail: { ...detail, mode: "output" } })]
      .map(flatText)
      .join("\n");
  };
  expect(render("dispatched")).not.toContain("returned inline");
  expect(render("answered")).toContain("Leg answers were returned inline to delegate_many.");
});

test("m5: a running call that cannot be tied to one run shows a neutral word, not another run's state", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, startedAt: 10_100, state: "running" }),
          liveRun({ runId: RUN_B, startedAt: 10_150, state: "queued" }),
        ],
      }),
  });
  on("tool.call", async () => {
    await clock.sleep(10_000);
    return { result: "ok" };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-m5", prompt: "one of two" });
  await clock.advance(2_100);
  const row = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-m5",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-m5",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "one of two" },
      isRunning: true,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  } as const);
  const joined = (await row.findAll({ type: "Text" })).map((x) => x.text).join(" ");
  expect(joined).toContain("in progress");
  expect(joined).not.toMatch(/\b(running|queued)\b/);
  await row.unmount();
  await clock.advance(10_000);
  await call;
});

test("m6: a host without nested scrolling gets a budgeted body with a visible Use row on Models", async ($, on) => {
  const models = Array.from({ length: 12 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` }));
  const { clock } = stubSession(on, {
    hostVersion: "2.1.300",
    status: () => snapshot({ preference: { model: "model-0", effort: "high" }, models }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 10, "dock"));
  const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  expect(collectNodes(root, (n) => n.props?.overflowY === "scroll")).toHaveLength(0);
  // 10 rows, unframed below 18 and no gaps below 14: 3 header rows, 1 action row,
  // 6 body rows. Every row the pane draws fits the 10 it has.
  expect((root.children ?? []).length).toBeLessThanOrEqual(10);
  const use = collectNodes(
    root,
    (n) => typeof n.props?.key === "string" && /^agy-model-\d+$/.test(n.props.key as string),
  ).filter((n) => flatText(n).includes("Use"));
  expect(use.length).toBeGreaterThan(0);
  await pane.unmount();
});

const PLUGIN_DELEGATE_MANY = PLUGIN_DELEGATE.replace(/__delegate$/, "__delegate_many");

for (const variant of ["foreground", "background"] as const) {
  test(`m3: a ${variant} delegate_many parent without a stored record says where its answers went`, async ($, on) => {
    const { clock } = stubSession(on, {
      status: () =>
        snapshot({
          recentRuns: [
            recentRun({
              runId: RUN_A,
              tool: "delegate_many",
              mode: "plan",
              fanout: { total: 2, answered: 2, legs: [] },
              finishedAt: 15_000,
            }),
          ],
        }),
      getRun: (args) => ({ isError: true, text: `Unknown run_id "${String(args.run_id)}".` }),
    });
    // The real response shapes: a foreground fan-out names its parent run after
    // the summary line; a background call returns only the queued parent.
    on("tool.call", () => ({
      result:
        variant === "foreground"
          ? [
              `[antigravity-mcp ${NONCE}] fan-out: 2 of 2 legs answered. Compare them yourself.`,
              `[antigravity-mcp ${NONCE}] run: ${RUN_A}`,
              "",
              `[antigravity-mcp ${NONCE}] leg: one`,
            ].join("\n")
          : `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: queued | tool: delegate_many | lane: read | priority: normal | cwd: /work`,
    }));
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    await $.tool.call({
      tool: PLUGIN_DELEGATE_MANY,
      tool_use_id: `tu-m3-${variant}`,
      prompt: "fan",
    });
    await $.command.run({ command: "agy", args: "" });
    await clock.advance(400);
    const pane = await $.ui.mount(paneProps(64, 24));
    await pane.press({ key: `agy-task-${RUN_A}` });
    await pane.press({ key: "agy-inspect" });
    await clock.advance(50);
    await pane.redraw();
    const joined = (await pane.findAll({ type: "Text" })).map((x) => x.text).join(" ");
    expect(joined).toContain("Fan-out parent has no stored run record");
    if (variant === "foreground") {
      expect(joined).toContain("Leg answers were returned inline to delegate_many.");
    } else {
      expect(joined).not.toContain("returned inline");
      expect(joined).toContain("Each leg run keeps its own record.");
    }
    await pane.unmount();
  });
}

function keyed(root: UiNode, key: string) {
  return collectNodes(root, (n) => n.props?.key === key || n.key === key);
}

test("m6: Live, History and Output fit a short pane on a host without nested scrolling", async ($, on) => {
  const active = Array.from({ length: 8 }, (_, i) =>
    liveRun({ runId: `run_act_0000000${i}`, startedAt: 10_000 + i }),
  );
  const finished = Array.from({ length: 30 }, (_, i) =>
    recentRun({ runId: `run_fin_${String(i).padStart(8, "0")}`, finishedAt: 9_000 - i }),
  );
  const { clock } = stubSession(on, {
    hostVersion: "2.1.300",
    status: () => snapshot({ activeRuns: active, recentRuns: finished }),
    getRun: (args) => ({
      text: [
        `[antigravity-mcp ${NONCE}] run: ${String(args.run_id)} | state: completed | tool: delegate`,
        `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
        Array.from({ length: 40 }, (_, i) => `output line ${i}`).join("\n"),
        `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
      ].join("\n"),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  // Live: the 8th active run, selected, stays inside the 10-row pane.
  let pane = await $.ui.mount(paneProps(64, 10));
  await pane.press({ key: "agy-task-run_act_00000007" });
  await pane.unmount();
  pane = await $.ui.mount(paneProps(64, 10));
  let root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  expect((root.children ?? []).length).toBeLessThanOrEqual(10);
  expect(keyed(root, "agy-task-run_act_00000007")).toHaveLength(1);

  // Output: the newest line shows.
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  expect((root.children ?? []).length).toBeLessThanOrEqual(10);
  expect(flatText(root)).toContain("output line 39");
  await pane.press({ key: "agy-back" });
  await pane.unmount();

  // History: the pager stays on screen.
  await $.command.run({ command: "agy", args: "history" });
  pane = await $.ui.mount(paneProps(64, 10));
  root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  expect((root.children ?? []).length).toBeLessThanOrEqual(10);
  expect(keyed(root, "agy-history-older")).toHaveLength(1);
  await pane.unmount();
});
