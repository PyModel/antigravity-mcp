// The stored task selection holds on every monitor tab, Models included.
import { expect, test } from "claude-code/testing";
import { RUN_A, RUN_B, liveRun, paneProps, recentRun, snapshot, stubSession } from "./stub.ts";

test("Inspect on the Models tab acts on the selected run, not the default one", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()], recentRuns: [recentRun()] }),
    getRun: (args) => ({
      text: `[antigravity-mcp aabbccddeeff] run: ${String(args.run_id)} | state: completed | tool: delegate | lane: write | priority: normal | cwd: /work | run time: 5s (queued 0s)`,
    }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.command.run({ command: "agy", args: "" });
  await clock.advance(400);

  const pane = await $.ui.mount(paneProps(64, 24));
  // The active run is the default selection; pick the finished one instead.
  await pane.press({ key: `agy-task-${RUN_B}` });
  await pane.press({ key: "agy-tab-models" });
  await clock.advance(100);
  await pane.redraw();

  mcpCalls.length = 0;
  await pane.press({ key: "agy-inspect" });
  await clock.advance(100);
  const inspected = mcpCalls.filter((c) => c.tool === "get_run").map((c) => c.args?.run_id);
  expect(inspected).toEqual([RUN_B]);
  expect(inspected).not.toContain(RUN_A);
  await pane.unmount();
});
