// Regression coverage for monitor interaction invariants, scroll origin,
// search scoping, cell/row budgets, cross-surface rendering, and UI craft.
import { expect, test, type Engine } from "claude-code/testing";
import type { EngineInterface, UiScrollInput } from "claude-code";
import { displayWidth } from "../hooks/parser.js";
import { handleScroll, restoreReading } from "../hooks/ui/monitor.tsx";
import {
  NONCE,
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
  bandProps,
  header,
  liveRun,
  paneProps,
  recentRun,
  runCommand,
  snapshot,
  stubSession,
  toolCall,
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

async function joinedTexts(view: {
  findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>>;
}) {
  return (await texts(view)).join("");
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

function walkTree(node: UiNode | string, visit: (n: UiNode) => void): void {
  if (typeof node === "string") return;
  visit(node);
  for (const child of node.children ?? []) walkTree(child, visit);
}

function recordText(
  runId: string,
  over: { state?: string; files?: string[]; output?: string } = {},
) {
  const lines = [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: ${over.state ?? "running"} | tool: delegate | cwd: /work | run time: 5s (queued 0s)`,
  ];
  if (over.files) {
    lines.push(`[antigravity-mcp ${NONCE}] changed files (${over.files.length}):`);
    for (const f of over.files) lines.push(`[antigravity-mcp ${NONCE}]   ${f}`);
  }
  if (over.output !== undefined) {
    lines.push(
      `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
      over.output,
      `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
    );
  }
  return lines.join("\n");
}

async function openMonitor(
  $: Engine,
  on: On,
  opts: Parameters<typeof stubSession>[1] = {},
  cwd = "/work/pos-rail",
) {
  const stub = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd });
  await runCommand($, "agy");
  await stub.clock.advance(400);
  return stub;
}

test("scroll origin separates plugin follow/restore from person scroll and restores saved offsets", async ($, on) => {
  on("ui.scroll", () => ({}));
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        output: Array.from({ length: 30 }, (_, i) => `line-${i}`).join("\n"),
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Following the newest lines");

  // A plugin-origin scroll keeps following intact.
  await $.ui.scroll({
    component: "Pane",
    requestId: "antigravity-mcp",
    offset: 20,
    by: 20,
    bodyRows: 10,
    contentRows: 30,
    origin: { kind: "plugin", name: "antigravity-mcp" },
  });
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Following the newest lines");

  // Even after a denied plugin scroll in headless mode, the very next person scroll pauses and saves offset 7.
  await $.ui.scroll({
    component: "Pane",
    requestId: "antigravity-mcp",
    offset: 7,
    by: -3,
    bodyRows: 10,
    contentRows: 30,
    origin: { kind: "person" },
  });
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Paused");

  // Simulate the terminal engine delivering plugin-origin ui.scroll during restoreReading.
  const stateBag = new Map<string, unknown>([
    ["antigravity-mcp.monitorView", "output"],
    ["antigravity-mcp.selectedTask", RUN_A],
    ["antigravity-mcp.snapshot", snapshot({ activeRuns: [liveRun({ runId: RUN_A })] })],
    [
      "antigravity-mcp.outputReading",
      {
        [RUN_A]: {
          follow: false,
          offset: 7,
          pendingNew: 0,
          pendingExact: true,
          frozenLines: ["a"],
        },
      },
    ],
  ]);
  const scrollArgs: Array<Record<string, unknown>> = [];
  const deliveredOffsets: number[] = [];
  const keyOf = (k: string | { plugin: string; key: string }) =>
    typeof k === "string" ? k : `${k.plugin}.${k.key}`;
  const makeFakeEngine = (deny: boolean) => {
    const fake = {
      state: {
        get: async (k: string | { plugin: string; key: string }) => ({
          value: stateBag.get(keyOf(k)),
        }),
        set: async (k: string | { plugin: string; key: string }, v: unknown) => {
          stateBag.set(keyOf(k), v);
        },
      },
      ui: {
        scroll: async (args: { in?: string; to: unknown }) => {
          scrollArgs.push(args as Record<string, unknown>);
          if (deny) return { deny: "no-surface" };
          const ev: UiScrollInput = {
            component: "Pane",
            requestId: "antigravity-mcp",
            offset: 20,
            by: 20,
            bodyRows: 10,
            contentRows: 30,
            origin: { kind: "plugin", name: "antigravity-mcp" },
          };
          await handleScroll(fake, ev, (nextEv) => {
            deliveredOffsets.push(nextEv.offset);
            return {};
          });
          return {};
        },
      },
    } as unknown as EngineInterface;
    return fake;
  };

  // Denied restore cleans up pendingRestore so a later plugin scroll is not hijacked.
  const deniedEngine = makeFakeEngine(true);
  await restoreReading(deniedEngine, RUN_A);
  await handleScroll(
    deniedEngine,
    {
      component: "Pane",
      requestId: "antigravity-mcp",
      offset: 20,
      by: 20,
      bodyRows: 10,
      contentRows: 30,
      origin: { kind: "plugin", name: "antigravity-mcp" },
    },
    (nextEv) => {
      deliveredOffsets.push(nextEv.offset);
      return {};
    },
  );
  expect(deliveredOffsets).toEqual([20]);

  // Successful restore rewrites plugin-origin scroll to saved offset 7.
  deliveredOffsets.length = 0;
  scrollArgs.length = 0;
  await restoreReading(makeFakeEngine(false), RUN_A);
  expect(scrollArgs).toContainEqual({ in: "antigravity-mcp", to: "end" });
  expect(deliveredOffsets).toEqual([7]);

  // Saved offset 0 scrolls directly to "start" without jumping to "end".
  stateBag.set("antigravity-mcp.outputReading", {
    [RUN_A]: { follow: false, offset: 0, pendingNew: 0, pendingExact: true, frozenLines: ["a"] },
  });
  scrollArgs.length = 0;
  await restoreReading(makeFakeEngine(false), RUN_A);
  expect(scrollArgs).toContainEqual({ in: "antigravity-mcp", to: "start" });
  await pane.unmount();
});

test("switching away from a paused Output view does not double-count pending lines", async ($, on) => {
  let lines = ["one", "two", "three"];
  let updatedAt = 12_000;
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRun: (args) => ({ text: recordText(String(args.run_id), { output: lines.join("\n") }) }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.press({ key: "agy-follow" });
  await clock.advance(50);

  lines = ["one", "two", "three", "four", "five"];
  updatedAt = 20_000;
  await clock.advance(3_000);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Paused · 2 new lines");

  // Switch to Activity and back to Output with no new output produced.
  await pane.press({ key: "agy-view-activity" });
  await clock.advance(50);
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.redraw();
  const afterReturn = (await texts(pane)).join("\n");
  expect(afterReturn).toContain("Paused · 2 new lines");
  expect(afterReturn).not.toContain("4 new lines");
  await pane.unmount();
});

test("in-flight stop hides duplicate Stop and surfaces a toast when stopping another run", async ($, on) => {
  const { clock, toasts } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "Lane A" }),
          liveRun({ runId: RUN_B, title: "Lane B", startedAt: 9_000 }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-stop" });
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  await pane.redraw();
  // While A's stop is in flight, Stop button hides for A.
  expect(await pane.find({ key: "agy-stop" })).toBeUndefined();

  // Attempting to stop B while A's stop is still in flight surfaces a toast instead of silence.
  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(50);
  await pane.redraw();
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  expect(toasts.some((t) => t.includes("Waiting for another run's stop request"))).toBe(true);
  await pane.unmount();
});

test("a failed stop request on one active run does not block stopping another active run", async ($, on) => {
  let failCancel = true;
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "Lane A" }),
          liveRun({ runId: RUN_B, title: "Lane B", startedAt: 9_000 }),
        ],
      }),
    cancelRun: () =>
      failCancel ? { text: "bridge refused stop", isError: true } : { text: "cancel requested" },
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-stop" });
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Stop request failed");

  // Run A stayed active, yet Run B can be stopped immediately.
  failCancel = false;
  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(50);
  await pane.redraw();
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-stop-confirm" })).toBeDefined();
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  expect(mcpCalls.some((c) => c.tool === "cancel_run" && c.args?.run_id === RUN_B)).toBe(true);
  await pane.unmount();
});

test("search is scoped to the active view, persists on Enter submit, and clears on demand", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "Alpha lane", preview: "inspecting parser" }),
          liveRun({ runId: RUN_B, title: "Beta lane", startedAt: 9_000 }),
        ],
      }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        output: "intro line\nneedle match here\nclosing line",
        files: ["M src/deep/parser.ts (sha256:aaaa -> bbbb)", "A docs/report.md (sha256:cccc)"],
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));

  // Output search filters output WITHOUT hiding Beta lane in the Runs list above.
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", text: "needle", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeDefined();
  expect(await pane.find({ key: `agy-run-${RUN_B}` })).toBeDefined();
  const outFiltered = (await texts(pane)).join("\n");
  expect(outFiltered).toContain("needle match here");
  expect(outFiltered).not.toContain("closing line");

  // Pressing Enter commits the search: Input closes, active filter row stays with Clear.
  await pane.input({ key: "agy-search-input", text: "needle", kind: "submit" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-search-input" })).toBeUndefined();
  expect(await pane.find({ key: "agy-search-clear" })).toBeDefined();
  expect((await texts(pane)).join("\n")).toContain('Filter (output): "needle"');

  await pane.press({ key: "agy-search-clear" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("closing line");

  // Files search filters changed files.
  await pane.press({ key: "agy-view-files" });
  await clock.advance(200);
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", text: "parser", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  const filesShown = (await texts(pane)).join("\n");
  expect(filesShown).toContain("parser.ts");
  expect(filesShown).not.toContain("report.md");

  // Details search filters detail facts.
  await pane.press({ key: "agy-view-details" });
  await clock.advance(200);
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", text: "gemini-4", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("model: gemini-4-neon-high");
  await pane.unmount();
});

test("row budgets hold across 24..64 columns, root files do not duplicate, and fitting lists omit pagers", async ($, on) => {
  const { clock } = await openMonitor(
    $,
    on,
    {
      status: () =>
        snapshot({
          activeRuns: [
            liveRun({
              runId: RUN_A,
              title: "A".repeat(78),
              mode: "accept-edits",
            }),
            liveRun({
              runId: RUN_B,
              title: "Second lane",
              startedAt: 9_000,
            }),
          ],
        }),
      getRun: (args) => ({
        text: recordText(String(args.run_id), {
          files: [
            "M README.md (sha256:aaaa -> bbbb)",
            "A src/very/deep/nested/directory/extraordinarily-long-component-filename.tsx (sha256:cccc)",
          ],
        }),
      }),
    },
    "/work/super-long-repository-project-name-here",
  );

  for (const cols of [24, 30, 40, 44, 64]) {
    const pane = await $.ui.mount(paneProps(cols, 22));
    // In narrow widths (< 40), open the selected run from the list first.
    if (!(await pane.find({ key: "agy-view-files" }))) {
      await pane.press({ key: `agy-run-${RUN_A}` });
      await clock.advance(50);
      await pane.redraw();
    }
    await pane.press({ key: "agy-view-files" });
    await clock.advance(150);
    await pane.press({ key: "agy-stop" });
    await clock.advance(50);
    await pane.redraw();

    const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
    const pad = cols >= 44 ? 2 : 0;
    const inner = cols - pad;
    for (const row of renderedRows(root)) {
      expect(row.width, `cols=${cols} row="${row.text}"`).toBeLessThanOrEqual(inner);
    }
    expect(await pane.find({ key: "agy-stop-confirm" })).toBeDefined();
    const cancelBtn = await pane.find({ key: "agy-stop-cancel" });
    expect(cancelBtn).toBeDefined();
    expect(cancelBtn?.props.dimColor).toBe(true);
    expect(cancelBtn?.props.autoFocus).toBe(true);

    // Root file README.md renders its basename once, never "README.md README.md".
    const readmeRow = renderedRows(root).find((r) => r.text.includes("README.md"));
    expect(readmeRow).toBeDefined();
    expect(readmeRow!.text.match(/README\.md/g)).toHaveLength(1);

    // Cancel stop before next width check.
    await pane.press({ key: "agy-stop-cancel" });
    await pane.unmount();
  }

  // Two runs fit without a pager in roomy 64x16 (idealList = 2).
  const fitPane = await $.ui.mount(paneProps(64, 16));
  await fitPane.press({ key: "agy-view-activity" });
  await clock.advance(50);
  await fitPane.redraw();
  expect(await fitPane.find({ key: `agy-run-${RUN_A}` })).toBeDefined();
  expect(await fitPane.find({ key: `agy-run-${RUN_B}` })).toBeDefined();
  expect(await fitPane.find({ key: "agy-list-older" })).toBeUndefined();
  expect(await fitPane.find({ key: "agy-list-newer" })).toBeUndefined();
  await fitPane.unmount();
});

test("desktop omits terminal overflowY scroll, 14-row terminal preserves scroll space, and Details stays complete", async ($, on) => {
  const longPrompt = `${"word ".repeat(320)}END_OF_PROMPT_SENTINEL`;
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon-high | run: ${RUN_A} | state: running`, "dispatched"),
  }));
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "Lane A" }),
          liveRun({ runId: RUN_B, title: "Lane B", startedAt: 9_000 }),
        ],
      }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        output: Array.from({ length: 40 }, (_, i) => `out-${i}`).join("\n"),
        files: Array.from({ length: 12 }, (_, i) => `M src/file-${i}.ts (sha256:aaaa -> bbbb)`),
      }),
    }),
  });
  await toolCall($, {
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-long-wrap",
    title: "Lane A",
    prompt: longPrompt,
  });
  await clock.advance(300);

  // Desktop surface: no overflowY: "scroll", semantic semibold weight + tabular numbers present.
  const desktop = await $.ui.mount(paneProps(64, 18, "dock", "desktop"));
  await desktop.press({ key: "agy-view-output" });
  await clock.advance(200);
  await desktop.redraw();
  const dRoot = (await desktop.find({ type: "Box" })) as unknown as UiNode;
  let hasScrollBox = false;
  let hasSemiboldWeight = false;
  let hasTabular = false;
  walkTree(dRoot, (n) => {
    if (n.props?.overflowY === "scroll") hasScrollBox = true;
    if (n.type === "Text" && n.props?.weight === "semibold") hasSemiboldWeight = true;
    if (n.type === "Text" && n.props?.tabular === true) hasTabular = true;
  });
  expect(hasScrollBox, "desktop should omit overflowY=scroll").toBe(false);
  expect(hasSemiboldWeight, "pane headings should declare weight=semibold").toBe(true);
  expect(hasTabular, "pane timers/counts should carry tabular=true").toBe(true);
  await desktop.unmount();

  // Narrow 30-col scrollable terminal Details renders the entire captured prompt without a 40-row cap.
  const narrow = await $.ui.mount(paneProps(30, 20));
  await narrow.press({ key: "agy-view-details" });
  await clock.advance(200);
  await narrow.redraw();
  expect((await texts(narrow)).join("\n")).toContain("END_OF_PROMPT_SENTINEL");
  await narrow.unmount();

  // Tight 14-row terminal pane on Files with search open stays on Files with an overflowY scroll box.
  const tight = await $.ui.mount(paneProps(64, 14));
  await tight.press({ key: "agy-view-files" });
  await clock.advance(200);
  await tight.press({ key: "agy-search" });
  await clock.advance(50);
  await tight.redraw();
  const tRoot = (await tight.find({ type: "Box" })) as unknown as UiNode;
  let scrollers = 0;
  walkTree(tRoot, (n) => {
    if (n.props?.overflowY === "scroll") scrollers += 1;
  });
  expect(scrollers).toBe(1);
  expect((await texts(tight)).join("\n")).toContain("file-0.ts");
  await tight.unmount();
});

