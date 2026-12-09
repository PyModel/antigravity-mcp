// Regression tests for Lane F findings F1-F20.
import { expect, test } from "claude-code/testing";
import * as parserMod from "../hooks/parser.js";
import { register } from "../hooks/register.js";
import {
  readOutputRunId,
  readPaneView,
  readRunDetail,
  writeOutputRunId,
  writePaneView,
  writeRunDetail,
} from "../hooks/state.js";
import { modelsBody } from "../hooks/ui/pane-tabs.js";
const { extractFencedOutput, parseNonceHeader } = parserMod;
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

function collectTexts(node: UiNode | string, out: string[] = []) {
  if (typeof node === "string") {
    out.push(node);
    return out;
  }
  for (const child of node.children ?? []) collectTexts(child, out);
  return out;
}

function nodeKey(n: UiNode): string | undefined {
  return typeof n.key === "string"
    ? n.key
    : typeof n.props?.key === "string"
      ? (n.props.key as string)
      : undefined;
}

async function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return (await view.findAll({ type: "Text" })).map((t) => t.text);
}

function toolUse(id: string, over: Record<string, unknown> = {}) {
  return {
    plugin: "antigravity-mcp",
    component: "ToolUse",
    requestId: id,
    surface: "terminal",
    viewport: { columns: 120, rows: 30 },
    props: {
      tool_use_id: id,
      tool: PLUGIN_DELEGATE,
      input: { prompt: "audit module" },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      isExpanded: false,
      ...over,
    },
  } as const;
}

test("F1: Models tab with 25 models renders all inside a single overflowY=scroll Box without minHeight, keeping header and actions outside", async ($, on) => {
  const models25 = Array.from({ length: 25 }, (_, i) => ({
    id: `model-choice-${String(i).padStart(2, "0")}`,
    name: `Choice ${i}`,
  }));
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        preference: { model: "model-choice-00", effort: "high" },
        models: models25,
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 20, "dock"));
  const root = (await pane.find({ type: "Box" })) as unknown as UiNode;
  expect(root.props?.borderStyle).toBe("single");
  expect(root.props?.minHeight).toBeUndefined();
  expect(root.props?.height).toBeUndefined();

  const scrollBoxes = collectNodes(
    root,
    (n) => n.type === "Box" && n.props?.overflowY === "scroll",
  );
  expect(scrollBoxes).toHaveLength(1);
  const scrollBox = scrollBoxes[0]!;
  expect(scrollBox.props?.flexDirection).toBe("column");
  expect(scrollBox.props?.height).toBeUndefined();
  expect(scrollBox.props?.minHeight).toBeUndefined();

  const rootChildren = (root.children ?? []).filter((c): c is UiNode => typeof c !== "string");
  const scrollIdx = rootChildren.indexOf(scrollBox);
  expect(scrollIdx).toBeGreaterThan(0);
  expect(scrollIdx).toBeLessThan(rootChildren.length - 1);

  // Header rows stay above the scroll box; actions row stays below (outside) it.
  const beforeScrollKeys = rootChildren
    .slice(0, scrollIdx)
    .flatMap((c) => collectNodes(c, (n) => Boolean(nodeKey(n))).map(nodeKey));
  const afterScrollKeys = rootChildren
    .slice(scrollIdx + 1)
    .flatMap((c) => collectNodes(c, (n) => Boolean(nodeKey(n))).map(nodeKey));
  const insideScrollKeys = collectNodes(scrollBox, (n) => Boolean(nodeKey(n))).map(nodeKey);

  expect(beforeScrollKeys).toContain("agy-tab-models");
  expect(afterScrollKeys).toContain("agy-refresh");
  expect(afterScrollKeys).toContain("agy-close");
  expect(insideScrollKeys).not.toContain("agy-close");

  for (let i = 0; i < 25; i += 1) {
    expect(insideScrollKeys).toContain(`agy-model-${i}`);
  }
  const allTexts = await texts(pane);
  expect(allTexts.some((t) => t.includes("more model(s)"))).toBe(false);
  expect(collectTexts(scrollBox).join(" ")).toContain("model-choice-24");
  await pane.unmount();

  // Widget placement stays compact and non-scrolling.
  const widget = await $.ui.mount(paneProps(64, 20, "widget"));
  const wRoot = (await widget.find({ type: "Box" })) as unknown as UiNode;
  expect(collectNodes(wRoot, (n) => n.props?.overflowY === "scroll")).toHaveLength(0);
  expect((await texts(widget)).join(" ")).toContain("AGY");
  await widget.unmount();
});

