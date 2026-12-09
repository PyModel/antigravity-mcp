// The AGY monitor pane: layout tiers, tabs, inspection, refresh discipline.
import { expect, test } from "claude-code/testing";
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

const ESC = String.fromCharCode(27);

function recordText(
  runId: string,
  over: { state?: string; files?: string[]; output?: string } = {},
) {
  const lines = [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: ${over.state ?? "done"} | tool: delegate | lane: write | priority: normal | model: gemini-4-neon-high | cwd: /work/very/long/workspace/path/for/the/project | run time: 5s (queued 0s) | tokens: 2100`,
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

interface UiNode {
  type?: string;
  props?: Record<string, unknown>;
  children?: Array<UiNode | string>;
}

const WIDE_SEG =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
const WIDE_CHAR_RE =
  /^[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]$/u;

function termWidth(str: string): number {
  const segs = WIDE_SEG ? [...WIDE_SEG.segment(str)].map((s) => s.segment) : [...str];
  let w = 0;
  for (const g of segs) {
    if (!g || /^[\p{Mn}\p{Me}\u200d\ufe00-\ufe0f]+$/u.test(g)) continue;
    const isWideEmoji =
      /\p{Extended_Pictographic}/u.test(g) && /\ufe0f|[\u{1f000}-\u{1ffff}]/u.test(g);
    const first = [...g][0] ?? "";
    w += isWideEmoji || WIDE_CHAR_RE.test(first) ? 2 : 1;
  }
  return w;
}

function inlineMeasure(node: UiNode | string): { text: string; width: number } {
  if (typeof node === "string") return { text: node, width: termWidth(node) };
  if (node.type === "Text") {
    const text = (node.children ?? [])
      .map((c) => (typeof c === "string" ? c : inlineMeasure(c).text))
      .join("");
    return { text, width: termWidth(text) };
  }
  if (node.type === "Button") {
    const hk = typeof node.props?.hotkey === "string" ? `${node.props.hotkey}: ` : "";
    const body =
      typeof node.props?.label === "string"
        ? node.props.label
        : (node.children ?? []).map((c) => inlineMeasure(c).text).join("");
    const text = hk + body;
    return { text, width: termWidth(text) };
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

async function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return (await view.findAll({ type: "Text" })).map((t) => t.text);
}

test("/agy opens a focused 64-column monitor and starts no work and no model turn", async ($, on) => {
  const { clock, opens, mcpCalls } = stubSession(on, { status: () => snapshot() });
  const toolCalls: string[] = [];
  on("tool.call", (_$, e) => {
    toolCalls.push(e.tool);
    return { result: "ok" };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(300);
  expect(opens[0]).toMatchObject({ id: "antigravity-mcp", focus: true, columns: 64, rows: 8 });
  expect(opens[0].closeOnEscape).toBeUndefined();

  const pane = await $.ui.mount(paneProps(64, 20));
  await pane.press({ key: "agy-refresh" });
  await pane.press({ key: "agy-tab-models" });
  await pane.press({ key: "agy-refresh" });
  await clock.advance(1000);
  expect(toolCalls).toEqual([]);
  expect(new Set(mcpCalls.map((c) => c.tool))).toEqual(new Set(["agy_status"]));
  expect(await pane.find({ key: "agy-pin" })).toBeUndefined();
  await pane.unmount();
});

test("wide Live: identity, transport and freshness, tabs, the task table and the selected detail", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ startedAt: 9_000 })],
        recentRuns: [
          recentRun({ runId: RUN_B, status: "error", error: "agy exited 2: quota exhausted" }),
        ],
      }),
  });
  on("tool.call", () => ({
    result: `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work/apps/api | running: 0s (queued 0s)`,
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-w",
    prompt: "Refactor the session refresh path so a late token reply cannot overwrite a newer one",
    background: true,
  });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  const all = await texts(pane);
  const rows = renderedRows((await pane.find({ type: "Box" })) as unknown as UiNode);
  const rowTexts = rows.map((r) => r.text);
  expect(rowTexts[0]).toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷] AGY antigravity-mcp 2\.2\.0 \| agy 1\.5\.26$/);
  expect(all).toContain("connected");
  expect(all).toContain("live");
  expect(all.some((t) => /^  ID +TASK +STATE +ELAPSED$/.test(t))).toBe(true);
  // Selected row: marker+short id in green, title in bright white, state and elapsed colored.
  expect(all).toContain("> 9f2c1a");
  expect(all.some((t) => t.startsWith(" Refactor the session"))).toBe(true);
  expect(all).toContain("  0a0b0c");
  expect(all).toContain("failed     ");
  // Detail: whole name wrapped, animated progress segments, workspace, honest call outcome.
  expect(all.some((t) => t.includes("cannot overwrite a newer one"))).toBe(true);
  expect(
    rowTexts.some((r) =>
      /^[⣾⣽⣻⢿⡿⣟⣯⣷] running \| step 3 tool_call \| elapsed \d+s \| 1\.8k tok$/.test(r),
    ),
  ).toBe(true);
  expect(all).toContain("1.8k tok");
  expect(all.some((t) => t === "workspace /work/apps/api")).toBe(true);
  expect(
    all.some((t) => t.includes("call returned a run id; the run goes on in the background")),
  ).toBe(true);
  // Every rendered row fits the body (64 cols minus border & padding = 60);
  // the selected task's whole name wraps onto separate physical rows.
  for (const r of rows) {
    expect(r.width).toBeLessThanOrEqual(60);
  }
  const titleLines = all.filter(
    (t) =>
      t.startsWith("Refactor the session refresh path") ||
      t.includes("cannot overwrite a newer one"),
  );
  expect(titleLines.length).toBe(2);
  await pane.unmount();
});

test("medium and compact widths keep task and state; full detail stays on the selected task", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ state: "queued", stepIndex: 0, startedAt: undefined }),
          liveRun({ runId: "run_m1abe_11112222", tool: "deep_search", startedAt: 9_500 }),
        ],
        recentRuns: [recentRun({ status: "error", error: "interrupted by stop" })],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const medium = await $.ui.mount(paneProps(50, 20));
  const m = await texts(medium);
  expect(m.some((t) => /ID +TASK/.test(t))).toBe(false);
  expect(m).toContain("queued");
  expect(m.some((t) => t === "interrupted")).toBe(true);
  for (const t of m) expect(t.length).toBeLessThanOrEqual(48);
  await medium.unmount();

  const compact = await $.ui.mount(paneProps(34, 20));
  const c = await texts(compact);
  expect(c).toContain("wait");
  expect(c).toContain("intr");
  for (const t of c) expect(t.length).toBeLessThanOrEqual(34);
  expect(await compact.find({ key: "agy-tab-history" })).toBeDefined(); // the host draws "2: "
  expect(await compact.find({ type: "Text", text: "Hist" })).toBeDefined();
  await compact.unmount();
});

test("short panes keep events, metadata, finished rows and selection inside the scrolling body", async ($, on) => {
  let step = 3;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({
            stepIndex: step,
            updatedAt: 10_000 + step * 1000,
            preview: `step ${step} work`,
          }),
        ],
        recentRuns: [
          recentRun({ runId: "run_a_00000001" }),
          recentRun({ runId: "run_a_00000002" }),
          recentRun({ runId: "run_a_00000003", status: "error", error: "boom" }),
        ],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  for (step = 3; step <= 6; step += 1) await clock.advance(2100);

  const tall = await $.ui.mount(paneProps(64, 30));
  const t = await texts(tall);
  expect(t.filter((x) => / s\d+ tool_call: step \d+ work$/.test(x)).length).toBe(3);
  await tall.unmount();

  const short = await $.ui.mount(paneProps(64, 8));
  const shortRoot = (await short.find({ type: "Box" })) as unknown as UiNode;
  expect(
    (shortRoot.children ?? []).some(
      (c) => typeof c !== "string" && c.type === "Box" && c.props?.overflowY === "scroll",
    ),
  ).toBe(true);
  const s = await texts(short);
  expect(s.some((x) => / s\d+ tool_call: /.test(x))).toBe(true);
  expect(s.some((x) => x.includes("run 9f2c1a"))).toBe(true);
  expect(s.some((x) => x.startsWith("> 9f2c1a"))).toBe(true);
  expect(renderedRows(shortRoot).some((r) => /^[⣾⣽⣻⢿⡿⣟⣯⣷] running \|/.test(r.text))).toBe(true);
  expect(await short.find({ key: "agy-inspect" })).toBeDefined();
  await short.unmount();
});

test("selection is keyed by run id: it survives refreshes and the run finishing", async ($, on) => {
  let done = false;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: done ? [] : [liveRun()],
        recentRuns: [
          recentRun(),
          ...(done ? [recentRun({ runId: RUN_A, finishedAt: 20_000, startedAt: 10_000 })] : []),
        ],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-task-${RUN_B}` });
  expect((await texts(pane)).some((t) => t.startsWith("> 0a0b0c"))).toBe(true);
  await clock.advance(10_500);
  await pane.redraw();
  expect((await texts(pane)).some((t) => t.startsWith("> 0a0b0c"))).toBe(true);

  await pane.press({ key: `agy-task-${RUN_A}` });
  done = true;
  await clock.advance(10_500);
  await pane.redraw();
  const after = await texts(pane);
  expect(after.some((t) => t.startsWith("> 9f2c1a"))).toBe(true);
  expect(after).toContain("done");
  await pane.unmount();
});