test("idle pane still exposes BRIDGE info, terminal Activity shows OUTCOME, and Spinner defaults off", async ($, on) => {
  let spinnerSuffix: unknown = "unchanged";
  on("ui.render", { component: "Spinner" }, (_$, e) => {
    spinnerSuffix = (e.props as { suffix?: unknown }).suffix;
    return { type: "Text", props: {}, children: ["Working"] };
  });

  // Idle bridge: no runs, yet BRIDGE and default model are visible.
  let recent: Array<Record<string, unknown>> = [];
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [], recentRuns: recent }),
  });
  const idle = await $.ui.mount(paneProps(64, 24));
  const idleText = (await texts(idle)).join("\n");
  expect(idleText).toContain("BRIDGE");
  expect(idleText).toContain("default model: gemini-4-neon-high");
  await idle.unmount();

  // Completed run shows OUTCOME instead of NOW / "No activity text reported".
  recent = [recentRun({ runId: RUN_B, status: "error", error: "quota exhausted" })];
  await clock.advance(12_000);
  const done = await $.ui.mount(paneProps(64, 24));
  await done.press({ key: "agy-filter-completed" });
  await clock.advance(50);
  await done.redraw();
  const doneText = (await texts(done)).join("\n");
  expect(doneText).toContain("OUTCOME");
  expect(doneText).toContain("quota exhausted");
  expect(doneText).not.toContain("No activity text reported");
  await done.unmount();

  // Default (omitted) options keep Spinner untouched even with active runs.
  const spin = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "Spinner",
    requestId: "spin-default",
    surface: "terminal",
    viewport: { columns: 100, rows: 30 },
    props: { word: "Working", message: null, suffix: "...", mode: "tool-use" },
  });
  expect(spinnerSuffix).toBe("...");
  await spin.unmount();
});

