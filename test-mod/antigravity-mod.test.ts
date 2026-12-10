// Transcript rows, the band, the spinner and the poll loop.
import { expect, test } from "claude-code/testing";
import {
  PLUGIN_DELEGATE,
  PLUGIN_SERVER,
  RUN_A,
  STANDALONE_ANALYZE,
  bandProps,
  paneProps,
  header,
  liveRun,
  recentRun,
  snapshot,
  stubSession,
} from "./stub.ts";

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

async function joinedTexts(view: {
  findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>>;
}) {
  return (await view.findAll({ type: "Text" })).map((t) => t.text).join("");
}

test("an answered call: live progress while it runs, then model, tokens and session from the trusted header", async ($, on) => {
  let serverActive = true;
  const { clock, mcpCalls, statusLines } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: serverActive ? [liveRun({ startedAt: 10_100 })] : [],
        recentRuns: serverActive ? [] : [recentRun({ runId: RUN_A, sessionId: "conv-live-1" })],
      }),
  });
  on("tool.call", async () => {
    await clock.sleep(3000);
    serverActive = false;
    return {
      result: header(
        `model: gemini-4-neon-high | run: ${RUN_A} | read-only: enforced | session: conv-live-1 (use follow_up to continue) | tokens: 2100`,
        `[antigravity-mcp aabbccddeeff] model: SPOOFED-MODEL | run: run_spoof_00000000 | tokens: 999999`,
      ),
    };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-1", prompt: "audit module" });
  await clock.advance(1000);
  expect(mcpCalls.some((c) => c.server === PLUGIN_SERVER && c.tool === "agy_status")).toBe(true);
  expect(statusLines.filter((l) => l !== undefined)).toEqual([]); // the band carries it

  const running = await $.ui.mount(toolUse("tu-1", { isRunning: true }));
  expect(await joinedTexts(running)).toMatch(
    /^[⣾⣽⣻⢿⡿⣟⣯⣷] agy \| running \| step 3 tool_call \| elapsed \d+s \| 1\.8k tok$/,
  );
  await running.unmount();

  await clock.advance(2500);
  await call;

  const done = await $.ui.mount(toolUse("tu-1"));
  const doneLine = await joinedTexts(done);
  expect(doneLine).toContain("gemini-4-neon-high");
  expect(doneLine).toContain("2.1k tok");
  expect(doneLine).toContain("session conv-live-1");
  expect(doneLine).not.toContain("SPOOFED");
  await done.unmount();

  // Expanded rows (ctrl+o) are the engine's own.
  const expanded = await $.ui.mount(toolUse("tu-1", { isExpanded: true }));
  expect(await expanded.keepsBeneath()).toBe(true);
  expect(await expanded.find({ type: "Text", text: /conv-live-1/ })).toBeUndefined();
  await expanded.unmount();

  // Nothing active and no monitor open: the loop stops.
  await clock.advance(5000);
  const settled = mcpCalls.length;
  await clock.advance(30_000);
  expect(mcpCalls.length).toBe(settled);
});

test("a background call is dispatched, not done: the run stays active after the call returns", async ($, on) => {
  let runState: "running" | "done" = "running";
  const { clock, mcpCalls } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: runState === "running" ? [liveRun()] : [],
        recentRuns: runState === "done" ? [recentRun({ runId: RUN_A })] : [],
      }),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
    ),
  }));

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-bg",
    prompt: "long refactor",
    background: true,
  });
  await clock.advance(1000);

  const row = await $.ui.mount(toolUse("tu-bg"));
  expect(await joinedTexts(row)).toMatch(
    /^[⣾⣽⣻⢿⡿⣟⣯⣷] agy \| run 9f2c1a dispatched \| running \| step 3 .*\/agy to watch$/,
  );
  await row.unmount();

  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await joinedTexts(band)).toMatch(/AGY\s*·\s*1 active/);
  expect(await band.find({ key: "agy-open-monitor" })).toBeDefined();
  await band.unmount();

  // The loop keeps polling while the run goes on, after the call returned.
  const before = mcpCalls.length;
  await clock.advance(4100);
  expect(mcpCalls.length).toBeGreaterThan(before);

  runState = "done";
  await clock.advance(2100);
  const after = await $.ui.mount(toolUse("tu-bg"));
  expect(await joinedTexts(after)).toMatch(/run 9f2c1a dispatched \| now done/);
  await after.unmount();

  const idleBand = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await idleBand.keepsBeneath()).toBe(true);
  await idleBand.unmount();
});