test("F2: Inspect and Output show a readable message for a delegate_many fan-out parent Unknown run_id without hiding real errors", async ($, on) => {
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
          recentRun({ runId: RUN_B, tool: "delegate", finishedAt: 12_000 }),
        ],
      }),
    getRun: (args) => ({
      isError: true,
      text: `Unknown run_id "${String(args.run_id)}".`,
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-task-${RUN_A}` });
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  await pane.redraw();
  let t = await texts(pane);
  expect(t.some((x) => x.includes("Fan-out parent has no stored run record"))).toBe(true);
  expect(t.some((x) => x.includes("Could not load the run:"))).toBe(false);

  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  t = await texts(pane);
  expect(t.some((x) => x.includes("Fan-out parent has no stored output"))).toBe(true);
  expect(t.some((x) => x.includes("Could not load output:"))).toBe(false);

  // Regular delegate run keeps the real Unknown run_id error unmasked.
  await pane.press({ key: "agy-back" });
  await pane.press({ key: "agy-tab-live" });
  await pane.press({ key: `agy-task-${RUN_B}` });
  await pane.press({ key: "agy-inspect" });
  await clock.advance(50);
  await pane.redraw();
  t = await texts(pane);
  expect(t.some((x) => x.includes("Could not load the run: Unknown run_id"))).toBe(true);
  await pane.unmount();
});

test("F3: older live status reply with quota null settling after newer full reply preserves loaded quota", async ($, on) => {
  let liveCount = 0;
  const fullQuota = snapshot().quota;
  const { clock } = stubSession(on, {
    status: (args) =>
      snapshot({
        quota: args.detail === "live" ? null : fullQuota,
      }),
    statusDelayMs: (args) => {
      if (args.detail === "live") {
        liveCount += 1;
        return liveCount === 1 ? 1500 : 0;
      }
      return 0;
    },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  // Starts slow detail="live" (seq 1, settles at t+1500ms with quota: null).
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(100);
  // Starts fast detail="full" (seq 2, settles immediately with loaded quota).
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(1600);

  const pane = await $.ui.mount(paneProps(64, 24));
  const joined = (await texts(pane)).join("");
  expect(joined).toContain("82% left");
  expect(joined).not.toContain("Quota: not loaded yet");
  await pane.unmount();
});

test("F4: stopPoller during a tick leaves no zombie timer, and a new active task shortens the 10s idle wait", async ($, on) => {
  let delayMs = 1000;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
    statusDelayMs: () => delayMs,
  });
  on("tool.call", async () => {
    await clock.sleep(5000);
    return { result: "ok" };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  // Advance 350ms so tick() is mid-flight awaiting fetchStatusSnapshot (ticking=true).
  await clock.advance(350);
  const atEnd = mcpCalls.filter((c) => c.tool === "agy_status").length;
  await $.session.end({ reason: "exit" });
  // Advance past the 1s in-flight settle and 10s idle interval: no zombie poll fires.
  await clock.advance(20_000);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBe(atEnd);

  // Part 2: new session idle on 10s timer shortens immediately when a task starts.
  delayMs = 0;
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const beforeTask = mcpCalls.filter((c) => c.tool === "agy_status").length;
  const inflight = $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-f4-wake",
    prompt: "wake idle poller",
  });
  await clock.advance(500);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBeGreaterThan(beforeTask);
  await clock.advance(5000);
  await inflight;
});

test("F5: bumpEpoch clears inFlight so a new session does not coalesce onto a stale epoch promise", async ($, on) => {
  let dispatched = 0;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    statusDelayMs: () => {
      dispatched += 1;
      return dispatched === 1 ? 4000 : 0;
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
  await clock.advance(500);
  // Session restart while Epoch 1's 4s live fetch is still in flight.
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await clock.advance(400);

  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBeGreaterThanOrEqual(2);
  const pane = await $.ui.mount(paneProps(64, 20));
  expect((await texts(pane)).some((x) => x.startsWith("> 9f2c1a"))).toBe(true);
  await pane.unmount();
});

test("F6: hung agy_status and get_run calls expire after ceiling so refresh and Output recover", async ($, on) => {
  let hang = true;
  const { clock } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_B })] }),
    statusDelayMs: () => (hang ? 200_000 : 0),
    getRunDelayMs: () => (hang ? 200_000 : 0),
    getRun: (args) => ({
      text: [
        `[antigravity-mcp ${NONCE}] run: ${String(args.run_id)} | state: completed | tool: delegate | lane: read | priority: normal | cwd: /work | run time: 1s (queued 0s)`,
        `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
        "recovered output after ceiling",
        `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
      ].join("\n"),
    }),
  });
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon-high | run: ${RUN_B} | tokens: 500`, "done"),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f6", prompt: "seed run" });
  await $.command.run({ command: "agy", args: "" });
  // Time out the hung agy_status call (5s deadline).
  await clock.advance(6_000);
  const pane = await $.ui.mount(paneProps(64, 24));
  // Trigger a hung get_run (15s deadline).
  await pane.press({ key: "agy-output" });
  await clock.advance(16_000);
  await pane.redraw();
  expect((await texts(pane)).some((x) => x.includes("Loading the run timed out"))).toBe(true);

  // Unstick future calls and advance past the 60s ceiling while the 200s calls still hang.
  hang = false;
  await clock.advance(61_000);
  await pane.press({ key: "agy-back" });
  await pane.press({ key: "agy-refresh" });
  await clock.advance(100);
  await pane.redraw();
  expect(await texts(pane)).toContain("live");

  await pane.press({ key: "agy-output" });
  await clock.advance(100);
  await pane.redraw();
  expect(await texts(pane)).toContain("recovered output after ceiling");
  await pane.unmount();
});