test("copy forwards surface + toasts, band/widget grammar is right, and Button owns dimColor", async ($, on) => {
  let attentionCount = 1;
  const { clock, copyEvents, toasts } = await openMonitor($, on, {
    copyResult: { isCopied: true },
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A, mode: "accept-edits" })],
        recentRuns: Array.from({ length: attentionCount }, (_, i) =>
          recentRun({
            runId: `run_err_${String(i).padStart(8, "0")}`,
            status: "error",
            error: "failed",
            finishedAt: 20_000 + i,
          }),
        ),
      }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        files: ["A docs/report.md (sha256:cccc)"],
      }),
    }),
  });

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-files" });
  await clock.advance(200);
  await pane.redraw();

  // Button carries dimColor directly (not child Text) for interactive hover brightening.
  for (const key of ["agy-file-0", "agy-search", "agy-help"]) {
    const btn = await pane.find({ key });
    expect(btn?.props.dimColor, key).toBe(true);
    const child = btn?.children?.[0] as UiNode | undefined;
    expect(child?.props?.dimColor, `${key} child`).toBeUndefined();
  }

  await pane.press({ key: "agy-file-0" });
  await clock.advance(50);
  expect(copyEvents).toContainEqual({ text: "docs/report.md", surface: "terminal" });
  expect(toasts.some((t) => t.includes("Copied report.md"))).toBe(true);
  await pane.unmount();

  // Widget pluralization: 1 needs attention vs 2 need attention.
  const w1 = await $.ui.mount(paneProps(40, 4, "widget"));
  expect(await joinedTexts(w1)).toContain("1 needs attention");
  await w1.unmount();

  attentionCount = 2;
  await clock.advance(3_000);
  const w2 = await $.ui.mount(paneProps(40, 4, "widget"));
  expect(await joinedTexts(w2)).toContain("2 need attention");
  await w2.unmount();

  // Closed monitor: AbovePrompt band renders with exact dot spacing and pluralization.
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await clock.advance(100);
  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  const bandLine = await joinedTexts(band);
  expect(bandLine).toContain("AGY · 1 active");
  expect(bandLine).toContain("2 need attention");
  await band.unmount();
});

