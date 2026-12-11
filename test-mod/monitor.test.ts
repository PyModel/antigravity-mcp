// AGY Monitor: names, the three views, truthful state, and the actions that
// fit the moment. Every assertion is about what a person can read or do.
import { expect, test, type Engine } from "claude-code/testing";
import { displayWidth } from "../hooks/parser.js";
import { MAX_READING_ENTRIES, capReadingEntries } from "../hooks/view-state.ts";
import type { AgyOutputReading } from "../types/index";
import { appendedCount } from "../hooks/poller.js";
import { renderPlainStatusText } from "../hooks/ui/monitor.tsx";
import {
  NONCE,
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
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

function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return view.findAll({ type: "Text" }).then((list) => list.map((t) => t.text));
}

/** A get_run record in the bridge's own words. */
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

async function openMonitor($: Engine, on: On, opts: Parameters<typeof stubSession>[1] = {}) {
  const stub = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await runCommand($, "agy");
  await stub.clock.advance(400);
  return stub;
}

test("/agy opens a focused monitor and starts no work", async ($, on) => {
  const { opens, mcpCalls } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
  });
  expect(opens[0]).toMatchObject({ id: "antigravity-mcp", focus: true, columns: 64 });
  // A poll really happened, and it is the only call the monitor makes: it
  // never dispatches, cancels or steers.
  expect(mcpCalls.length).toBeGreaterThan(0);
  expect(mcpCalls.every((c) => c.tool === "agy_status")).toBe(true);
});

