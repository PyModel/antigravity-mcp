// Poller concurrency, freshness ordering, get_run queueing, headless refresh,
// and tight Files/Quota budget edge cases for the AGY monitor mod.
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

test("forced full refresh queues behind an ordinary full probe, and an older full timeout cannot overwrite a newer live poll", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
    statusDelayMs: (args) => {
      if (args.detail === "full" && !args.force_refresh) return 35_000;
      return 0;
    },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  // Opens Models with an ordinary (non-forced) slow full probe.
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(100);
  const pane = await $.ui.mount(paneProps(64, 24));
  // Pressing Refresh while ordinary full probe is in flight queues one forced full probe.
  await pane.press({ key: "agy-refresh" });
  // Advance past live polls (succeed quickly) and past full deadline (30s) so the older full probe times out.
  await clock.advance(31_000);
  await pane.redraw();
  const mid = await texts(pane);
  // Newer live polls succeeded after the older full probe started, so freshness stays "live" (not timed out).
  expect(mid).toContain("live");
  expect(mid).not.toContain("Refresh timed out");
  // Once the timed-out ordinary full probe settles at 35s, the queued forced full probe fires.
  await clock.advance(5_000);
  expect(
    mcpCalls.some(
      (c) => c.tool === "agy_status" && c.args?.detail === "full" && c.args?.force_refresh === true,
    ),
  ).toBe(true);
  await pane.unmount();
});