test("running ToolUse pauses 10 Hz shimmer while the monitor pane is open", async ($, on) => {
  let invalidations = 0;
  on("ui.invalidate", (_$, e, next) => {
    if (e.event === "ui.render") invalidations += 1;
    return next(e);
  });
  let sleepFn: ((ms: number) => Promise<void>) | null = null;
  on("tool.call", async () => {
    if (sleepFn) await sleepFn(5_000);
    return { result: "ok" };
  });
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, startedAt: 10_400 })] }),
  });
  sleepFn = (ms) => clock.sleep(ms);
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-open", prompt: "audit" });
  await clock.advance(3_000);

  // While pane is open, ToolUse renders static progress without braille spinner or 10 Hz invalidates.
  invalidations = 0;
  const openRow = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-open",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-open",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "audit" },
      isRunning: true,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  });
  const openText = await joinedTexts(openRow);
  expect(openText).toContain("agy | running");
  expect(openText).not.toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷]/);
  await clock.advance(500);
  expect(invalidations).toBe(0);
  await openRow.unmount();

  await clock.advance(3_000);
  await call;
});

test("running ToolUse on Desktop skips dark-palette terminal shimmer even when the pane is closed", async ($, on) => {
  let invalidations = 0;
  on("ui.invalidate", (_$, e, next) => {
    if (e.event === "ui.render") invalidations += 1;
    return next(e);
  });
  let sleepFn: ((ms: number) => Promise<void>) | null = null;
  on("tool.call", async () => {
    if (sleepFn) await sleepFn(5_000);
    return { result: "ok" };
  });
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, startedAt: 10_000 })] }),
  });
  sleepFn = (ms) => clock.sleep(ms);
  await $.session.start({ surface: "desktop", isInteractive: true, cwd: "/work/pos-rail" });
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-desk", prompt: "audit" });
  await clock.advance(1_000);

  invalidations = 0;
  const desktopRow = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-desk",
    surface: "desktop",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-desk",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "audit" },
      isRunning: true,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  });
  const desktopText = await joinedTexts(desktopRow);
  expect(desktopText).toContain("agy | running");
  expect(desktopText).not.toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷]/);
  await clock.advance(500);
  expect(invalidations).toBe(0);
  await desktopRow.unmount();

  await clock.advance(5_000);
  await call;
});

