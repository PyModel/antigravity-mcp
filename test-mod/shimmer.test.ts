// Braille spinner + blue shimmer animation across AbovePrompt, ToolUse, ToolGroup, and Pane.
import { expect, test } from "claude-code/testing";
import {
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
  bandProps,
  header,
  liveRun,
  paneProps,
  recentRun,
  snapshot,
  stubSession,
} from "./stub.ts";

const BRAILLE_SET = new Set(["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"]);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/;

interface TextEntry {
  text: string;
  props?: Record<string, unknown>;
}

async function textEntries(view: {
  findAll: (q: {
    type: "Text";
  }) => Promise<Array<{ text: string; props?: Record<string, unknown> }>>;
}): Promise<TextEntry[]> {
  return (await view.findAll({ type: "Text" })).map((n) => ({ text: n.text, props: n.props }));
}

function spinnerEntry(entries: TextEntry[]) {
  return entries.find((e) => e.text.length >= 1 && BRAILLE_SET.has(e.text[0] ?? ""));
}

function shimmerEntries(entries: TextEntry[]) {
  return entries.filter((e) => {
    const c = e.props?.color;
    return typeof c === "string" && HEX_COLOR_RE.test(c) && c !== "#cfd4dc";
  });
}

test("AbovePrompt renders braille spinner and blue shimmer while active, preserves error color, and animates across clock ticks", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A, startedAt: 10_000 })],
        recentRuns: [
          recentRun({
            runId: RUN_B,
            status: "error",
            error: "agy exited 2",
            finishedAt: 10_200,
          }),
        ],
      }),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate | lane: write | priority: normal | cwd: /work | running: 0s (queued 0s)`,
    ),
  }));

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-shimmer-band",
    prompt: "lane_id=rw",
    background: true,
  });
  await clock.advance(400);

  const band = await $.ui.mount({ ...bandProps({ bodyColumns: 90 }), surface: "terminal" });
  const frame0 = await textEntries(band);
  const sp0 = spinnerEntry(frame0);
  expect(sp0).toBeDefined();
  expect(sp0?.props?.color).toBe("#cfd4dc");
  expect(shimmerEntries(frame0).length).toBeGreaterThan(0);

  // Error badge stays semantic `error` alongside the blue shimmer.
  const errBadge = frame0.find((e) => e.text === "1 needs a look");
  expect(errBadge?.props?.color).toBe("error");

  const joined0 = frame0.map((e) => e.text).join("");
  expect(joined0).toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷] AGY 1 running \| 1 needs a look \| lane_id=rw/);

  // Advance by 1 frame (100ms): ui.invalidate redraws with the next orbit glyph.
  await clock.advance(100);
  const frame1 = await textEntries(band);
  const sp1 = spinnerEntry(frame1);
  expect(sp1?.text).not.toBe(sp0?.text);

  // Advance several frames: shimmer color distribution across the bar moves.
  const palette0 = shimmerEntries(frame0)
    .map((e) => `${e.text}:${String(e.props?.color)}`)
    .join("|");
  await clock.advance(500);
  const frame2 = await textEntries(band);
  const palette2 = shimmerEntries(frame2)
    .map((e) => `${e.text}:${String(e.props?.color)}`)
    .join("|");
  expect(palette2).not.toBe(palette0);
  await band.unmount();

  // Narrow widths still fit strictly within bodyColumns - button width.
  for (const width of [30, 36, 50]) {
    const narrow = await $.ui.mount({ ...bandProps({ bodyColumns: width }), surface: "terminal" });
    const narrowText = (await textEntries(narrow)).map((e) => e.text).join("");
    const btnCols = width < 32 ? 9 : 16;
    expect(narrowText.length).toBeLessThanOrEqual(width - btnCols);
    await narrow.unmount();
  }
});

test("Pane and widget render spinner and shimmer while active and stop cleanly when idle", async ($, on) => {
  let active = true;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: active ? [liveRun({ runId: RUN_A, startedAt: 10_000 })] : [],
        recentRuns: active ? [] : [recentRun({ runId: RUN_A, status: "ok", finishedAt: 12_000 })],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  const activeEntries = await textEntries(pane);
  const sp0 = spinnerEntry(activeEntries);
  expect(sp0?.props?.color).toBe("#cfd4dc");
  expect(shimmerEntries(activeEntries).length).toBeGreaterThan(0);

  await clock.advance(100);
  const nextEntries = await textEntries(pane);
  expect(spinnerEntry(nextEntries)?.text).not.toBe(sp0?.text);
  await pane.unmount();

  const widget = await $.ui.mount(paneProps(40, 6, "widget"));
  const wEntries = await textEntries(widget);
  expect(spinnerEntry(wEntries)?.props?.color).toBe("#cfd4dc");
  expect(shimmerEntries(wEntries).length).toBeGreaterThan(0);
  expect(wEntries.map((e) => e.text).join("")).toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷] AGY 1 running/);
  await widget.unmount();

  // Once the run completes, spinner and hex shimmer disappear on both pane and widget.
  active = false;
  await clock.advance(2_100);
  const idlePane = await $.ui.mount(paneProps(64, 24));
  const idleEntries = await textEntries(idlePane);
  expect(spinnerEntry(idleEntries)).toBeUndefined();
  expect(shimmerEntries(idleEntries)).toEqual([]);
  await idlePane.unmount();

  const idleWidget = await $.ui.mount(paneProps(40, 6, "widget"));
  const idleW = await textEntries(idleWidget);
  expect(spinnerEntry(idleW)).toBeUndefined();
  expect(shimmerEntries(idleW)).toEqual([]);
  expect(idleW.map((e) => e.text).join("")).toContain("AGY idle");
  await idleWidget.unmount();
});

test("screen-reader mode omits braille spinner and hex shimmer across all active surfaces", async ($, on) => {
  const { clock } = stubSession(on, {
    screenReader: true,
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, startedAt: 10_000 })] }),
  });
  on("tool.call", async () => {
    await clock.sleep(5_000);
    return { result: "ok" };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-sr-anim", prompt: "audit" });
  await clock.advance(500);

  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  const bandEntries = await textEntries(band);
  expect(spinnerEntry(bandEntries)).toBeUndefined();
  expect(shimmerEntries(bandEntries)).toEqual([]);
  expect(bandEntries.map((e) => e.text).join("")).toMatch(/^AGY 1 running, /);
  await band.unmount();

  const toolRow = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-sr-anim",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-sr-anim",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "audit" },
      isRunning: true,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  });
  const rowEntries = await textEntries(toolRow);
  expect(spinnerEntry(rowEntries)).toBeUndefined();
  expect(shimmerEntries(rowEntries)).toEqual([]);
  expect(rowEntries.map((e) => e.text).join("")).toMatch(/^agy, running/);
  await toolRow.unmount();

  await $.command.run({ command: "agy", args: "" });
  const pane = await $.ui.mount(paneProps(64, 24));
  const paneEntries = await textEntries(pane);
  expect(spinnerEntry(paneEntries)).toBeUndefined();
  expect(shimmerEntries(paneEntries)).toEqual([]);
  await pane.unmount();

  await clock.advance(5_000);
  await call;
});

test("ToolUse keeps success token color while shimmering active state and drops shimmer once completed", async ($, on) => {
  let done = false;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: done ? [] : [liveRun({ runId: RUN_A, startedAt: 10_000, tokens: 1800 })],
        recentRuns: done ? [recentRun({ runId: RUN_A })] : [],
      }),
  });
  on("tool.call", async () => {
    await clock.sleep(2_000);
    done = true;
    return {
      result: header(
        `model: gemini-4-neon-high | run: ${RUN_A} | tokens: 2100`,
        "completed cleanly",
      ),
    };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const pending = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-tok", prompt: "check" });
  await clock.advance(600);

  const activeRow = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-tok",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-tok",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "check" },
      isRunning: true,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  });
  const activeEntries = await textEntries(activeRow);
  expect(spinnerEntry(activeEntries)?.props?.color).toBe("#cfd4dc");
  expect(shimmerEntries(activeEntries).length).toBeGreaterThan(0);
  const tokNode = activeEntries.find((e) => e.text === "1.8k tok");
  expect(tokNode?.props?.color).toBe("success");
  await activeRow.unmount();

  await clock.advance(2_000);
  await pending;

  const doneRow = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: "tu-tok",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: "tu-tok",
      tool: PLUGIN_DELEGATE,
      input: { prompt: "check" },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
    },
  });
  const doneEntries = await textEntries(doneRow);
  expect(spinnerEntry(doneEntries)).toBeUndefined();
  expect(shimmerEntries(doneEntries)).toEqual([]);
  await doneRow.unmount();
});