test("Inspect loads the record: files this run changed, relative words, long paths kept at their end", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun()] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        files: [
          "M src/session/refresh.ts (sha256:aaaa1111 -> bbbb2222)",
          "A packages/very/deeply/nested/module/with/a/long/name/component-implementation.tsx (sha256:cccc3333)",
          "D dist/out.js [gitignored] (was sha256:dddd4444)",
        ],
      }),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  await pane.redraw();
  const t = await texts(pane);
  expect(mcpCalls.some((c) => c.tool === "get_run" && c.args?.include_output === false)).toBe(true);
  expect(t).toContain("3 file(s) this run changed");
  expect(t.join("")).toContain("modified src/session/refresh.ts");
  expect(t.join("")).toMatch(/added    \.\.\..*component-implementation\.tsx/);
  expect(t).toContain(" [gitignored]");
  expect(t).toContain("Server write tracking; names only, no diff preview.");
  expect(t).toContain("workspace /work/very/long/workspace/path/for/the/project");
  for (const x of t) expect(x.length).toBeLessThanOrEqual(60);
  await pane.unmount();
});

test("a read-only run explains why no files are attributed", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun({ mode: "plan" })] }),
    getRun: (args) => ({ text: recordText(String(args.run_id)) }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "files" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  await pane.redraw();
  expect(
    await pane.find({
      type: "Text",
      text: /^Read-only run: nothing attributed\. Workspace git changes/,
    }),
  ).toBeDefined();
  await pane.unmount();
});