test("background output polling reuses an in-flight load for the same run without starving it", async ($, on) => {
  let updatedAt = 12_000;
  let statusPolls = 0;
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () => {
      statusPolls += 1;
      updatedAt += 1_000;
      return snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] });
    },
    getRunDelayMs: () => 4_500,
    getRun: (args) => ({
      text: recordText(String(args.run_id), { output: "slow output payload landed" }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  const statusBefore = statusPolls;
  mcpCalls.length = 0;

  // Opening Output starts one slow (4.5s) get_run; multiple 2s status polls fire while it is pending.
  await pane.press({ key: "agy-view-output" });
  await clock.advance(4_000);
  expect(statusPolls - statusBefore).toBeGreaterThanOrEqual(2);
  expect(mcpCalls.filter((c) => c.tool === "get_run")).toHaveLength(1);

  // When the 4.5s load settles, it is NOT discarded and populates the view cleanly.
  await clock.advance(600);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("slow output payload landed");
  await pane.unmount();
});

test("paused Output error path keeps search filtering and non-scrolling bounds intact", async ($, on) => {
  let fail = false;
  let updatedAt = 12_000;
  const lines = [
    ...Array.from({ length: 18 }, (_, i) => `beta other line ${i}`),
    "alpha needle line",
    "gamma closing line",
  ];
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRun: (args) =>
      fail
        ? { text: "transient bridge error", isError: true }
        : { text: recordText(String(args.run_id), { output: lines.join("\n") }) },
  });

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.press({ key: "agy-follow" });
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", text: "needle", kind: "submit" });
  await clock.advance(50);

  // Trigger a load error while paused with an active search filter.
  fail = true;
  updatedAt = 20_000;
  await clock.advance(3_000);
  await pane.redraw();
  const errored = (await texts(pane)).join("\n");
  expect(errored).toContain("Could not load output: transient bridge error");
  expect(errored).toContain("not the worker's output");
  expect(errored).toContain('1 of the last 20 line(s) match "needle"');
  expect(errored).toContain("alpha needle line");
  expect(errored).not.toContain("beta other line 0");

  // Clear search and verify non-scrolling surface (desktop) bounds frozen error rows to bodyRows.
  await pane.press({ key: "agy-search-clear" });
  await clock.advance(50);
  await pane.unmount();

  const desktop = await $.ui.mount(paneProps(64, 14, "dock", "desktop"));
  const deskText = (await texts(desktop)).join("\n");
  expect(deskText).toContain("Could not load output: transient bridge error");
  expect(deskText).toContain("earlier line(s) not shown in this pane");
  expect(deskText).toContain("gamma closing line");
  expect(deskText).not.toContain("beta other line 0");
  await desktop.unmount();
});

