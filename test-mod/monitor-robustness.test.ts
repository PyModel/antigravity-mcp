// Robustness regressions: narrow pager/reader/filter budgets, immediate follow-up
// output refresh after mid-flight completion, and clean navigation state hygiene.
import { expect, test, type Engine } from "claude-code/testing";
import { displayWidth } from "../hooks/parser.js";
import {
  NONCE,
  RUN_A,
  RUN_B,
  liveRun,
  paneProps,
  recentRun,
  runCommand,
  snapshot,
  stubSession,
  type On,
} from "./stub.ts";

interface UiNode {
  type?: string;
  key?: string;
  props?: Record<string, unknown>;
  children?: Array<UiNode | string>;
}

function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return view.findAll({ type: "Text" }).then((list) => list.map((t) => t.text));
}

function inlineMeasure(node: UiNode | string): { text: string; width: number } {
  if (typeof node === "string") return { text: node, width: displayWidth(node) };
  if (node.type === "Text") {
    const text = (node.children ?? [])
      .map((c) => (typeof c === "string" ? c : inlineMeasure(c).text))
      .join("");
    return { text, width: displayWidth(text) };
  }
  if (node.type === "Button") {
    const hk = typeof node.props?.hotkey === "string" ? `${node.props.hotkey}: ` : "";
    const body =
      typeof node.props?.label === "string"
        ? node.props.label
        : (node.children ?? []).map((c) => inlineMeasure(c).text).join("");
    const text = hk + body;
    return { text, width: displayWidth(text) };
  }
  if (node.type === "Box") {
    const children = (node.children ?? []).map(inlineMeasure);
    const gap = Number(node.props?.columnGap ?? 0);
    const text = children.map((c) => c.text).join(" ".repeat(gap));
    const width =
      children.reduce((sum, c) => sum + c.width, 0) + Math.max(0, children.length - 1) * gap;
    return { text, width };
  }
  return { text: "", width: 0 };
}

function renderedRows(node: UiNode): Array<{ text: string; width: number }> {
  if (node.type === "Box" && node.props?.flexDirection === "column") {
    const rows: Array<{ text: string; width: number }> = [];
    for (const child of node.children ?? []) {
      if (
        typeof child !== "string" &&
        child.type === "Box" &&
        child.props?.flexDirection === "column"
      ) {
        rows.push(...renderedRows(child));
      } else {
        rows.push(inlineMeasure(child));
      }
    }
    return rows;
  }
  return [inlineMeasure(node)];
}