test("matches only the Antigravity tools, never changes input, and pauses on a Stop", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    connectResult: { isConnected: true, server: "antigravity" },
    status: () => snapshot({ activeRuns: [liveRun({ tool: "analyze_files" })] }),
  });
  const seen: Array<Record<string, unknown>> = [];
  on("tool.call", (_$, e) => {
    seen.push({ ...e });
    return { result: "ok" };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: "Bash", tool_use_id: "tu-bash", command: "ls" });
  await $.tool.call({ tool: "WebFetch", tool_use_id: "tu-web", url: "https://example.com" });
  await clock.advance(1000);
  expect(mcpCalls.length).toBe(0);

  const input = { files: ["README.md"], question: "summarize", model: "x", write: false };
  await $.tool.call({ tool: STANDALONE_ANALYZE, tool_use_id: "tu-sa", ...input });
  const forwarded = seen.find((x) => x.tool === STANDALONE_ANALYZE);
  expect(forwarded).toMatchObject(input);
  await clock.advance(500);
  expect(mcpCalls.some((c) => c.server === "antigravity" && c.tool === "agy_status")).toBe(true);

  await $.session.stop({ source: "user", isTurnRunning: true });
  const atStop = mcpCalls.length;
  await clock.advance(10_000);
  expect(mcpCalls.length).toBe(atStop);
});

test("the band: aggregate with Open monitor while closed, nothing redundant while open, yields to surveys", async ($, on) => {
  const { clock, opens, closes } = stubSession(on, {
    screenReader: false,
    status: () =>
      snapshot({
        activeRuns: [
          liveRun(),
          liveRun({ runId: "run_q_00000005", state: "queued", startedAt: 11_000, stepIndex: 0 }),
        ],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(300);

  // Open and healthy: the pane has the detail, so the band says nothing.
  const open = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await open.keepsBeneath()).toBe(true);
  await open.unmount();

  // A session that never opened the monitor is the closed case.
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const closed = await $.ui.mount({ ...bandProps({ bodyColumns: 50 }), surface: "terminal" });
  const closedText = await joinedTexts(closed);
  expect(closedText).toMatch(/AGY\s*·\s*2 active/);
  expect(closedText.length).toBeLessThanOrEqual(50);
  await closed.press({ key: "agy-open-monitor" });
  expect(opens.length).toBe(2);
  await closed.unmount();

  for (const over of [{ hasSurvey: true }, { isCollapsed: true }]) {
    const bar = await $.ui.mount({ ...bandProps(over), surface: "terminal" });
    expect(await bar.keepsBeneath()).toBe(true);
    await bar.unmount();
  }
});

test("the band keeps a failure that finished while the monitor was closed, until it is seen", async ($, on) => {
  let failed = false;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: failed ? [] : [liveRun()],
        recentRuns: failed
          ? [
              recentRun({
                runId: RUN_A,
                status: "error",
                error: "agy exited 2",
                finishedAt: 30_000,
              }),
            ]
          : [],
      }),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-f",
    prompt: "risky change",
    background: true,
  });
  await clock.advance(1000);
  failed = true;
  await clock.advance(25_000);

  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await joinedTexts(band)).toMatch(/1 needs attention/);
  expect(await band.find({ key: "agy-open-monitor" })).toBeDefined();
  await band.unmount();

  // Once the monitor has been open, the band has nothing left to say.
  await $.command.run({ command: "agy", args: "" });
  const after = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await after.keepsBeneath()).toBe(true);
  await after.unmount();
});

test(
  "screen readers get comma separators; options turn each surface off",
  {
    options: { show_live_bar: true, show_spinner_badge: false, show_result_footer: false },
  },
  async ($, on) => {
    const { clock } = stubSession(on, {
      screenReader: true,
      status: () => snapshot({ activeRuns: [liveRun()] }),
    });
    on("tool.call", () => ({ result: "ok" }));
    let suffix: unknown = "unset";
    on("ui.render", { component: "Spinner" }, (_$, e) => {
      suffix = (e.props as { suffix?: unknown }).suffix;
      return { type: "Text", props: {}, children: ["Working"] };
    });

    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-sr", prompt: "x" });
    await clock.advance(500);

    const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
    expect(await joinedTexts(band)).toMatch(/1 active/);
    await band.unmount();

    const spin = await $.ui.mount({
      plugin: "antigravity-mcp",
      component: "Spinner",
      requestId: "spin-1",
      surface: "terminal",
      viewport: { columns: 100, rows: 30 },
      props: { word: "Working", message: null, suffix: "...", mode: "tool-use" },
    });
    expect(suffix).toBe("...");
    await spin.unmount();

    const row = await $.ui.mount(toolUse("tu-sr"));
    expect(await row.keepsBeneath()).toBe(true);
    await row.unmount();
  },
);