test("Output opens in the pane with control sequences and secrets removed; Back returns", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun()] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        output: `${ESC}[31mred line${ESC}[0m\nkey sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n${ESC}]8;;http://x${ESC}\\link${ESC}]8;;${ESC}\\`,
      }),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  const t = await texts(pane);
  expect(t.some((x) => x.startsWith("Output | run 0a0b0c"))).toBe(true);
  expect(t).toContain("red line");
  expect(t.some((x) => x.includes(ESC))).toBe(false);
  expect(t.some((x) => x.includes("abcdefghijklmnop"))).toBe(false);
  await pane.press({ key: "agy-back" });
  expect(await pane.find({ key: "agy-inspect" })).toBeDefined();
  await pane.unmount();
});

test("Models: provider, configured default vs the model that ran, quota with resets, and the switch", async ($, on) => {
  const { clock, mcpCalls, toasts } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun({ model: "gemini-3.8-flash-high" })] }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 30));
  const t = await texts(pane);
  expect(t).toContain("Provider: Antigravity via agy 1.5.26");
  expect(t).toContain("Default for new tasks: gemini-4-neon-high (high)");
  expect(t).toContain("Selected task ran on: gemini-3.8-flash-high");
  expect(t).toContain("Gemini 4");
  expect(t.join("")).toContain("  5h      82% left  resets 14:05");
  expect(t.join("")).toContain("  week   left not reported");
  expect(t).toContain("Use sets the machine default; a model named in a call wins.");
  await pane.press({ key: "agy-refresh" });
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.force_refresh === true)).toBe(
    true,
  );
  // Pressing the already-active default model is a no-op.
  await pane.press({ key: "agy-model-0" });
  await clock.advance(50);
  expect(mcpCalls.some((c) => c.tool === "set_model")).toBe(false);
  await pane.press({ key: "agy-model-1" });
  await clock.advance(50);
  expect(
    mcpCalls.some((c) => c.tool === "set_model" && c.args?.model === "gemini-3.8-flash-high"),
  ).toBe(true);
  expect(toasts.length).toBeGreaterThan(0);
  await pane.unmount();
});