test("a dispatch title names the run; the complete prompt stays in Details", async ($, on) => {
  const longPrompt =
    "Carry out the lane brief in the dispatch document, verify every claim against the " +
    "repository, and write the evidence report to docs/report.md before finishing.";
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon-high | run: ${RUN_A} | state: running`, "dispatched"),
  }));
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
  });
  await toolCall($, {
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-title",
    title: "L1 · Verification evidence",
    prompt: longPrompt,
  });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  const shown = await texts(pane);
  expect(shown.some((t) => t.includes("L1 · Verification evidence"))).toBe(true);
  // The brief itself is not the row's name.
  expect(shown.some((t) => t.startsWith("Carry out the lane brief"))).toBe(false);

  await pane.press({ key: "agy-view-details" });
  await clock.advance(100);
  await pane.redraw();
  const details = (await texts(pane)).join("\n");
  expect(details).toContain("Carry out the lane brief in the dispatch document");
  expect(details).toContain("verification: not reported by this bridge");
  expect(details).toContain("review: not reported by this bridge");
  await pane.unmount();
});

test("the list shows name, state and elapsed, and keeps state when a name is long", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({
            runId: RUN_A,
            title: "A very long lane name that will not fit in a narrow pane at all",
            startedAt: 1_000,
          }),
        ],
        recentRuns: [recentRun({ runId: RUN_B, status: "error", error: "quota exhausted" })],
      }),
  });
  await clock.advance(5_000);
  const pane = await $.ui.mount(paneProps(44, 20));
  const active = (await texts(pane)).join("\n");
  expect(active).toContain("running");
  expect(active).not.toContain("failed");

  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(50);
  await pane.redraw();
  const completed = (await texts(pane)).join("\n");
  expect(completed).toContain("failed");
  // Nothing drawn is wider than the body.
  for (const text of await texts(pane)) expect(text.length).toBeLessThanOrEqual(44);
  await pane.unmount();
});

test("selection is keyed by run id: it survives a refresh and the run finishing", async ($, on) => {
  let active = [
    liveRun({ runId: RUN_A, title: "L1 · Verification evidence" }),
    liveRun({ runId: RUN_B, title: "L4 · Database guards", startedAt: 9_000 }),
  ];
  let recent: Record<string, unknown>[] = [];
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: active, recentRuns: recent }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("L4 · Database guards");

  // The run finishes and a newer one starts: the same run stays selected.
  active = [liveRun({ runId: "run_m1abc_cccccccc", title: "L9 · Newer lane", startedAt: 20_000 })];
  recent = [recentRun({ runId: RUN_B, status: "ok", title: "L4 · Database guards" })];
  await clock.advance(3_000);
  await pane.redraw();
  const shown = (await texts(pane)).join("\n");
  expect(shown).toContain("L4 · Database guards");
  await pane.unmount();
});

test("filters show Active, Attention and Completed with their counts", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A })],
        recentRuns: [
          recentRun({ runId: RUN_B, status: "error", error: "quota exhausted" }),
          recentRun({ runId: "run_m1abc_dddddddd" }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  const first = (await texts(pane)).join("\n");
  expect(first).toContain("Active 1");
  expect(first).toContain("Attention 1");
  expect(first).toContain("Completed 2");
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeDefined();

  await pane.press({ key: "agy-filter-attention" });
  await clock.advance(50);
  await pane.redraw();
  // The list holds only the run that needs a look; the selected run's detail stays.
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeUndefined();
  expect(await pane.find({ key: `agy-run-${RUN_B}` })).toBeDefined();

  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-run-run_m1abc_dddddddd" })).toBeDefined();
  await pane.unmount();
});

test("Activity grounds NOW in what the bridge reported, and an opaque step stays a step", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, preview: "checking verification records", stepIndex: 9 }),
          liveRun({
            runId: RUN_B,
            preview: "",
            stepIndex: 4,
            stepType: "tool_call",
            startedAt: 9_000,
          }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  const grounded = (await texts(pane)).join("\n");
  expect(grounded).toContain("checking verification records");

  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(100);
  await pane.redraw();
  const opaque = (await texts(pane)).join("\n");
  expect(opaque).toContain("Step 4 · tool_call");
  expect(opaque).not.toContain("details unavailable");
  expect(opaque).not.toContain("Running tests");
  await pane.unmount();
});

test("Output shows worker text neutralized, and a bridge error is not worker output", async ($, on) => {
  let fail = false;
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: (args) =>
      fail
        ? { text: "get_run exploded", isError: true }
        : {
            text: recordText(String(args.run_id), {
              output:
                "first line\n\u001b[31mred\u001b[0m token=sk-ant-abcdefghijklmnop1234\nlast line",
            }),
          },
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.redraw();
  const shown = (await texts(pane)).join("\n");
  expect(shown).toContain("first line");
  expect(shown).toContain("last line");
  expect(shown).not.toContain("\u001b[31m");
  expect(shown).not.toContain("sk-ant-abcdefghijklmnop1234");

  fail = true;
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.redraw();
  const errored = (await texts(pane)).join("\n");
  expect(errored).toContain("Could not load output");
  expect(errored).toContain("not the worker's output");
  await pane.unmount();
});

test("a paused reader keeps their lines, sees what arrived, and resumes on demand", async ($, on) => {
  let lines = ["one", "two", "three"];
  let updatedAt = 12_000;
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), { output: lines.join("\n") }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Following the newest lines");

  // The reader pauses: the lines they are on stay put.
  await pane.press({ key: "agy-follow" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Paused");

  // New output arrives: their lines are unchanged and the count is exact.
  lines = ["one", "two", "three", "four", "five"];
  updatedAt = 20_000;
  await clock.advance(3_000);
  await pane.redraw();
  const paused = (await texts(pane)).join("\n");
  expect(paused).toContain("Paused · 2 new lines");
  expect(paused).toContain("three");
  expect(paused).not.toContain("five");

  await pane.press({ key: "agy-follow" });
  await clock.advance(300);
  await pane.redraw();
  const resumed = (await texts(pane)).join("\n");
  expect(resumed).toContain("Following the newest lines");
  expect(resumed).toContain("five");
  await pane.unmount();
});

test("Files show the name first, the path second, and copy the path", async ($, on) => {
  const { clock, copies } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, mode: "accept-edits" })] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), {
        state: "completed",
        files: [
          "M src/deep/nested/directory/parser.ts (sha256:aaaaaaaaaaaa -> bbbbbbbbbbbb)",
          "A docs/report.md (sha256:cccccccccccc)",
        ],
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-files" });
  await clock.advance(200);
  await pane.redraw();
  const shown = await texts(pane);
  expect(shown.some((t) => t.includes("parser.ts"))).toBe(true);
  expect(shown.some((t) => t.includes("report.md"))).toBe(true);
  expect(shown.join("\n")).toContain("not attributed to the run");

  await pane.press({ key: "agy-file-1" });
  await clock.advance(50);
  expect(copies).toContain("docs/report.md");
  await pane.unmount();
});

test("Stop confirms with the run's name, asks the bridge, and waits for the outcome", async ($, on) => {
  let cancelled = false;
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: cancelled
          ? []
          : [liveRun({ runId: RUN_A, title: "L1 · Verification evidence" })],
        recentRuns: cancelled
          ? [recentRun({ runId: RUN_A, status: "error", error: "cancelled" })]
          : [],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  await pane.redraw();
  const asked = (await texts(pane)).join("\n");
  expect(asked).toContain("Stop L1 · Verification evidence?");

  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  await pane.redraw();
  expect(mcpCalls.some((c) => c.tool === "cancel_run" && c.args?.run_id === RUN_A)).toBe(true);
  expect((await texts(pane)).join("\n")).toContain("Stopping");

  // The bridge reports the outcome; only then does the request clear.
  cancelled = true;
  await clock.advance(3_000);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).not.toContain("Stopping…");
  await pane.unmount();
});

test("a refused stop request says so and starts nothing", async ($, on) => {
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    cancelRun: () => ({ text: "run already finished", isError: true }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-stop" });
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  await pane.redraw();
  expect(mcpCalls.some((c) => c.tool === "cancel_run")).toBe(true);
  expect((await texts(pane)).join("\n")).toContain("Stop request failed");
  await pane.unmount();
});

test("a narrow pane navigates between the list and the run, and Back returns", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A }), liveRun({ runId: RUN_B, startedAt: 9_000 })],
      }),
  });
  const pane = await $.ui.mount(paneProps(30, 20));
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeDefined();

  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(100);
  await pane.redraw();
  expect(await pane.find({ key: "agy-back" })).toBeDefined();
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeUndefined();

  await pane.press({ key: "agy-back" });
  await clock.advance(100);
  await pane.redraw();
  expect(await pane.find({ key: `agy-run-${RUN_A}` })).toBeDefined();
  await pane.unmount();
});

test("search stands every hotkey down, so typing is only typing", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  const before = await pane.find({ key: "agy-view-output" });
  expect(before?.props.hotkey).toBe("2");

  await pane.press({ key: "agy-search" });
  await clock.advance(50);
  await pane.redraw();
  const during = await pane.find({ key: "agy-view-output" });
  expect(during?.props.hotkey).toBeUndefined();
  expect(await pane.find({ key: "agy-search-input" })).toBeDefined();

  // Typing into the field leaves the view where it was.
  // Filters and the stop confirmation are unarmed too while the field is open.
  expect((await pane.find({ key: "agy-filter-active" }))?.props.hotkey).toBeUndefined();
  expect((await pane.find({ key: "agy-stop" }))?.props.hotkey).toBeUndefined();

  await pane.input({ key: "agy-search-input", text: "s", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-search-input" })).toBeDefined();
  // Typing "s" did not press Search again, and the view did not move.
  expect((await texts(pane)).some((t) => t === "NOW")).toBe(true);
  await pane.unmount();
});

test("an unreadable overlap is not counted, so the reader is only told output arrived", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), { output: "alpha\nbeta\ngamma" }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.press({ key: "agy-follow" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Paused");

  // The retained window slid past everything the reader had: no overlap, no count.
  expect(appendedCount(["alpha"], ["delta", "epsilon"])).toBeNull();
  expect(appendedCount(["alpha", "beta"], ["beta", "gamma"])).toBe(1);
  expect(appendedCount([], ["only"])).toBe(1);
  expect(appendedCount(["alpha"], [])).toBe(0);
  await pane.unmount();
});

test("a narrow pane keeps the list when its sole row is not the run on screen", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ runId: RUN_A, title: "L1 · Verification evidence" })],
        recentRuns: [recentRun({ runId: RUN_B, title: "L2 · Schema review" })],
      }),
  });
  const pane = await $.ui.mount(paneProps(30, 20));
  // Completed holds one row, but the run on screen is the active one.
  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(100);
  await pane.redraw();
  expect(await pane.find({ key: `agy-run-${RUN_B}` })).toBeDefined();
  expect(await pane.find({ key: "agy-back" })).toBeUndefined();
  await pane.unmount();
});

test("every run stays reachable: the list pages instead of cutting rows off", async ($, on) => {
  const runs = Array.from({ length: 12 }, (_, i) =>
    recentRun({ runId: `run_m1abc_${String(i).padStart(8, "0")}`, title: `Lane ${i}` }),
  );
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [], recentRuns: runs }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(100);
  await pane.redraw();
  // Newest first: the oldest run is not on the first page, and a pager says so.
  expect(await pane.find({ key: "agy-list-older" })).toBeDefined();
  expect(await pane.find({ key: "agy-run-run_m1abc_00000000" })).toBeUndefined();

  await pane.press({ key: "agy-list-older" });
  await clock.advance(50);
  await pane.press({ key: "agy-list-older" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-list-newer" })).toBeDefined();
  expect(await pane.find({ key: "agy-run-run_m1abc_00000000" })).toBeDefined();
  await pane.unmount();
});

test("a long prompt says so in Details instead of pretending to be complete", async ($, on) => {
  const longPrompt = `Carry out the lane brief. ${"detail ".repeat(400)}`;
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon-high | run: ${RUN_A} | state: running`, "dispatched"),
  }));
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
  });
  await toolCall($, {
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-long",
    title: "L1 · Verification evidence",
    prompt: longPrompt,
  });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("The prompt was cut at 2000 characters");
  await pane.unmount();
});

