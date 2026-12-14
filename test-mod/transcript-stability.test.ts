// Transcript rows must not drive repaints: no animation, one line, and a
// scrolled-away dispatched row that changes only when its run changes state.
import { expect, test } from "claude-code/testing";
import {
  PLUGIN_DELEGATE,
  RUN_A,
  header,
  leafTexts,
  liveRun,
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

type View = {
  findAll: (q: {
    type: "Text";
  }) => Promise<Array<{ text: string; props?: Record<string, unknown> }>>;
};

const joinedTexts = leafTexts;

test("a running call's row with the pane closed asks for no animation frames", async ($, on) => {
  let invalidations = 0;
  on("ui.invalidate", (_$, e, next) => {
    if (e.event === "ui.render") invalidations += 1;
    return next(e);
  });
  let sleepFn: ((ms: number) => Promise<void>) | null = null;
  on("tool.call", async () => {
    if (sleepFn) await sleepFn(5_000);
    return { result: "ok" };
  });
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ startedAt: 10_100 })] }),
  });
  sleepFn = (ms) => clock.sleep(ms);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const call = $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-run", prompt: "audit" });
  await clock.advance(1_000);

  invalidations = 0;
  const row = await $.ui.mount(toolUse("tu-run", { isRunning: true }));
  await clock.advance(1_000);
  expect(invalidations).toBe(0);
  expect(await joinedTexts(row)).toMatch(/^agy \| running \| step 3/);
  await row.unmount();

  await clock.advance(5_000);
  await call;
});

test("a dispatched row stays identical while its run only makes progress", async ($, on) => {
  let step = 3;
  let tokens = 1800;
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ stepIndex: step, tokens })] }),
  });
  on("tool.call", () => ({
    result: header(`run: ${RUN_A} | state: running | tool: delegate | cwd: /work`),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-bg", prompt: "x", background: true });
  await clock.advance(1_000);

  const first = await $.ui.mount(toolUse("tu-bg"));
  const before = await joinedTexts(first);
  await first.unmount();

  step = 40;
  tokens = 90_000;
  await clock.advance(65_000);
  const later = await $.ui.mount(toolUse("tu-bg"));
  expect(await joinedTexts(later)).toBe(before);
  await later.unmount();
});

test("a footer is one truncating line, so a long telemetry line cannot change the row height", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun({ stepType: "x".repeat(400) })] }),
  });
  on("tool.call", () => ({
    result: header(`run: ${RUN_A} | state: running | tool: delegate | cwd: /work`),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-long",
    prompt: "x",
    background: true,
  });
  await clock.advance(1_000);

  const row = await $.ui.mount(toolUse("tu-long", { isRunning: true }));
  const texts = await (row as unknown as View).findAll({ type: "Text" });
  const outer = texts.find((t) => t.props?.wrap === "truncate-end");
  expect(outer).toBeDefined();
  await row.unmount();
});