test("paused Output error path keeps Resume follow and v hotkey when frozen output is empty", async ($, on) => {
  on("ui.scroll", () => ({}));
  let fail = false;
  let updatedAt = 12_000;
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRun: (args) =>
      fail
        ? { text: "bridge offline", isError: true }
        : { text: recordText(String(args.run_id), { output: "" }) },
  });

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  // Pause via person scroll while output is still empty (frozenLines = []).
  await $.ui.scroll({
    component: "Pane",
    requestId: "antigravity-mcp",
    offset: 0,
    by: -1,
    bodyRows: 10,
    contentRows: 1,
    origin: { kind: "person" },
  });

  fail = true;
  updatedAt = 20_000;
  await clock.advance(3_000);
  await pane.redraw();

  const errored = (await texts(pane)).join("\n");
  expect(errored).toContain("Could not load output: bridge offline");
  expect(errored).toContain("not the worker's output");
  const followBtn = await pane.find({ key: "agy-follow" });
  expect(followBtn).toBeDefined();
  expect(followBtn?.props.hotkey).toBe("v");
  expect(followBtn?.text).toContain("Resume follow");
  await pane.unmount();
});

function minimumHeight(node: UiNode | string): number {
  if (typeof node === "string" || node.type !== "Box") return 1;
  if (node.props?.overflowY === "scroll") return 1;
  const heights = (node.children ?? []).map(minimumHeight);
  return node.props?.flexDirection === "column"
    ? heights.reduce((a, b) => a + b, 0)
    : Math.max(0, ...heights);
}