test("History: source named, problems filter, pages that fit, honest empty state", async ($, on) => {
  const runs = Array.from({ length: 23 }, (_, i) =>
    recentRun({
      runId: `run_h${i}_${String(i).padStart(8, "0")}`,
      status: i % 5 === 0 ? "error" : "ok",
      error: i % 5 === 0 ? "failed step" : undefined,
      finishedAt: 1_000 + i,
    }),
  );
  const { clock } = stubSession(on, { status: () => snapshot({ recentRuns: runs }) });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "history" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 16));
  let t = await texts(pane);
  expect(t.some((x) => x.startsWith("Source: this AGY server process"))).toBe(true);
  expect(t).toContain("23 finished, 5 need a look");
  expect(t.some((x) => /^page 1\/\d+$/.test(x))).toBe(true);
  await pane.press({ key: "agy-history-older" });
  t = await texts(pane);
  expect(t.some((x) => /^page 2\/\d+$/.test(x))).toBe(true);
  await pane.press({ key: "agy-history-filter" });
  t = await texts(pane);
  expect(t.filter((x) => x === "failed     ").length).toBe(5);
  expect(t.some((x) => /^page 1\/1$/.test(x))).toBe(true);
  await pane.unmount();
});

test("a hung refresh times out, keeps the last update time, sends no second request, and drops the late reply", async ($, on) => {
  let slow = false;
  let version = "2.2.0";
  const { clock, mcpCalls } = stubSession(on, {
    status: () =>
      snapshot({ activeRuns: [liveRun()], server: { name: "antigravity-mcp", version } }),
    statusDelayMs: () => (slow ? 60_000 : 0),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  slow = true;
  version = "9.9.9";
  await clock.advance(2100 + 5100);
  const pane = await $.ui.mount(paneProps(64, 20));
  let t = await texts(pane);
  expect(t).toContain("Refresh timed out");
  expect(t.some((x) => /^last update \d+s ago$/.test(x))).toBe(true);
  const during = mcpCalls.filter((c) => c.tool === "agy_status").length;
  await clock.advance(20_000);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBe(during);
  await clock.advance(40_000);
  await pane.redraw();
  t = await texts(pane);
  expect(t.some((x) => x.includes("9.9.9"))).toBe(false);
  await pane.unmount();
});

test("a reply sent before a session restart is dropped; old data reads stale and hung refresh times out", async ($, on) => {
  let dispatched = 0;
  let replies = 0;
  let hang = false;
  const { clock } = stubSession(on, {
    // Replies come back in dispatch order: the first is Epoch 1's, the old run.
    status: () => {
      replies += 1;
      return snapshot({
        activeRuns: [liveRun({ runId: replies === 1 ? "run_old_00000001" : RUN_A })],
      });
    },
    // Epoch 1's reply takes 3 s; Epoch 2's first poll takes 5 s, so the old
    // reply settles after the restart and before any new snapshot exists.
    statusDelayMs: () => {
      dispatched += 1;
      return hang ? 120_000 : dispatched === 1 ? 3000 : dispatched === 2 ? 5000 : 0;
    },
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
  await clock.advance(1000);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  // Epoch 1's reply settles at t=13_000; Epoch 2's poll is still out until ~16_250.
  await clock.advance(2100);
  expect(replies).toBe(1);
  let pane = await $.ui.mount(paneProps(64, 20));
  let t = await texts(pane);
  expect(t.some((x) => x.startsWith("  000000") || x.startsWith("> 000000"))).toBe(false);
  expect(t.some((x) => x.startsWith("> 9f2c1a"))).toBe(false);
  await pane.unmount();
  // The new epoch's reply lands and shows its run.
  await clock.advance(3500);
  pane = await $.ui.mount(paneProps(64, 20));
  t = await texts(pane);
  expect(t.some((x) => x.startsWith("> 9f2c1a"))).toBe(true);
  expect(t.some((x) => x.startsWith("  000000") || x.startsWith("> 000000"))).toBe(false);
  await pane.unmount();

  // Path 1: stop polling while last snapshot is ok and advance past STALE_AFTER_MS -> "stale".
  await $.session.stop({ source: "user", isTurnRunning: true });
  await clock.advance(16_000);
  const stalePane = await $.ui.mount(paneProps(64, 20));
  t = await texts(stalePane);
  expect(t).toContain("stale");
  expect(t).not.toContain("Refresh timed out");

  // Path 2: resume with a hung refresh and advance past LIVE_DEADLINE_MS -> "Refresh timed out".
  hang = true;
  await stalePane.press({ key: "agy-refresh" });
  await clock.advance(5_500);
  await stalePane.redraw();
  t = await texts(stalePane);
  expect(t).toContain("Refresh timed out");
  expect(t).not.toContain("stale");
  await stalePane.unmount();
});

test("transport states: authentication required and disconnected read as such, with the fix", async ($, on) => {
  const { clock } = stubSession(on, {
    connectResult: { isConnected: false, reason: "auth", message: "needs sign-in" },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 20));
  const t = await texts(pane);
  expect(t).toContain("authentication required");
  expect(t).toContain("sign in from /mcp");
  expect(t).toContain("No AGY tasks in this session yet.");
  await pane.unmount();
});

test("wide characters and long names never overflow the body", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ preview: "x" })], recentRuns: [recentRun()] }),
  });
  on("tool.call", () => ({
    result: `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /w | running: 0s (queued 0s)`,
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-u",
    prompt: "全角の文字を含む長いタスク名 ".repeat(6),
    background: true,
  });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  for (const cols of [64, 50, 34]) {
    const pane = await $.ui.mount(paneProps(cols, 20));
    const inner = cols >= 60 ? cols - 4 : cols >= 44 ? cols - 2 : cols;
    const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
    const rows = renderedRows(root);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.width).toBeLessThanOrEqual(inner);
    }
    await pane.unmount();
  }
});