test("the plain-text status sanitizes a title the bridge reported", () => {
  const text = renderPlainStatusText({
    snapshot: snapshot({
      activeRuns: [liveRun({ runId: RUN_A, title: "Review\n\u001b[31mred" })],
      recentRuns: [],
    }),
    activeCalls: {},
    completedCalls: {},
    connection: { status: "connected", server: null },
    fresh: { status: "ok", lastSuccessAt: 10_000, lastAttemptAt: 10_000, error: null },
    now: 10_000,
  });
  expect(text).not.toContain("\u001b");
  expect(text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(1);
});

test("a session switch forgets the output stamp, so a later poll refetches", async ($, on) => {
  let updatedAt = 12_000;
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), { output: "one\ntwo\nthree" }),
    }),
    // The engine still reports the monitor open, so the new session polls again.
    panes: () => [
      {
        id: "antigravity-mcp",
        title: "AGY Monitor",
        isShown: true,
        isFocused: true,
        isPlaced: true,
      },
    ],
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  const before = mcpCalls.filter((c) => c.tool === "get_run").length;

  // A new session replaces the transcript; nothing half-open carries over.
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await clock.advance(100);
  // The run did not move on, yet the next poll loads its output again.
  await clock.advance(3_000);
  expect(mcpCalls.filter((c) => c.tool === "get_run").length).toBeGreaterThan(before);
  await pane.unmount();
});