test("F8: tool.call with empty outcome.text falls back to outcome.result nonce telemetry", async ($, on) => {
  stubSession(on, { status: () => snapshot() });
  on("tool.call", () => ({
    text: "",
    result: header(
      `model: gemini-4-neon-high | run: ${RUN_A} | session: conv-f8 | tokens: 3400`,
      "done",
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f8", prompt: "empty text field" });

  const row = await $.ui.mount(toolUse("tu-f8"));
  const line = (await texts(row)).join("");
  expect(line).toContain("gemini-4-neon-high");
  expect(line).toContain("3.4k tok");
  expect(line).toContain("session conv-f8");
  await row.unmount();
});

test("F9: session.load resets paneView from output to list so the pane is not trapped on Loading output", async () => {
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
  expect(loadHook).not.toBeNull();

  const atoms = new Map<string, unknown>();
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
    store: {
      get: async () => undefined,
      set: async () => undefined,
    },
  };
  await writePaneView(fakeApi, "output");
  await writeOutputRunId(fakeApi, RUN_B);
  await writeRunDetail(fakeApi, { runId: RUN_B, mode: "output", status: "ok" });
  expect(await readPaneView(fakeApi)).toBe("output");
  await loadHook!(fakeApi, { id: "sess-2" }, async () => ({ id: "sess-2" }));
  expect(await readOutputRunId(fakeApi)).toBeNull();
  expect(await readRunDetail(fakeApi)).toBeNull();
  expect(await readPaneView(fakeApi)).toBe("list");
});

test("F10: unknown missing dispatched run stays dismissed from AbovePrompt across subsequent polls", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
  });
  on("tool.call", (_$, e) =>
    e.tool === PLUGIN_DELEGATE
      ? {
          result: header(
            `run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
          ),
        }
      : { result: "ok" },
  );
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-f10",
    prompt: "vanishing bg task",
    background: true,
  });
  await clock.advance(1000);

  const beforeSeen = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect((await texts(beforeSeen)).join("")).toContain("1 needs a look");
  await beforeSeen.unmount();

  // Open and close monitor -> records seenAt.
  await $.command.run({ command: "agy", args: "" });
  const pane = await $.ui.mount(paneProps(64, 20));
  await pane.press({ key: "agy-close" });
  await pane.unmount();

  // Trigger a fresh poll later (via cancel_run) while monitor remains closed.
  await clock.advance(5_000);
  await $.tool.call({
    tool: "mcp__plugin_antigravity-mcp_antigravity__cancel_run",
    tool_use_id: "tu-f10-c",
    run_id: "run_other_00000000",
  });
  await clock.advance(500);

  const afterSeen = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await afterSeen.keepsBeneath()).toBe(true);
  await afterSeen.unmount();
});

test("F11: parseNonceHeader and extractFencedOutput handle CRLF and parenthesized changed-file annotations", async () => {
  const raw = [
    `[antigravity-mcp ${NONCE}] run: ${RUN_A} | state: completed | tool: delegate | cwd: /work`,
    `[antigravity-mcp ${NONCE}] changed files (2):`,
    `[antigravity-mcp ${NONCE}]   M src/a.ts (sha256:1111 -> 2222 (restored))`,
    `[antigravity-mcp ${NONCE}]   A dist (copy)/b.js [gitignored] (sha256:3333)`,
    `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
    "hello crlf",
    `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
  ].join("\r\n");

  const parsed = parseNonceHeader(raw);
  expect(parsed).not.toBeNull();
  expect(parsed?.runId).toBe(RUN_A);
  expect(parsed?.files?.list).toEqual([
    { code: "M", path: "src/a.ts" },
    { code: "A", path: "dist (copy)/b.js", gitignored: true },
  ]);

  const fenced = extractFencedOutput(raw, parsed?.nonce);
  expect(fenced).toEqual({ partial: false, text: "hello crlf" });
});

test("F12: wrapping long unbroken emoji tokens slices by grapheme cells without splitting UTF-16 surrogates", async ($, on) => {
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  const foxes16 = "🦊".repeat(16);
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /w | running: 0s (queued 0s)`,
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-f12",
    prompt: foxes16,
    background: true,
  });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(16, 20));
  const all = await texts(pane);
  for (const line of all) {
    expect(loneSurrogate.test(line)).toBe(false);
  }
  const foxLines = all.filter((x) => x === "🦊".repeat(8));
  expect(foxLines).toHaveLength(2);
  await pane.unmount();

  // Direct narrow-width (cols=4) grapheme split check once exported.
  const split = (parserMod as Record<string, unknown>).splitCellChunk as
    ((s: string, cols: number) => [string, string]) | undefined;
  expect(typeof split).toBe("function");
  const [head, rest] = split!("🦊🦊🦊", 4);
  expect(head).toBe("🦊🦊");
  expect(rest).toBe("🦊");
  expect(loneSurrogate.test(head)).toBe(false);
  // A grapheme of two code points (e + combining acute) stays whole at one column.
  const [accented, after] = split!("e\u0301x", 1);
  expect(accented).toBe("e\u0301");
  expect(after).toBe("x");
});