test("wrapped unbroken filenames stay intact across separate title rows without inserting spaces", async ($, on) => {
  const longPath = "src/components/very-long-unbroken-component-filename-without-any-spaces.tsx";
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  on("tool.call", () => ({
    result: `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /w | running: 0s (queued 0s)`,
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-path",
    prompt: longPath,
    background: true,
  });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(50, 20));
  const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  const rows = renderedRows(root);
  for (const row of rows) expect(row.width).toBeLessThanOrEqual(48);
  // Detail title rows follow the blank separator after the task table and wrap the unbroken path without spaces.
  const taskIdx = rows.findIndex((r) => r.text.startsWith("> "));
  const blankIdx = rows.findIndex((r, idx) => idx > taskIdx && r.text === " ");
  const titleRows = rows.slice(blankIdx + 1, blankIdx + 3).map((r) => r.text);
  expect(titleRows.length).toBe(2);
  expect(titleRows.join("")).toBe(longPath);
  expect(titleRows.every((p) => !p.includes(" "))).toBe(true);
  await pane.unmount();
});

test("a legacy saved tab name opens Models; a reload finds the monitor still up", async ($, on) => {
  const saved = new Map<string, unknown>([["ui_prefs_v1", { paneTab: "quota", pinnedBar: true }]]);
  const { clock } = stubSession(on, {
    saved,
    status: () => snapshot({ activeRuns: [liveRun()] }),
    panes: () => [
      {
        id: "antigravity-mcp",
        title: "AGY monitor",
        isShown: true,
        isFocused: false,
        isPlaced: true,
      },
    ],
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  expect(await pane.find({ type: "Text", text: /^Provider: Antigravity/ })).toBeDefined();
  await pane.unmount();
});

test("narrow widths, 6-char quota buckets, wrapped errors, active selection pinning and screen-reader mode stay aligned", async ($, on) => {
  const activeRuns = Array.from({ length: 5 }, (_, i) =>
    liveRun({
      runId: `run_act_${String(i).padStart(8, "0")}`,
      startedAt: 9_500 - i * 100,
      tokens: i === 0 ? 1_284_500 : 800,
    }),
  );
  const { clock } = stubSession(on, {
    screenReader: true,
    status: () =>
      snapshot({
        activeRuns,
        recentRuns: [
          recentRun({
            runId: RUN_B,
            status: "error",
            error:
              'Saved model "gemini-4-neon-xhigh" cannot be verified in agy models; run set_model with an available ID.',
          }),
        ],
        quota: {
          available: true,
          groups: [
            {
              name: "Gemini 4",
              buckets: [
                { window: "weekly", remainingFraction: 1, disabled: false, resetTime: "14:05" },
                { window: "weekly", disabled: true },
              ],
            },
          ],
        },
        models: Array.from({ length: 8 }, (_, i) => ({
          id: i === 0 ? "gemini-4-neon-high" : `model-candidate-${i}`,
          name: `Candidate ${i}`,
        })),
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  // Screen-reader mode uses comma separators and omits box-drawing rules; 1.3M tokens format compactly.
  const srPane = await $.ui.mount(paneProps(64, 24));
  const sr = await texts(srPane);
  expect(sr.some((x) => x.includes("1.3M tok"))).toBe(true);
  expect(sr.some((x) => x.includes("─"))).toBe(false);
  expect(sr).toContain(", ");
  // Select the failed run: long error wraps across multiple lines within column bounds.
  await srPane.press({ key: `agy-task-${RUN_B}` });
  const errLines = (await texts(srPane)).filter(
    (x) => x.startsWith("error: ") || x.includes("run set_model with an available ID."),
  );
  expect(errLines.length).toBeGreaterThanOrEqual(2);
  for (const l of errLines) expect(l.length).toBeLessThanOrEqual(60);
  // Select the 5th active task, then mount a short pane: selection stays pinned in the list.
  await srPane.press({ key: "agy-task-run_act_00000004" });
  await srPane.unmount();

  const shortLive = await $.ui.mount(paneProps(64, 8));
  expect(await shortLive.find({ key: "agy-task-run_act_00000004" })).toBeDefined();
  await shortLive.unmount();

  // Models tab: 6-char quota bucket keeps an explicit space gutter; short pane respects row budget.
  await $.command.run({ command: "agy", args: "models" });
  const modelsTall = await $.ui.mount(paneProps(64, 30));
  const mt = await texts(modelsTall);
  expect(mt.join("")).toContain("  weekly 100% left  resets 14:05");
  expect(mt).toContain("  weekly off");
  await modelsTall.unmount();

  const modelsShort = await $.ui.mount(paneProps(64, 8));
  const msRoot = (await modelsShort.find({ type: "Box" })) as unknown as UiNode;
  expect(
    (msRoot.children ?? []).some(
      (c) => typeof c !== "string" && c.type === "Box" && c.props?.overflowY === "scroll",
    ),
  ).toBe(true);
  expect(await modelsShort.find({ key: "agy-model-7" })).toBeDefined();
  await modelsShort.unmount();

  // History tab: singular "1 needs a look" and ultra-narrow cols (20) never explode width.
  await $.command.run({ command: "agy", args: "history" });
  const histWide = await $.ui.mount(paneProps(64, 16));
  expect(await texts(histWide)).toContain("1 finished, 1 needs a look");
  await histWide.unmount();

  const histTiny = await $.ui.mount(paneProps(20, 8));
  for (const x of await texts(histTiny)) expect(x.length).toBeLessThanOrEqual(20);
  await histTiny.unmount();
});

test("refused pre-dispatch calls merge into one dim line, keep real finished runs visible, and show full model at 64 cols", async ($, on) => {
  const RUN_OK = "run_m1abe_819178c2";
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({
            runId: RUN_A,
            model: "gemini-3.1-pro-high",
            stepIndex: 2,
            stepType: "",
            tokens: 0,
            preview: "…Running the refresh tests",
          }),
        ],
        recentRuns: [
          recentRun({
            runId: RUN_B,
            model: "gemini-3.1-pro-high",
            status: "error",
            error: "agy exited 2",
            finishedAt: 15_000,
          }),
          recentRun({
            runId: RUN_OK,
            model: "gemini-3.1-pro-high",
            status: "ok",
            finishedAt: 16_000,
          }),
        ],
      }),
  });
  on("tool.call", () => ({
    isError: true,
    result: 'Saved model "gemini-4-neon-xhigh" cannot be verified in agy models.',
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  for (let i = 1; i <= 6; i += 1) {
    await $.tool.call({
      tool: PLUGIN_DELEGATE,
      tool_use_id: `tu-ref-${i}`,
      prompt: `refused ${i}`,
    });
  }
  await clock.advance(500);

  // Band counts only the 1 real failed run (def31b/RUN_B), never the 6 refusals.
  const band = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "AbovePrompt",
    requestId: "antigravity-mcp",
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: false,
      maxRows: 6,
      bodyColumns: 90,
      scroll: { offset: 0, bodyRows: 6 },
      view: {},
    },
  });
  const bandText = await band.find({ type: "Text", text: /1 needs a look/ });
  expect(bandText).toBeDefined();
  const joinedBand = (await texts(band)).join("");
  expect(joinedBand).toContain("1 needs a look");
  expect(joinedBand).not.toContain("7 need a look");
  await band.unmount();

  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  const t = await texts(pane);
  // All three real runs are listed, not crowded out by the 6 refusals.
  expect(t.some((x) => x.includes("9f2c1a"))).toBe(true);
  expect(t.some((x) => x.includes("0a0b0c"))).toBe(true);
  expect(t.some((x) => x.includes("819178"))).toBe(true);
  // The 6 refusals merge into one line; no "tokens ?" appears; full model id is visible.
  expect(t.some((x) => x.startsWith("6 calls not started:"))).toBe(true);
  expect(t.some((x) => x.includes("tokens ?"))).toBe(false);
  expect(t.some((x) => x.includes("tokens not reported"))).toBe(true);
  expect(t.some((x) => x.startsWith("gemini-3.1-pro-high | run 9f2c1a"))).toBe(true);
  expect(t.some((x) => x.includes("…Running"))).toBe(false);
  expect(t.some((x) => x.includes("Running the refresh tests"))).toBe(true);
  await pane.unmount();
});

test("opening Live and switching to Models triggers detail=full; default inline height keeps a Use button and retains a saved default beyond index 8", async ($, on) => {
  const manyModels = Array.from({ length: 12 }, (_, i) => ({
    id: i === 10 ? "gemini-saved-beyond-eight" : `model-opt-${i}`,
    name: `Option ${i}`,
  }));
  const { clock, mcpCalls } = stubSession(on, {
    status: () =>
      snapshot({
        preference: { model: "gemini-saved-beyond-eight", effort: "high" },
        models: manyModels,
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.detail === "live")).toBe(true);
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.detail === "full")).toBe(false);

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-tab-models" });
  await clock.advance(100);
  await pane.redraw();
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.detail === "full")).toBe(true);
  // Saved default at index 10 is preserved and marked Default alongside a switchable Use button.
  expect(await pane.find({ key: "agy-model-10" })).toBeDefined();
  expect(await pane.find({ key: "agy-model-0" })).toBeDefined();
  expect(await texts(pane)).toContain("> Default");
  expect(await texts(pane)).toContain("  Use    ");
  await pane.unmount();

  // At default inline height (rows = 8 -> body budget 4), Models still reserves an actionable Use button.
  const inline = await $.ui.mount(paneProps(64, 8, "inline"));
  const inlineTexts = await texts(inline);
  expect(inlineTexts.some((x) => x.trim() === "Use")).toBe(true);
  expect(await inline.find({ key: "agy-model-0" })).toBeDefined();
  await inline.unmount();
});

