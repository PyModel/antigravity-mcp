// Poll-loop lifecycle and call↔run concurrency, re-ported after the redesign
// replaced the old pane tests: a stop must leave no zombie timer, a session
// switch must drop the previous epoch's in-flight poll, a hung call must
// expire so refresh and Output recover, and two calls of one tool must each
// take their own run.
import { expect, test } from "claude-code/testing";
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
} from "./stub.ts";

function texts(view: { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> }) {
  return view.findAll({ type: "Text" }).then((list) => list.map((t) => t.text));
}

function recordText(runId: string, output?: string) {
  const lines = [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: completed | tool: delegate | cwd: /work | run time: 1s (queued 0s)`,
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

test("a stop during a tick leaves no zombie timer, and a new task shortens the idle wait", async ($, on) => {
  let delayMs = 1_000;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
    statusDelayMs: () => delayMs,
  });
  on("tool.call", async () => {
    await clock.sleep(5_000);
    return { result: "ok" };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  // The tick is mid-flight, awaiting its status call.
  await clock.advance(350);
  const atEnd = mcpCalls.filter((c) => c.tool === "agy_status").length;
  await $.session.end({ reason: "other", sessionId: "sess-1", resume: { id: "sess-1" } });
  // Past the in-flight settle and the idle interval: no zombie poll may fire.
  await clock.advance(20_000);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBe(atEnd);

  // A new session's idle wait shortens as soon as a task starts.
  delayMs = 0;
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  const beforeTask = mcpCalls.filter((c) => c.tool === "agy_status").length;
  const inflight = toolCall($, {
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-wake",
    prompt: "wake the idle poller",
  });
  await clock.advance(500);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBeGreaterThan(beforeTask);
  await clock.advance(5_000);
  await inflight;
});

test("a session restart does not coalesce onto the previous epoch's in-flight poll", async ($, on) => {
  let dispatched = 0;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    statusDelayMs: () => {
      dispatched += 1;
      return dispatched === 1 ? 4_000 : 0;
    },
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
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(500);
  // The session restarts while the first 4s poll is still in flight.
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await clock.advance(400);
  expect(mcpCalls.filter((c) => c.tool === "agy_status").length).toBeGreaterThanOrEqual(2);
});

test("hung status and run loads expire after the ceiling, so Output recovers", async ($, on) => {
  let hang = true;
  const { clock } = stubSession(on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_B })] }),
    statusDelayMs: () => (hang ? 200_000 : 0),
    getRunDelayMs: () => (hang ? 200_000 : 0),
    getRun: (args) => ({
      text: recordText(String(args.run_id), "recovered output after ceiling"),
    }),
  });
  on("tool.call", () => ({
    result: header(`model: gemini-4-neon-high | run: ${RUN_B} | tokens: 500`, "done"),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await toolCall($, { tool: PLUGIN_DELEGATE, tool_use_id: "tu-hang", prompt: "seed run" });
  await runCommand($, "agy");
  // The status call times out at its 5s deadline.
  await clock.advance(6_000);
  const pane = await $.ui.mount(paneProps(64, 24));
  // Opening Output starts a run load that also hangs, and times out at 15s.
  await pane.press({ key: "agy-view-output" });
  await clock.advance(16_000);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("Could not load output");

  // Past the 60s ceiling the held calls stop blocking replacements.
  hang = false;
  await clock.advance(61_000);
  await pane.press({ key: "agy-view-output" });
  await clock.advance(300);
  await pane.redraw();
  expect((await texts(pane)).join("\n")).toContain("recovered output after ceiling");
  await pane.unmount();
});

test("two calls of one tool each take their own run, staggered or simultaneous", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        server: { ...snapshot().server, features: [] },
        activeRuns: [
          liveRun({ runId: RUN_A, startedAt: 10_000 }),
          liveRun({ runId: RUN_B, startedAt: 12_000 }),
        ],
      }),
  });
  on("tool.call", () => ({ result: "ok" }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const first = toolCall($, { tool: PLUGIN_DELEGATE, tool_use_id: "tu-one", prompt: "first" });
  await clock.advance(2_000);
  const second = toolCall($, { tool: PLUGIN_DELEGATE, tool_use_id: "tu-two", prompt: "second" });
  await clock.advance(500);

  const pane = await $.ui.mount(paneProps(64, 24));
  const shown = (await texts(pane)).join("\n");
  // Both calls found a run; neither is left waiting as a call with no run.
  expect(shown).toContain("running");
  expect(shown).not.toContain("starting");
  await pane.unmount();
  await Promise.all([first, second]);
});