test("F13: tall Models pane renders models beyond index 8 and shows notice past the 200-model hard cap", async ($, on) => {
  let count = 12;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        preference: { model: "model-0", effort: "high" },
        models: Array.from({ length: count }, (_, i) => ({
          id: `model-${i}`,
          name: `Model ${i}`,
        })),
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "models" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 30));
  for (const i of [8, 9, 10, 11]) {
    expect(await pane.find({ key: `agy-model-${i}` })).toBeDefined();
  }

  count = 205;
  await pane.press({ key: "agy-refresh" });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).some((x) => x.includes("... 5 more model(s)"))).toBe(true);
  await pane.unmount();
});

test("F14: Inspect during an in-flight Output load for the same run preserves loaded output", async ($, on) => {
  let delayMs = 500;
  const { clock } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun()] }),
    getRunDelayMs: () => delayMs,
    getRun: (args) => ({
      text: [
        `[antigravity-mcp ${NONCE}] run: ${String(args.run_id)} | state: completed | tool: delegate | lane: write | priority: normal | cwd: /work | run time: 2s (queued 0s)`,
        ...(args.include_output
          ? [
              `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
              "persisted output body",
              `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
            ]
          : []),
      ].join("\n"),
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  // Start cold Output load (in-flight 500ms), then press Back + Inspect while Output is in flight.
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.press({ key: "agy-back" });
  await pane.press({ key: "agy-inspect" });
  await clock.advance(1_500);

  // Reopen Output while its next load is slow: the output fetched before Inspect must survive.
  delayMs = 5_000;
  await pane.press({ key: "agy-output" });
  await clock.advance(50);
  await pane.redraw();
  const t = await texts(pane);
  expect(t).toContain("persisted output body");
  expect(t).not.toContain("Loading output...");
  await pane.unmount();
});