test("Output stays bound to the opened run id across selection fallback and Refresh until Back", async ($, on) => {
  let dropB = false;
  const { clock, mcpCalls } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A })],
        recentRuns: dropB ? [] : [recentRun({ runId: RUN_B })],
      }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        output: `output for ${String(args.run_id)}`,
      }),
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
  expect(await texts(pane)).toContain(`output for ${RUN_B}`);

  // RUN_B disappears from snapshot so resolveSelection falls back to RUN_A.
  dropB = true;
  await clock.advance(2100);
  await pane.redraw();
  const afterFallback = await texts(pane);
  expect(afterFallback.some((x) => x.startsWith("Output | run 0a0b0c"))).toBe(true);
  expect(afterFallback).toContain(`output for ${RUN_B}`);

  // Refresh in Output still reloads RUN_B, never RUN_A.
  const before = mcpCalls.filter((c) => c.tool === "get_run").length;
  await pane.press({ key: "agy-refresh" });
  await clock.advance(50);
  const getRuns = mcpCalls.filter((c) => c.tool === "get_run");
  expect(getRuns.length).toBe(before + 1);
  expect(getRuns[getRuns.length - 1]?.args).toMatchObject({ run_id: RUN_B, include_output: true });

  await pane.press({ key: "agy-back" });
  expect(await pane.find({ key: "agy-inspect" })).toBeDefined();
  await pane.unmount();
});
