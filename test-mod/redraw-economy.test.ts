// Redraws come from changes, not from polls: a refresh keeps the rows it had.
import { expect, test } from "claude-code/testing";
import {
  NONCE,
  RUN_A,
  leafTexts,
  liveRun,
  paneProps,
  runCommand,
  snapshot,
  stubSession,
} from "./stub.ts";

function recordText(runId: string) {
  return [
    `[antigravity-mcp ${NONCE}] run: ${runId} | state: running | tool: delegate | lane: read | priority: normal | model: gemini-4-neon-high | cwd: /work/app | run time: 5s (queued 0s) | tokens: 2100`,
    `[antigravity-mcp ${NONCE}] route: fast-chain`,
  ].join("\n");
}

test("a Details refresh keeps the rows it showed while the new record loads", async ($, on) => {
  let updatedAt = 12_000;
  let fetches = 0;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRunDelayMs: () => (fetches === 0 ? 0 : 1_500),
    getRun: (args) => {
      fetches += 1;
      return { text: recordText(String(args.run_id)) };
    },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(80, 40));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(300);
  await pane.redraw();
  expect(await leafTexts(pane)).toContain("fast-chain");

  // The run moves on: the next poll refreshes the record, which takes 1.5 s.
  updatedAt = 30_000;
  const asked = () => mcpCalls.filter((c) => c.tool === "get_run").length;
  const before = asked();
  for (let i = 0; i < 10 && asked() === before; i += 1) await clock.advance(250);
  expect(asked()).toBeGreaterThan(before);
  expect(fetches).toBe(1); // the second record is still loading
  await pane.redraw();
  expect(await leafTexts(pane)).toContain("fast-chain");
  await clock.advance(2_000);
  await pane.unmount();
});

test("a refresh after a failed record load shows no empty RECOVERY heading", async ($, on) => {
  let updatedAt = 12_000;
  let fetches = 0;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, updatedAt })] }),
    getRunDelayMs: () => (fetches === 0 ? 0 : 1_500),
    getRun: (args) => {
      fetches += 1;
      return fetches === 1
        ? { text: "get_run failed: store unavailable", isError: true }
        : { text: recordText(String(args.run_id)) };
    },
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(80, 40));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(300);

  updatedAt = 30_000;
  const asked = () => mcpCalls.filter((c) => c.tool === "get_run").length;
  const before = asked();
  for (let i = 0; i < 10 && asked() === before; i += 1) await clock.advance(250);
  expect(fetches).toBe(1); // the retry is still loading
  await pane.redraw();
  const rows = (await pane.findAll({ type: "Text" })).map((t) => t.text);
  const heading = rows.indexOf("RECOVERY");
  if (heading >= 0) expect(rows[heading + 1]).not.toBe("RUN");
  await clock.advance(2_000);
  await pane.unmount();
});
