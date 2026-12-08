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
  expect(all).toContain("AGY ");
  expect(all.some((t) => /^antigravity-mcp 2\.2\.0 \| agy 1\.5\.26$/.test(t))).toBe(true);
  expect(all).toContain("connected");
  expect(all).toContain("live");
  expect(all.some((t) => /^  ID +TASK +STATE +ELAPSED$/.test(t))).toBe(true);
  // Selected row: marker, short id, name; state word in its own colored segment.
  expect(all.some((t) => t.startsWith("> 9f2c1a Refactor the session"))).toBe(true);
  expect(all.some((t) => t.startsWith("  0a0b0c "))).toBe(true);
  expect(all).toContain("failed     ");
  // Detail: whole name wrapped, step, workspace, honest call outcome.
  expect(all.some((t) => t.includes("cannot overwrite a newer one"))).toBe(true);
  expect(all).toContain("running");
  expect(all.some((t) => /^ \| step 3 tool_call \| elapsed \d+s \| 1\.8k tok$/.test(t))).toBe(true);
  expect(all.some((t) => t === "workspace /work/apps/api")).toBe(true);
  expect(
    all.some((t) => t.includes("call returned a run id; the run goes on in the background")),
  ).toBe(true);
  // Every row fits the body: 64 columns less two cells of padding a side;
  // the selected task's whole name wraps onto at most two rows.
  for (const t of all) {
    expect(t.length).toBeLessThanOrEqual(
      t.startsWith("Refactor the session refresh path") ? 120 : 60,
    );
  }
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
  expect(await compact.find({ type: "Text", text: "1 " })).toBeDefined();
  expect(await compact.find({ type: "Text", text: "Hist" })).toBeDefined();
  await compact.unmount();
});

test("short panes drop events, then metadata, then finished rows; name, state and selection stay", async ($, on) => {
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
  const s = await texts(short);
  expect(s.some((x) => / s\d+ tool_call: /.test(x))).toBe(false);
  expect(s.some((x) => x.startsWith("run run_m1abc"))).toBe(false);
  expect(s.some((x) => x.startsWith("> 9f2c1a"))).toBe(true);
  expect(s.some((x) => x === "running")).toBe(true);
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
  expect(t).toContain("modified src/session/refresh.ts");
  expect(t.some((x) => /^added    \.\.\..*component-implementation\.tsx$/.test(x))).toBe(true);
  expect(t.some((x) => x.endsWith("[gitignored]"))).toBe(true);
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
  expect(t).toContain("  5h     82% left  resets 14:05");
  expect(t).toContain("  week  left not reported");
  expect(t.some((x) => x.startsWith("Use sets the default on this machine"))).toBe(true);
  await pane.press({ key: "agy-refresh" });
  expect(mcpCalls.some((c) => c.tool === "agy_status" && c.args?.force_refresh === true)).toBe(
    true,
  );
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

test("a reply sent before a session restart is dropped; old data reads stale", async ($, on) => {
  let calls = 0;
  let hang = false;
  const { clock } = stubSession(on, {
    status: () => {
      calls += 1;
      return snapshot({
        activeRuns: [liveRun({ runId: calls === 1 ? "run_old_00000001" : RUN_A })],
      });
    },
    // The first reply takes 3 s; the restart lands while it is out.
    statusDelayMs: () => (hang ? 120_000 : calls === 0 ? 3000 : 0),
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
  await clock.advance(2500);
  const pane = await $.ui.mount(paneProps(64, 20));
  let t = await texts(pane);
  expect(t.some((x) => x.startsWith("  000000") || x.startsWith("> 000000"))).toBe(false);
  await pane.unmount();

  // Then the server stops answering in time.
  hang = true;
  await clock.advance(30_000);
  const later = await $.ui.mount(paneProps(64, 20));
  t = await texts(later);
  expect(t.some((x) => x === "stale" || x === "Refresh timed out")).toBe(true);
  await later.unmount();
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
    for (const x of await texts(pane)) {
      let w = 0;
      for (const ch of x) w += /[　-鿿＀-｠]/.test(ch) ? 2 : 1;
      expect(w).toBeLessThanOrEqual(inner * 2);
    }
    await pane.unmount();
  }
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