test("Output fits the available rows and columns on both surfaces, even after shrinking", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ title: "Checking 重い 🧭" })] }),
    getRun: () => ({
      text: recordText(RUN_A, {
        output: Array.from({ length: 205 }, (_, i) => `line ${i}`).join("\n"),
      }),
    }),
  });
  const opened = await $.ui.mount(paneProps(64, 8));
  await opened.press({ key: "agy-view-output" });
  await clock.advance(150);
  await opened.unmount();
  for (const surface of ["terminal", "desktop"] as const) {
    for (const [cols, rows] of [
      [0, 0],
      [12, 4],
      [16, 8],
      [24, 8],
      [32, 12],
      [64, 8],
      [80, 14],
      [120, 24],
    ] as const) {
      const pane = await $.ui.mount(paneProps(cols, rows, "dock", surface));
      const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
      const label = `${surface} ${cols}×${rows}`;
      expect(minimumHeight(root), label).toBeLessThanOrEqual(rows);
      for (const row of renderedRows(root)) {
        expect(row.width, label + " " + row.text).toBeLessThanOrEqual(cols - (cols >= 44 ? 2 : 0));
      }
      if (cols >= 16) {
        expect(await pane.find({ key: "agy-follow" }), label).toBeDefined();
        expect((await texts(pane)).join("|"), label).toContain("line 204");
        if (cols === 16) expect(await pane.find({ key: "agy-view-more" })).toBeDefined();
      }
      await pane.unmount();
    }
  }
});