test("reading state is bounded: older runs lose their saved position", () => {
  const all: Record<string, AgyOutputReading> = {};
  for (let i = 0; i < MAX_READING_ENTRIES + 10; i += 1) {
    all[`run_${i}`] = {
      follow: false,
      offset: 3,
      pendingNew: 0,
      pendingExact: true,
      frozenLines: [],
    };
  }
  const capped = capReadingEntries(all);
  expect(Object.keys(capped)).toHaveLength(MAX_READING_ENTRIES);
  // The newest writes survive; the oldest are dropped.
  expect(Object.keys(capped)).toContain(`run_${MAX_READING_ENTRIES + 9}`);
  expect(Object.keys(capped)).not.toContain("run_0");
});

test("a settled stop request does not block stopping another run", async ($, on) => {
  let aFinished = false;
  const { clock, mcpCalls } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: aFinished
          ? [liveRun({ runId: RUN_B, startedAt: 9_000 })]
          : [liveRun({ runId: RUN_A }), liveRun({ runId: RUN_B, startedAt: 9_000 })],
        recentRuns: aFinished ? [recentRun({ runId: RUN_A })] : [],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-run-${RUN_A}` });
  await clock.advance(50);
  await pane.press({ key: "agy-stop" });
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);

  // The bridge reports A's outcome, so B can be stopped next.
  aFinished = true;
  await clock.advance(3_000);
  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(100);
  await pane.press({ key: "agy-stop" });
  await clock.advance(50);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Stop ");
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  expect(mcpCalls.some((c) => c.tool === "cancel_run" && c.args?.run_id === RUN_B)).toBe(true);
  await pane.unmount();
});

test("Details shows the title the run record kept, even without a call record", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [],
        recentRuns: [recentRun({ runId: RUN_B, title: "L2 · Schema review" })],
      }),
    getRun: (args) => ({
      text: recordText(String(args.run_id), { state: "completed" }).replace(
        "| tool: delegate |",
        "| tool: delegate | title: L2 · Schema review |",
      ),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(100);
  await pane.press({ key: "agy-view-details" });
  await clock.advance(300);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("dispatched title: L2 · Schema review");
  await pane.unmount();
});

test("long Unicode names never overflow the body", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "検証証拠の長いレーン名・データベースガード" }),
          liveRun({
            runId: RUN_B,
            title: "🧪🧪🧪 emoji lane with a very long name indeed",
            startedAt: 9_000,
          }),
        ],
      }),
  });
  await clock.advance(100);
  const pane = await $.ui.mount(paneProps(40, 20));
  for (const text of await texts(pane)) {
    expect(displayWidth(text)).toBeLessThanOrEqual(40);
  }
  // A row is the sum of its parts, measured in terminal cells.
  for (const key of [`agy-run-${RUN_A}`, `agy-run-${RUN_B}`]) {
    const row = (await pane.find({ key })) as { children?: unknown[] } | undefined;
    let width = 0;
    for (const child of row?.children ?? []) {
      if (typeof child === "string") {
        width += displayWidth(child);
        continue;
      }
      const kids = (child as { children?: unknown[] }).children ?? [];
      width += displayWidth(kids.filter((k) => typeof k === "string").join(""));
    }
    expect(width).toBeLessThanOrEqual(40);
  }
  await pane.unmount();
});