function recordText(runId: string, output: string, state = "running") {
  return [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: ${state} | tool: delegate | cwd: /work | run time: 5s (queued 0s)`,
    `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
    output,
    `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
  ].join("\n");
}

async function openMonitor($: Engine, on: On, opts: Parameters<typeof stubSession>[1] = {}) {
  const stub = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await runCommand($, "agy");
  await stub.clock.advance(400);
  return stub;
}

test("middle-page pager, paused reader bar, and active filter row fit 24..64 columns", async ($, on) => {
  let outputLines = ["one", "two", "three"];
  let updatedAt = 12_000;
  const activeRuns = Array.from({ length: 18 }, (_, i) =>
    liveRun({
      runId: `run_pg_${String(i).padStart(8, "0")}`,
      title: `Lane ${i} verification`,
      startedAt: 10_000 + i * 100,
      updatedAt,
    }),
  );
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns }),
    getRun: (args) => ({ text: recordText(String(args.run_id), outputLines.join("\n")) }),
  });

  // Advance to a middle page so BOTH Newer (`[`) and Older (`]`) buttons render.
  const listCheck = await $.ui.mount(paneProps(24, 14));
  await listCheck.press({ key: "agy-list-older" });
  await clock.advance(50);
  await listCheck.redraw();
  expect(await listCheck.find({ key: "agy-list-newer" })).toBeDefined();
  expect(await listCheck.find({ key: "agy-list-older" })).toBeDefined();
  for (const row of renderedRows((await listCheck.find({ type: "Box" })) as unknown as UiNode)) {
    expect(row.width, `list 24 cols row="${row.text}"`).toBeLessThanOrEqual(24);
  }
  await listCheck.unmount();

  // Check paused Output readerRow + activeFilterRow across narrow and wide panes.
  const setup = await $.ui.mount(paneProps(64, 24));
  await setup.press({ key: "agy-view-output" });
  await clock.advance(200);
  await setup.press({ key: "agy-follow" });
  outputLines = ["one", "two", "three", "four", "five"];
  updatedAt = 20_000;
  for (const run of activeRuns) run.updatedAt = updatedAt;
  await clock.advance(3_000);
  await setup.press({ key: "agy-search" });
  await setup.input({ key: "agy-search-input", text: "two", kind: "submit" });
  await clock.advance(50);
  await setup.unmount();

  for (const cols of [24, 30, 40, 44, 64]) {
    const pane = await $.ui.mount(paneProps(cols, 20));
    const pad = cols >= 44 ? 2 : 0;
    const inner = cols - pad;
    const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
    for (const row of renderedRows(root)) {
      expect(row.width, `output cols=${cols} row="${row.text}"`).toBeLessThanOrEqual(inner);
    }
    expect(await pane.find({ key: "agy-follow" })).toBeDefined();
    expect(await pane.find({ key: "agy-search-clear" })).toBeDefined();
    await pane.unmount();
  }
});

test("a run that finishes mid-flight triggers an immediate follow-up output fetch once the slow load lands", async ($, on) => {
  let finished = false;
  let fetchCount = 0;
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: finished ? [] : [liveRun({ runId: RUN_A, updatedAt: 12_000 })],
        recentRuns: finished ? [recentRun({ runId: RUN_A, status: "ok" })] : [],
      }),
    getRunDelayMs: () => (fetchCount === 0 ? 3_500 : 100),
    getRun: (args) => {
      fetchCount += 1;
      return {
        text: recordText(
          String(args.run_id),
          fetchCount === 1 ? "partial mid-flight output" : "FINAL COMPLETED OUTPUT",
          finished ? "completed" : "running",
        ),
      };
    },
  });

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });

  // After 1.5s, the run finishes; the 2s status poll sees completion while the 3.5s get_run is still in flight.
  await clock.advance(1_500);
  finished = true;
  await clock.advance(1_000);
  expect(fetchCount).toBe(0); // slow call #1 has not settled yet; no second call starved it

  // At 3.5s call #1 lands and immediately fires follow-up call #2 (100ms) without waiting 10s for idle poll!
  await clock.advance(1_500);
  await pane.redraw();
  expect(fetchCount).toBe(2);
  expect((await texts(pane)).join("\n")).toContain("FINAL COMPLETED OUTPUT");
  await pane.unmount();
});

test("switching runs or filters clears armed stop confirmation, and run search resets pagination", async ($, on) => {
  const runs = Array.from({ length: 10 }, (_, i) =>
    liveRun({
      runId: `run_nav_${String(i).padStart(8, "0")}`,
      title: i === 9 ? "Target alpha lane" : `Lane ${i}`,
      startedAt: 10_000 + i * 100,
    }),
  );
  const firstRun = runs[9]!.runId;
  const secondRun = runs[8]!.runId;
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: runs, recentRuns: [recentRun({ runId: RUN_B })] }),
  });

  const pane = await $.ui.mount(paneProps(64, 22));
  // Arm Stop on firstRun, switch to secondRun, then return to firstRun -> confirmation must be disarmed.
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-stop-confirm" })).toBeDefined();

  await pane.press({ key: `agy-run-${secondRun}` });
  await clock.advance(50);
  await pane.press({ key: `agy-run-${firstRun}` });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-stop-confirm" })).toBeUndefined();

  // Arm Stop again and switch filters -> confirmation must clear.
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(50);
  await pane.press({ key: "agy-filter-active" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-stop-confirm" })).toBeUndefined();

  // Move to page 2 of Active runs, then search for "Target alpha" -> resets cleanly to page 1.
  await pane.press({ key: "agy-list-older" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: `agy-run-${firstRun}` })).toBeUndefined();

  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", text: "Target alpha", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: `agy-run-${firstRun}` })).toBeDefined();
  await pane.unmount();
});
