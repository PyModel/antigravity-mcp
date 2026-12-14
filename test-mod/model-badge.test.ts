// The monitor says which model and effort each run uses: list, header, band.
import { expect, test } from "claude-code/testing";
import type { Engine, On } from "claude-code/testing";
import {
  PLUGIN_DELEGATE,
  RUN_A,
  header,
  bandProps,
  leafTexts,
  liveRun,
  paneProps,
  runCommand,
  snapshot,
  stubSession,
} from "./stub.ts";

async function openMonitor($: Engine, on: On, opts: Parameters<typeof stubSession>[1] = {}) {
  const stub = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await stub.clock.advance(400);
  return stub;
}

const fanoutRun = () =>
  liveRun({
    runId: RUN_A,
    tool: "delegate_many",
    model: undefined,
    title: "Issue 148 · investigate",
    fanout: {
      total: 3,
      completed: 0,
      legs: [1, 2, 3].map((i) => ({
        label: `task ${i}`,
        state: "running",
        model: "gemini-4-neon-xhigh",
      })),
    },
  });

test("a wide list shows the model column; a narrow one gives the name the room", async ($, on) => {
  await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ model: "gemini-4-neon-xhigh" })] }),
  });
  const wide = await $.ui.mount(paneProps(72, 24));
  expect(await leafTexts(wide)).toContain("Neon XHigh");
  await wide.unmount();

  const narrow = await $.ui.mount(paneProps(40, 24));
  const row = await narrow.find({ key: `agy-run-${RUN_A}` });
  expect(row).toBeDefined();
  const rowText = (await leafTexts(narrow)).split("running")[0] ?? "";
  expect(rowText).not.toContain("Neon XHigh ");
  await narrow.unmount();
});

test("a fan-out names its legs' shared model in the list and the header", async ($, on) => {
  await openMonitor($, on, { status: () => snapshot({ activeRuns: [fanoutRun()] }) });
  const pane = await $.ui.mount(paneProps(90, 24));
  const text = await leafTexts(pane);
  expect(text).toContain("3× Neon XHigh");
  await pane.unmount();
});

test("the band names the model of a single active run when it has room", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ model: "gemini-4-neon-xhigh" })] }),
  });
  on("tool.call", () => ({
    result: header(`run: ${RUN_A} | state: running | tool: delegate | cwd: /work`),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-b", prompt: "x", background: true });
  await clock.advance(1_000);
  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  expect(await leafTexts(band)).toMatch(/1 active · Neon XHigh/);
  await band.unmount();
});
