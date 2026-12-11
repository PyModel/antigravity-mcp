// AGY Monitor: names, the three views, truthful state, and the actions that
// fit the moment. Every assertion is about what a person can read or do.
import { expect, test, type Engine } from "claude-code/testing";
import {
  NONCE,
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
  liveRun,
  bandProps,
  paneProps,
  recentRun,
  runCommand,
  snapshot,
  stubSession,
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
test("a narrow filter change dismisses the previously opened run and its Stop action", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "First active" }),
          liveRun({ runId: RUN_B, title: "Second active" }),
        ],
        recentRuns: [
          recentRun({
            runId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
            title: "Quota failed",
            status: "error",
            error: "quota exhausted",
          }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(32, 12));
  await pane.press({ key: "agy-run-" + RUN_A });
  await clock.advance(100);
  await pane.redraw();
  await pane.press({ key: "agy-filter-attention" });
  await clock.advance(100);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  expect(await pane.find({ key: "agy-stop" })).toBeUndefined();
  await pane.unmount();
  expect(out).toContain("Quota failed");
});
test("Help hides controls that would act on the background view", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-help" });
  await clock.advance(100);
  await pane.redraw();
  const active = [
    !!(await pane.find({ key: "agy-stop" })),
    !!(await pane.find({ key: "agy-search" })),
  ];
  await pane.unmount();
  expect(active).toEqual([false, false]);
});
test("partial output on a running record is still live", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: () => ({
      text: recordText(RUN_A, { output: "Example live text" }).replace(
        "agy output begins",
        "agy partial output begins",
      ),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(100);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  await pane.unmount();
  expect(out).toContain("Example live text");
  expect(out).toContain("Live output");
  expect(out).not.toContain("the run stopped");
});
test("an incomplete scan does not promise an unchanged workspace", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: () => ({
      text:
        recordText(RUN_A) +
        "\n[antigravity-mcp " +
        NONCE +
        "] changed files: none observed (scan incomplete)",
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-files" });
  await clock.advance(100);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  await pane.unmount();
  expect(out).toContain("scan incomplete");
  expect(out).not.toContain("No file changed");
});
test("local clipping is not a server omission", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    getRun: () => ({
      text: recordText(RUN_A, {
        output: Array.from({ length: 205 }, (_, i) => "line " + i).join("\n"),
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(88, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(100);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  await pane.unmount();
  expect(out).toContain("line 204");
  expect(out).toContain("Monitor clipped 5 earlier lines");
  expect(out).not.toContain("omitted by the server");
});

test("submitted activity searches keep their target after a resize and Help returns to the field", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({ activeRuns: [liveRun({ title: "Active run", preview: "needle in preview" })] }),
  });
  const narrow = await $.ui.mount(paneProps(32, 12));
  await narrow.press({ key: "agy-search" });
  await narrow.input({ key: "agy-search-input", kind: "change", text: "needle" });
  await narrow.press({ key: "agy-help" });
  await clock.advance(50);
  await narrow.redraw();
  expect(await narrow.find({ key: "agy-search-input" })).toBeUndefined();
  await narrow.press({ key: "agy-help" });
  await clock.advance(50);
  await narrow.redraw();
  expect((await narrow.find({ key: "agy-search-input" }))?.props.value).toBe("needle");
  await narrow.input({ key: "agy-search-input", kind: "submit", text: "needle" });
  await clock.advance(100);
  await narrow.unmount();
  const wide = await $.ui.mount(paneProps(64, 24));
  const visible = (await texts(wide)).join("|");
  expect(visible).toContain("Filter (activity)");
  expect(visible).toContain("needle in preview");
  expect(visible).not.toContain("No run matches");
  await wide.unmount();
});

test("every returned file after the first fifty remains reachable and copyable", async ($, on) => {
  const { clock, copyEvents } = await openMonitor($, on, {
    copyResult: true,
    status: () => snapshot({ activeRuns: [liveRun()] }),
    getRun: () => ({
      text: recordText(RUN_A, {
        files: Array.from({ length: 55 }, (_, i) => `M src/file-${i}.ts (sha256:aaaa -> bbbb)`),
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-files" });
  await clock.advance(150);
  await pane.redraw();
  await pane.press({ key: "agy-files-next" });
  await clock.advance(100);
  await pane.redraw();
  await pane.press({ key: "agy-file-54" });
  await clock.advance(100);
  expect(copyEvents).toContainEqual({ text: "src/file-54.ts", surface: "terminal" });
  expect(await pane.find({ key: "agy-files-prev" })).toBeDefined();
  await pane.unmount();
});

test("Details distinguishes saved, requested and actual models and shows recovery and timing data", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun()],
        preference: { model: "saved-default" },
        faults: [{ component: "launcher", code: "ENOENT", summary: "missing launcher" }],
      }),
    getRun: () => ({
      text: [
        recordText(RUN_A) +
          " | resumed: no | requested model: chosen | model: observed | deadline: 19000 | last step: 9 | steering: 1 pending",
        ...["next: check state", "retry: check inputs", "resumable: follow_up"].map(
          (text) => `[antigravity-mcp ${NONCE}] ${text}`,
        ),
      ].join("\n"),
    }),
  });
  const pane = await $.ui.mount(paneProps(88, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(150);
  await pane.redraw();
  const visible = (await texts(pane)).join("|");
  for (const expected of [
    "Saved default model: saved-default",
    "Requested model: chosen",
    "Actual model: observed",
    "Session not resumed",
    "Next: check state",
    "Retry: check inputs",
    "Resume: follow_up",
    "Steering: 1 pending",
    "Deadline: ",
    "Last step: 9",
    "Last contact: ",
    "Next refresh: ",
    "Previous launcher fault (ENOENT)",
  ])
    expect(visible).toContain(expected);
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", kind: "submit", text: "saved-default" });
  await clock.advance(100);
  await pane.redraw();
  const matched = (await texts(pane)).join("|");
  expect(matched).toContain("Saved default model: saved-default");
  expect(matched).not.toContain("Requested model: chosen");
  await pane.unmount();
});

test("final records with no output do not promise more lines", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_A })] }),
    getRun: () => ({ text: recordText(RUN_A, { state: "completed" }) }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).join("|")).toContain("Run ended without captured output");
  await pane.unmount();
});