test("F15: concurrent calls of the same tool match when staggered and show running instead of starting when simultaneous", async ($, on) => {
  let activeRuns: Array<Record<string, unknown>> = [];
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns }),
  });
  on("tool.call", async () => {
    await clock.sleep(10_000);
    return { result: "ok" };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  // Case 1: staggered concurrent calls of the same tool keep distinct labels and running progress.
  activeRuns = [liveRun({ runId: RUN_A, startedAt: 10_100, stepIndex: 2 })];
  const c1 = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f15-1", prompt: "first task" });
  await clock.advance(3_000);
  activeRuns = [
    liveRun({ runId: RUN_A, startedAt: 10_100, stepIndex: 3 }),
    liveRun({ runId: RUN_B, startedAt: 13_100, stepIndex: 1 }),
  ];
  const c2 = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f15-2", prompt: "second task" });
  await clock.advance(2_100);

  const row1 = await $.ui.mount(toolUse("tu-f15-1", { isRunning: true }));
  const row2 = await $.ui.mount(toolUse("tu-f15-2", { isRunning: true }));
  expect((await texts(row1)).join("")).toContain("running");
  expect((await texts(row2)).join("")).toContain("running");
  await row1.unmount();
  await row2.unmount();

  await $.command.run({ command: "agy", args: "" });
  const pane = await $.ui.mount(paneProps(64, 24));
  const paneJoined = (await texts(pane)).join(" ");
  expect(paneJoined).toContain("first task");
  expect(paneJoined).toContain("second task");
  await pane.unmount();

  await clock.advance(10_000);
  await Promise.all([c1, c2]);

  // Case 2: simultaneous identical-tool calls still show running (not stuck on starting).
  activeRuns = [
    liveRun({ runId: "run_sim_00000001", startedAt: 25_200 }),
    liveRun({ runId: "run_sim_00000002", startedAt: 25_250 }),
  ];
  const s1 = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f15-s1", prompt: "sim A" });
  const s2 = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-f15-s2", prompt: "sim B" });
  await clock.advance(2_500);
  const simRow = await $.ui.mount(toolUse("tu-f15-s1", { isRunning: true }));
  const simText = (await texts(simRow)).join("");
  expect(simText).toContain("running");
  expect(simText).not.toContain("starting");
  await simRow.unmount();
  await clock.advance(10_000);
  await Promise.all([s1, s2]);
});