test("a slow live poll that started before a background dispatch does not mark the new run unknown", async ($, on) => {
  let pollCount = 0;
  const { clock } = stubSession(on, {
    status: () => {
      pollCount += 1;
      // First live poll started at t=10_000 before the dispatch happened, so it saw no active runs.
      return snapshot({ activeRuns: pollCount === 1 ? [] : [liveRun({ runId: RUN_A })] });
    },
    statusDelayMs: () => (pollCount === 0 ? 2_000 : 0),
  });
  on("tool.call", () => ({
    result: `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  // Advance 500ms so the slow first live poll (started at 10_000) is in flight, then dispatch RUN_A at 10_500.
  await clock.advance(500);
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-race",
    prompt: "fresh bg run",
    background: true,
  });
  // Slow first poll finishes at 12_000 with empty activeRuns, but its observedAt is 10_000 (< 10_500).
  await clock.advance(1_600);
  const pane = await $.ui.mount(paneProps(64, 24));
  const rows = renderedRows((await pane.find({ type: "Box" })) as unknown as UiNode).map(
    (r) => r.text,
  );
  expect(rows.some((r) => r.includes("unknown    "))).toBe(false);
  expect(rows.some((r) => r.includes("running    "))).toBe(true);
  await pane.unmount();
});

test("get_run serializes raw calls and runs a queued Output load after a pending record load settles", async ($, on) => {
  let activeRaw = 0;
  let maxConcurrentRaw = 0;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun()] }),
    getRunDelayMs: (args) => {
      activeRaw += 1;
      maxConcurrentRaw = Math.max(maxConcurrentRaw, activeRaw);
      return args.include_output ? 50 : 500;
    },
    getRun: (args) => {
      activeRaw -= 1;
      return {
        text: recordText(
          String(args.run_id),
          args.include_output ? "queued output payload" : undefined,
        ),
      };
    },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  // Trigger Inspect (record, 500ms), then immediately Output (include_output: true) while record is in flight.
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  await pane.press({ key: "agy-output" });
  await clock.advance(100);
  // Only the first raw get_run should be in flight so far.
  expect(mcpCalls.filter((c) => c.tool === "get_run")).toHaveLength(1);
  // After the 500ms record call settles, the queued Output call fires and finishes.
  await clock.advance(600);
  await pane.redraw();
  const calls = mcpCalls.filter((c) => c.tool === "get_run");
  expect(calls).toHaveLength(2);
  expect(calls[0]?.args).toMatchObject({ run_id: RUN_B, include_output: false });
  expect(calls[1]?.args).toMatchObject({ run_id: RUN_B, include_output: true });
  expect(maxConcurrentRaw).toBeLessThanOrEqual(1);
  expect(await texts(pane)).toContain("queued output payload");
  await pane.unmount();
});

test("headless /agy refresh awaits forced full status while plain /agy stays live and reports refusals as not started", async ($, on) => {
  const { mcpCalls } = stubSession(on, {
    placed: () => false,
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  on("tool.call", () => ({
    isError: true,
    result: 'Saved model "gemini-bad" cannot be verified in agy models.',
  }));
  await $.session.start({ surface: "terminal", isInteractive: false, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-ref-h1", prompt: "a" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-ref-h2", prompt: "b" });

  mcpCalls.length = 0;
  const plainRes = (await $.command.run({ command: "agy", args: "" })) as { text?: string };
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.detail === "live")).toBe(true);
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.detail === "full")).toBe(false);
  expect(plainRes.text).toContain("not started: 2 calls");
  expect(plainRes.text).toContain("Saved model");

  mcpCalls.length = 0;
  const refreshRes = (await $.command.run({ command: "agy", args: "refresh" })) as {
    text?: string;
  };
  expect(
    mcpCalls.some(
      (c) => c.tool === "agy_status" && c.args?.detail === "full" && c.args?.force_refresh === true,
    ),
  ).toBe(true);
  expect(refreshRes.text).toContain("AGY monitor");
});

test("Files renders full server list inside the scrolling body while reporting server cuts; narrow Quota rows never overflow", async ($, on) => {
  const serverFiles = Array.from(
    { length: 40 },
    (_, i) => `M src/dir/file-${String(i).padStart(2, "0")}.ts (sha256:aaaa -> bbbb)`,
  );
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        recentRuns: [recentRun()],
        quota: {
          available: true,
          groups: [
            {
              name: "Gemini 4",
              buckets: [
                { window: "weekly", disabled: false, resetTime: "14:05" },
                { window: "5h", remainingFraction: 0.5, disabled: false, resetTime: "12:30" },
              ],
            },
          ],
        },
      }),
    getRun: (args) => ({
      text: [
        `[antigravity-mcp ${NONCE}] run: ${String(args.run_id)} | state: completed | tool: delegate | lane: write | priority: normal | cwd: /work/app | run time: 5s (queued 0s)`,
        `[antigravity-mcp ${NONCE}] changed files (45, list truncated):`,
        ...serverFiles.map((f) => `[antigravity-mcp ${NONCE}]   ${f}`),
        `[antigravity-mcp ${NONCE}]   … and 5 more`,
      ].join("\n"),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  // Open Inspect on a 16-row pane: renders all 40 returned files in the scroll box and reports server cut (5).
  const tall = await $.ui.mount(paneProps(64, 16));
  await tall.press({ key: "agy-inspect" });
  await clock.advance(50);
  await tall.redraw();
  const tallTexts = await texts(tall);
  expect(tallTexts.some((x) => x.includes("file-39.ts"))).toBe(true);
  expect(tallTexts.some((x) => x.includes("... 5 more cut by the server"))).toBe(true);
  await tall.unmount();

  // Tight height (rows = 8, inline): keeps all 40 returned files scrollable while keeping chrome fixed.
  const tight = await $.ui.mount(paneProps(64, 8, "inline"));
  const tightRoot = (await tight.find({ type: "Box" })) as unknown as UiNode;
  expect(
    (tightRoot.children ?? []).some(
      (c) => typeof c !== "string" && c.type === "Box" && c.props?.overflowY === "scroll",
    ),
  ).toBe(true);
  const tightTexts = await texts(tight);
  expect(tightTexts).toContain("45 file(s) this run changed");
  expect(tightTexts.some((x) => x.includes("file-39.ts"))).toBe(true);
  expect(tightTexts.some((x) => x.includes("... 5 more cut by the server"))).toBe(true);
  await tight.unmount();

  // Narrow Quota tab with "left not reported" + resetTime stays strictly within inner width.
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(100);
  for (const cols of [34, 24, 20]) {
    const qPane = await $.ui.mount(paneProps(cols, 24));
    const qRoot = (await qPane.find({ type: "Box" })) as unknown as UiNode;
    for (const row of renderedRows(qRoot)) {
      expect(row.width).toBeLessThanOrEqual(cols);
    }
    await qPane.unmount();
  }
});