test("a narrow prompt band preserves the unseen attention count before active runs", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun()],
        recentRuns: [recentRun({ status: "error", error: "failed", finishedAt: 20000 })],
      }),
  });
  on("tool.call", () => ({ result: "ok" }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-band", prompt: "x" });
  await clock.advance(500);
  const band = await $.ui.mount({ ...bandProps({ bodyColumns: 24 }), surface: "terminal" });
  expect((await texts(band)).join("")).toMatch(/!1|1 alert/);
  expect(await band.find({ key: "agy-open-monitor" })).toBeDefined();
  await band.unmount();
});

test("Details copies a complete retained session id even if it exceeds the viewport", async ($, on) => {
  const session = "session-" + "a".repeat(90) + "-end";
  const { clock, copyEvents } = await openMonitor($, on, {
    copyResult: true,
    status: () => snapshot({ activeRuns: [liveRun({ conversationId: session })] }),
    getRun: () => ({ text: recordText(RUN_A) }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(100);
  await pane.redraw();
  await pane.press({ key: "agy-copy-session" });
  await clock.advance(100);
  expect(copyEvents).toContainEqual({ text: session, surface: "terminal" });
  await pane.unmount();
});

test("search brings an Output match past the right edge into view", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
    getRun: () => ({ text: recordText(RUN_A, { output: "a".repeat(100) + "needle" }) }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(100);
  await pane.redraw();
  await pane.press({ key: "agy-search" });
  await pane.input({ key: "agy-search-input", kind: "submit", text: "needle" });
  await clock.advance(100);
  await pane.redraw();
  expect((await texts(pane)).join("|")).toContain("…needle");
  await pane.unmount();
});

test("startup failure shows a reconnect action instead of an empty active list", async ($, on) => {
  await openMonitor($, on, {
    connectResult: { isConnected: false, status: "failed", error: "connection refused" },
  });
  const pane = await $.ui.mount(paneProps(80, 24));
  const visible = (await texts(pane)).join("|");
  expect(visible).toContain("Startup failed");
  expect(visible).toContain("/mcp");
  expect(visible).not.toContain("No active runs.");
  await pane.unmount();
});

test("More cycles all views at sixteen columns and switches filters without a hidden Stop", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  const pane = await $.ui.mount(paneProps(16, 8));
  for (const expected of ["Output", "Files", "Details", "Activity"]) {
    await pane.press({ key: "agy-view-more" });
    await clock.advance(50);
    await pane.redraw();
    expect((await texts(pane)).join("|")).toContain(expected);
  }
  await pane.press({ key: "agy-filter-more" });
  await clock.advance(50);
  await pane.redraw();
  expect(await pane.find({ key: "agy-stop" })).toBeUndefined();
  await pane.unmount();
});
