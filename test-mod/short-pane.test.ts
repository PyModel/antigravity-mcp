// Regressions for the PR #106 review: short panes on hosts without body scrolling,
// and a stop that lands while /rewind reads the pane state.
import { expect, test } from "claude-code/testing";
import { clearStopPause, pauseForStop } from "../hooks/poller.js";
import { register } from "../hooks/register.js";
import { writePaneOpen } from "../hooks/state.js";
import { fitBody } from "../hooks/ui/pane.js";
import { NONCE, liveRun, paneProps, recentRun, snapshot, stubSession } from "./stub.ts";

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

function keyedLike(root: UiNode, pattern: RegExp) {
  return collectNodes(root, (n) => {
    const key = n.props?.key ?? n.key;
    return typeof key === "string" && pattern.test(key);
  });
}

type Pane = Awaited<ReturnType<Parameters<Parameters<typeof test>[1]>[0]["ui"]["mount"]>>;

async function rootOf(pane: Pane) {
  return (await pane.find({ type: "Box" })) as unknown as UiNode;
}

const MODELS = Array.from({ length: 6 }, (_, i) => ({ id: `model-${i}`, name: `Model ${i}` }));
const ACTIVE = Array.from({ length: 3 }, (_, i) =>
  liveRun({ runId: `run_act_0000000${i}`, startedAt: 10_000 + i }),
);
const FINISHED = Array.from({ length: 5 }, (_, i) =>
  recentRun({ runId: `run_fin_0000000${i}`, finishedAt: 9_000 - i }),
);

function outputText(runId: unknown) {
  return [
    `[antigravity-mcp ${NONCE}] run: ${String(runId)} | state: completed | tool: delegate`,
    `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
    Array.from({ length: 40 }, (_, i) => `output line ${i}`).join("\n"),
    `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
  ].join("\n");
}

// Rows 5..10 give body budgets 1..6: unframed below 18 rows, no gaps below 14.
for (const rows of [5, 6, 7, 8, 10]) {
  test(`C17/C8/C18/C19/C25: every tab fits a ${rows}-row pane and keeps the row it is for`, async ($, on) => {
    const { clock } = stubSession(on, {
      hostVersion: "2.1.300",
      status: () =>
        snapshot({
          activeRuns: ACTIVE,
          recentRuns: FINISHED,
          preference: { model: "model-0", effort: "high" },
          models: MODELS,
        }),
      getRun: (args) => ({ text: outputText(args.run_id) }),
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    await $.command.run({ command: "agy", args: "" });
    await clock.advance(400);

    // Live: the list fits.
    let pane = await $.ui.mount(paneProps(64, rows));
    let root = await rootOf(pane);
    expect((root.children ?? []).length).toBeLessThanOrEqual(rows);

    // Output: the newest line stays, even when one body row is all there is.
    // A short pane may draw only the selected task; press the first task drawn.
    const firstTask = keyedLike(root, /^agy-task-run_act_/)[0];
    const firstKey = firstTask?.props?.key ?? firstTask?.key;
    if (typeof firstKey === "string") await pane.press({ key: firstKey });
    await pane.redraw();
    await pane.press({ key: "agy-output" });
    await clock.advance(50);
    await pane.redraw();
    root = await rootOf(pane);
    expect((root.children ?? []).length).toBeLessThanOrEqual(rows);
    expect(flatText(root)).toContain("output line 39");
    await pane.press({ key: "agy-back" });
    await pane.unmount();

    // History: a task row and the pager stay.
    await $.command.run({ command: "agy", args: "history" });
    pane = await $.ui.mount(paneProps(64, rows));
    root = await rootOf(pane);
    expect((root.children ?? []).length).toBeLessThanOrEqual(rows);
    expect(keyedLike(root, /^agy-task-run_fin_/).length).toBeGreaterThan(0);
    // One body row holds the newest run alone; from two rows the pager shows too.
    if (rows - 4 >= 2) expect(flatText(root)).toMatch(/page \d+\/\d+/);
    await pane.unmount();

    // Models: a row that switches the default stays, and a cut list says so.
    await $.command.run({ command: "agy", args: "models" });
    await clock.advance(400);
    pane = await $.ui.mount(paneProps(64, rows));
    root = await rootOf(pane);
    expect((root.children ?? []).length).toBeLessThanOrEqual(rows);
    const use = keyedLike(root, /^agy-model-\d+$/).filter((n) => flatText(n).includes("Use"));
    expect(use.length).toBeGreaterThan(0);
    const shownModels = keyedLike(root, /^agy-model-\d+$/).length;
    if (rows - 4 >= 3)
      expect(flatText(root)).toContain(`${MODELS.length - shownModels} more model(s)`);
    await pane.unmount();
  });
}

test("C1: a host too old to answer session.version gets the budgeted body", async ($, on) => {
  const { clock } = stubSession(on, {
    hostVersion: null,
    status: () => snapshot({ recentRuns: FINISHED }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "history" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 8));
  const root = await rootOf(pane);
  expect(collectNodes(root, (n) => n.props?.overflowY === "scroll")).toHaveLength(0);
  expect((root.children ?? []).length).toBeLessThanOrEqual(8);
  await pane.unmount();
});

test("C16: a stop that lands while /rewind reads the pane state keeps polling stopped", async () => {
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
  let armed = false;
  const fakeApi = {
    state: {
      get: async (q: { plugin: string; key: string }) => {
        const k = `${q.plugin}:${q.key}`;
        // The person presses Stop while the hook waits on the pane-open read.
        if (armed && q.key === "paneOpen") pauseForStop(fakeApi);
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
  armed = true;
  await loadHook!(fakeApi, { id: "sess-2" }, async () => ({ id: "sess-2" }));
  expect(scheduled).toHaveLength(0);
  clearStopPause();
});

test("C17: a one-row budget holds one row, the notice of what was cut", () => {
  const Text = (props: Record<string, unknown>) => ({
    type: "Text",
    props,
    children: props.children,
  });
  const body = ["first", "second", "third"].map((s) => Text({ children: [s] }));
  for (const budget of [1, 2, 3]) {
    const rows = fitBody({ scrollable: false, budget, cols: 64, Text }, body) as UiNode[];
    expect(rows.length).toBeLessThanOrEqual(budget);
  }
  const one = fitBody({ scrollable: false, budget: 1, cols: 64, Text }, body) as UiNode[];
  expect(flatText(one[0]!)).toContain("3 more row(s)");
});