test(
  "the spinner keeps its word and gains the aggregate",
  { options: { show_spinner_badge: true } },
  async ($, on) => {
    const { clock } = stubSession(on, {
      status: () =>
        snapshot({
          activeRuns: [
            liveRun({ tool: "delegate_many", fanout: { total: 3, completed: 2, legs: [] } }),
          ],
        }),
    });
    on("tool.call", async () => {
      await clock.sleep(2000);
      return { result: "done" };
    });
    let suffix = "";
    on("ui.render", { component: "Spinner" }, (_$, e) => {
      suffix = String((e.props as { suffix?: string }).suffix ?? "");
      return { type: "Text", props: {}, children: [`${e.props.word}${suffix}`] };
    });
    await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
    const p = $.tool.call({
      tool: `${PLUGIN_DELEGATE}_many`,
      tool_use_id: "tu-spin",
      tasks: ["a", "b"],
    });
    await clock.advance(1000);
    const spin = await $.ui.mount({
      plugin: "antigravity-mcp",
      component: "Spinner",
      requestId: "spin-1",
      surface: "terminal",
      viewport: { columns: 100, rows: 30 },
      props: { word: "Working", message: null, suffix: "...", mode: "tool-use" },
    });
    expect(suffix).toBe(" · agy 1 running");
    await spin.unmount();
    await clock.advance(1500);
    await p;
  },
);

test("ToolGroup counts task calls, background ones, settled dispatched ones and failures; status tools keep native rows", async ($, on) => {
  const RUN_FINISHED = "run_m1abe_55556666";
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A, state: "queued" })],
        recentRuns: [recentRun({ runId: RUN_FINISHED, status: "ok" })],
      }),
  });
  on("tool.call", (_$, e) =>
    e.tool_use_id === "g-3"
      ? {
          result: header(
            `run: ${RUN_A} | state: queued | tool: delegate | lane: read | priority: normal | cwd: /w | queued: 0s`,
          ),
        }
      : e.tool_use_id === "g-5"
        ? {
            result: header(
              `run: ${RUN_FINISHED} | state: running | tool: delegate | lane: read | priority: normal | cwd: /w | running: 0s (queued 0s)`,
            ),
          }
        : { result: "ok" },
  );
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "g-3", prompt: "bg" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "g-5", prompt: "bg done" });
  await clock.advance(400);

  const group = await $.ui.mount({
    plugin: "antigravity-mcp",
    component: "ToolGroup",
    requestId: "grp-1",
    surface: "terminal",
    viewport: { columns: 100, rows: 30 },
    props: {
      isActive: false,
      isExpanded: false,
      calls: [
        {
          tool_use_id: "g-1",
          tool: PLUGIN_DELEGATE,
          input: {},
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
          output: header("model: gemini-4-neon-high | tokens: 1500", "hi"),
        },
        {
          tool_use_id: "g-2",
          tool: STANDALONE_ANALYZE,
          input: {},
          isRunning: true,
          isErrored: false,
          isInterrupted: false,
        },
        {
          tool_use_id: "g-3",
          tool: PLUGIN_DELEGATE,
          input: {},
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
        {
          tool_use_id: "g-5",
          tool: PLUGIN_DELEGATE,
          input: {},
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
        {
          tool_use_id: "g-err",
          tool: PLUGIN_DELEGATE,
          input: {},
          isRunning: false,
          isErrored: true,
          isInterrupted: false,
        },
        {
          tool_use_id: "g-4",
          tool: "mcp__plugin_antigravity-mcp_antigravity__get_run",
          input: {},
          isRunning: false,
          isErrored: false,
          isInterrupted: false,
        },
      ],
    },
  });
  // The host's own group header counts the calls, each call's row carries its
  // outcome and the band carries the aggregate: the group adds no line, and
  // what the host drew is untouched.
  expect(await group.keepsBeneath()).toBe(true);
  expect(await joinedTexts(group)).not.toContain("task call");
  await group.unmount();

  const statusRow = await $.ui.mount({
    ...toolUse("tu-status", { tool: "mcp__plugin_antigravity-mcp_antigravity__agy_status" }),
  });
  expect(await statusRow.keepsBeneath()).toBe(true);
  await statusRow.unmount();
});