test("F16: headless /agy does not start background poller or duplicate status fetch", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    placed: () => false,
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  await $.session.start({ surface: "terminal", isInteractive: false, cwd: "/work" });
  mcpCalls.length = 0;

  const res = (await $.command.run({ command: "agy", args: "" })) as { text?: string };
  expect(res.text).toContain("AGY monitor");
  await clock.advance(10_000);
  expect(mcpCalls.filter((c) => c.tool === "agy_status")).toHaveLength(1);
});

test("F17: deniedNames preserves tool names containing closing parens", async () => {
  const raw = [
    `[antigravity-mcp ${NONCE}] model: gemini-4-neon | run: ${RUN_A}`,
    `[antigravity-mcp ${NONCE}] agy answered but 2 tool action(s) were auto-denied (Bash(git status), Write(src/a.ts)) — the answer may be incomplete.`,
  ].join("\n");
  const parsed = parseNonceHeader(raw);
  expect(parsed?.deniedActions).toBe(2);
  expect(parsed?.deniedNames).toEqual(["Bash(git status)", "Write(src/a.ts)"]);
});

test("F18: requestedEffort is persisted on completed calls and shown in ToolUse and Live detail", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
  });
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon | run: ${RUN_A} | tokens: 900`, "done"),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-f18",
    prompt: "verify effort display",
    effort: "xhigh",
  });

  const row = await $.ui.mount(toolUse("tu-f18"));
  expect((await texts(row)).join("")).toContain("gemini-4-neon (xhigh)");
  await row.unmount();

  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  expect((await texts(pane)).some((x) => x.includes("gemini-4-neon (xhigh)"))).toBe(true);
  await pane.unmount();
});

test("F19: errors merely mentioning cancel or interrupt stay failed and remain in History Problems filter", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        recentRuns: [
          recentRun({
            runId: RUN_A,
            status: "error",
            error: "Duplicate write run already running: use cancel_run to stop it",
            finishedAt: 15_000,
          }),
          recentRun({
            runId: RUN_B,
            status: "error",
            error: "TypeError in interruptHandler() while parsing stream",
            finishedAt: 16_000,
          }),
        ],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "history" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 20));
  await pane.press({ key: "agy-history-filter" });
  const t = await texts(pane);
  expect(t.filter((x) => x === "failed     ")).toHaveLength(2);
  await pane.unmount();
});

test("F20: non-finite remainingFraction and secondsLeft never render NaN", async () => {
  const mk = (type: string) => (props: Record<string, unknown>) => ({
    type,
    props,
    children: (props.children as Array<UiNode | string>) ?? [],
  });
  const els = modelsBody({
    Box: mk("Box"),
    Text: mk("Text"),
    Button: mk("Button"),
    cols: 60,
    rows: 24,
    budget: 20,
    now: 10_000,
    sep: " | ",
    selected: null,
    act: { setModel: () => {} },
    snapshot: snapshot({
      quota: {
        available: true,
        groups: [
          {
            name: "Gemini 4",
            buckets: [
              {
                name: "5-hour",
                window: "5h",
                remainingFraction: Number.NaN,
                disabled: false,
              },
              {
                name: "weekly",
                window: "week",
                remainingFraction: Number.POSITIVE_INFINITY,
                disabled: false,
              },
            ],
          },
        ],
      },
      cooldowns: [{ model: "gemini-4-neon", secondsLeft: Number.NaN }],
    }),
  } as never) as unknown as UiNode[];

  const joined = els.flatMap((el) => collectTexts(el)).join(" ");
  expect(joined).not.toContain("NaN");
  expect(joined).not.toContain("Infinity");
  expect(joined).toContain("left not reported");
  expect(joined).toContain("cooldown: gemini-4-neon");
});