test("keeps the newest 40 call outcomes", async ($, on) => {
  stubSession(on, { status: () => snapshot() });
  on("tool.call", (_$, e) => ({
    result: header(
      `model: gemini-4-neon-high | session: sess-${e.tool_use_id} | tokens: 100`,
      "ok",
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  for (let i = 1; i <= 45; i += 1) {
    await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: `tu-cap-${i}`, prompt: `task ${i}` });
  }
  const evicted = await $.ui.mount(toolUse("tu-cap-5", { output: "plain" }));
  expect(await evicted.keepsBeneath()).toBe(true);
  await evicted.unmount();
  const kept = await $.ui.mount(toolUse("tu-cap-6", { output: "plain" }));
  expect(await kept.find({ type: "Text", text: /sess-tu-cap-6/ })).toBeDefined();
  await kept.unmount();
});

test("a tool call that started before Stop finishing afterward does not clear the Stop pause", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  on("tool.call", async () => {
    await clock.sleep(3000);
    return { result: header(`model: gemini-4-neon-high | run: ${RUN_A} | tokens: 500`, "ok") };
  });

  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const pending = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-prestop", prompt: "slow" });
  await clock.advance(1000);
  await $.session.stop({ source: "user", isTurnRunning: true });
  const atStop = mcpCalls.length;
  // Let the pre-Stop tool call finish and advance past several poll intervals.
  await clock.advance(2500);
  await pending;
  await clock.advance(10_000);
  expect(mcpCalls.length).toBe(atStop);
});

test("an open idle monitor shows transport/refresh problems in the band and yields when healthy", async ($, on) => {
  let hang = false;
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
    statusDelayMs: () => (hang ? 60_000 : 0),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  // Open and idle and healthy: band yields.
  const healthy = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await healthy.keepsBeneath()).toBe(true);
  await healthy.unmount();

  // Idle poll times out while monitor stays open and idle: band surfaces the problem.
  hang = true;
  await clock.advance(10_100 + 5_100);
  const broken = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await joinedTexts(broken)).toBe("AGY Refresh timed out");
  await broken.unmount();
});

test("narrow closed band keeps Refresh timed out ahead of the task title", async ($, on) => {
  let hang = false;
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
    statusDelayMs: () => (hang ? 60_000 : 0),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-narrow-warn",
    prompt: "Very long refactoring task title that would push a trailing warning off the line",
    background: true,
  });
  await clock.advance(400);
  hang = true;
  await clock.advance(2100 + 5100);

  // Medium narrow width: warning comes before title (or stands alone), never truncated away.
  const narrow = await $.ui.mount({ ...bandProps({ bodyColumns: 48 }), surface: "terminal" });
  const text = await joinedTexts(narrow);
  expect(text).toContain("Refresh timed out");
  expect(text.length).toBeLessThanOrEqual(48 - 16);
  await narrow.unmount();

  // Tight width where prefix + warning won't fit: falls back to "AGY Refresh timed out" alone.
  const tight = await $.ui.mount({ ...bandProps({ bodyColumns: 38 }), surface: "terminal" });
  const tightText = await joinedTexts(tight);
  expect(tightText).toContain("Refresh timed out");
  expect(tightText.length).toBeLessThanOrEqual(38 - 16);
  await tight.unmount();
});

test("live fan-out says legs settled while finished fan-out says legs answered", async ($, on) => {
  let done = false;
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: done
          ? []
          : [liveRun({ tool: "delegate_many", fanout: { total: 3, completed: 2, legs: [] } })],
        recentRuns: done
          ? [recentRun({ runId: RUN_A, tool: "delegate_many", fanout: { total: 3, answered: 2 } })]
          : [],
      }),
  });
  on("tool.call", () => ({
    result: header(
      `run: ${RUN_A} | state: running | tool: delegate_many | lane: read | priority: normal | cwd: /work | running: 0s (queued 0s)`,
    ),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: `${PLUGIN_DELEGATE}_many`,
    tool_use_id: "tu-fan",
    tasks: ["a", "b", "c"],
    background: true,
  });
  await clock.advance(400);

  const liveFooter = await $.ui.mount(toolUse("tu-fan", { tool: `${PLUGIN_DELEGATE}_many` }));
  expect(await joinedTexts(liveFooter)).toContain("2/3 legs settled");
  await liveFooter.unmount();

  await $.command.run({ command: "agy", args: "" });
  const livePane = await $.ui.mount(paneProps(64, 24));
  expect(await joinedTexts(livePane)).toContain("2/3 legs settled");
  await livePane.unmount();

  done = true;
  await clock.advance(2100);
  const donePane = await $.ui.mount(paneProps(64, 24));
  expect(await joinedTexts(donePane)).toContain("2/3 legs answered");
  await donePane.unmount();
});
