// Motion and the calmer Activity: the spinner and shimmer play only on running
// work, only where motion is allowed, and only while something runs.
import { expect, test, type Engine } from "claude-code/testing";
import { recentRows } from "../hooks/ui/run-detail.tsx";
import { activityLine } from "../hooks/ui/look.js";
import { SPINNER_COLOR } from "../hooks/ui/shimmer.js";
import {
  PLUGIN_DELEGATE,
  RUN_A,
  RUN_B,
  bandProps,
  liveRun,
  paneProps,
  recentRun,
  runCommand,
  snapshot,
  stubSession,
  type On,
} from "./stub.ts";

const BRAILLE = /^[⣾⣽⣻⢿⡿⣟⣯⣷] $/;

interface UiNode {
  type?: string;
  key?: string;
  props?: Record<string, unknown>;
  children?: Array<UiNode | string>;
}

type TextView = { findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>> };

async function textNodes(view: TextView) {
  // SAFETY: the kit's Text matches carry the element's props beside its text.
  return (await view.findAll({ type: "Text" })) as unknown as Array<{
    text: string;
    props?: Record<string, unknown>;
  }>;
}

async function texts(view: TextView) {
  return (await textNodes(view)).map((t) => t.text);
}

/** Counts `ui.render` invalidations: the only thing the animation timer does. */
function countInvalidations(on: On) {
  const box = { count: 0 };
  on("ui.invalidate", (_$, e, next) => {
    if (e.event === "ui.render") box.count += 1;
    return next(e);
  });
  return box;
}

async function openMonitor($: Engine, on: On, opts: Parameters<typeof stubSession>[1] = {}) {
  const stub = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work/pos-rail" });
  await runCommand($, "agy");
  await stub.clock.advance(400);
  return stub;
}

const TITLE = "L1 · Verification evidence";

test("a running selected run spins and shimmers its title", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: TITLE }),
          liveRun({ runId: RUN_B, title: "L2 · Other lane", startedAt: 9_000 }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-run-${RUN_A}` });
  await clock.advance(50);
  await pane.redraw();

  const first = await textNodes(pane);
  // The spinner is its own node, in the spinner color.
  const spinner = first.find((t) => BRAILLE.test(t.text) && t.props?.color === SPINNER_COLOR);
  expect(spinner).toBeDefined();
  // The title still reads as one line of text, spinner first.
  expect(first.some((t) => /^[⣾⣽⣻⢿⡿⣟⣯⣷] L1 · Verification evidence$/.test(t.text))).toBe(true);

  // Across a sweep, the wave paints more than one color run on the title.
  let most = 0;
  for (let i = 0; i < 40 && most < 2; i += 1) {
    await clock.advance(100);
    await pane.redraw();
    const colors = new Set(
      (await textNodes(pane))
        .filter((t) => TITLE.includes(t.text.trim()) && t.text.trim().length > 0)
        .map((t) => t.props?.color)
        .filter((c): c is string => typeof c === "string" && c.startsWith("#")),
    );
    most = Math.max(most, colors.size);
  }
  expect(most).toBeGreaterThan(1);

  // The other running row shows the braille frame in its gutter; the selected row keeps its marker.
  const other = (await pane.find({ key: `agy-run-${RUN_B}` })) as unknown as UiNode | undefined;
  const gutter = other?.children?.[0] as UiNode | undefined;
  expect(String(gutter?.children?.[0] ?? "")).toMatch(BRAILLE);
  const mine = (await pane.find({ key: `agy-run-${RUN_A}` })) as unknown as UiNode | undefined;
  const marker = mine?.children?.[0] as UiNode | undefined;
  expect(marker?.children?.[0]).toBe("▌ ");
  // Selection is the marker and weight only: none of our nodes paint a block.
  for (const child of mine?.children ?? []) {
    if (typeof child === "string") continue;
    expect(child.props?.inverse).toBeUndefined();
    expect(child.props?.backgroundColor).toBeUndefined();
  }
  await pane.unmount();
});

test(
  "motion off keeps the title plain and the running row on a static dot",
  { options: { motion: false } },
  async ($, on) => {
    const invalidations = countInvalidations(on);
    const { clock } = await openMonitor($, on, {
      status: () =>
        snapshot({
          activeRuns: [
            liveRun({ runId: RUN_A, title: TITLE }),
            liveRun({ runId: RUN_B, title: "L2 · Other lane", startedAt: 9_000 }),
          ],
        }),
    });
    const pane = await $.ui.mount(paneProps(64, 24));
    await pane.press({ key: `agy-run-${RUN_A}` });
    await clock.advance(50);
    await pane.redraw();
    const shown = await texts(pane);
    expect(shown).toContain(TITLE);
    expect(shown.some((t) => BRAILLE.test(t))).toBe(false);
    const other = (await pane.find({ key: `agy-run-${RUN_B}` })) as unknown as UiNode | undefined;
    const gutter = other?.children?.[0] as UiNode | undefined;
    expect(gutter?.children?.[0]).toBe("● ");

    invalidations.count = 0;
    await clock.advance(500);
    expect(invalidations.count).toBe(0);
    await pane.unmount();
  },
);

test("the pane asks for frames only while the selected run is running", async ($, on) => {
  const invalidations = countInvalidations(on);
  let active = [liveRun({ runId: RUN_A, title: TITLE })];
  const recent = [recentRun({ runId: RUN_B, title: "L2 · Finished lane" })];
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: active, recentRuns: recent }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: `agy-run-${RUN_A}` });
  await clock.advance(50);
  await pane.redraw();
  invalidations.count = 0;
  await clock.advance(500);
  expect(invalidations.count).toBeGreaterThan(0);

  // A finished run selected: nothing moves and no timer runs.
  await pane.press({ key: "agy-filter-completed" });
  await clock.advance(50);
  await pane.press({ key: `agy-run-${RUN_B}` });
  await clock.advance(200);
  await pane.redraw();
  invalidations.count = 0;
  await clock.advance(500);
  expect(invalidations.count).toBe(0);
  expect((await texts(pane)).some((t) => BRAILLE.test(t))).toBe(false);

  // Nothing running at all: still no timer.
  active = [];
  await clock.advance(3_000);
  await pane.redraw();
  invalidations.count = 0;
  await clock.advance(500);
  expect(invalidations.count).toBe(0);
  await pane.unmount();
});

test("a screen reader gets the plain title and no animation timer", async ($, on) => {
  const invalidations = countInvalidations(on);
  const { clock } = await openMonitor($, on, {
    screenReader: true,
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A, title: TITLE })] }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.redraw();
  const shown = await texts(pane);
  expect(shown).toContain(TITLE);
  expect(shown.some((t) => BRAILLE.test(t))).toBe(false);
  invalidations.count = 0;
  await clock.advance(500);
  expect(invalidations.count).toBe(0);
  await pane.unmount();
});

test("RECENT folds textless steps into one row and keeps text events apart", () => {
  const rows = recentRows([
    { at: 1_000, step: 7, stepType: "tool", text: "reading parser.ts" },
    { at: 2_000, step: 8, stepType: "tool", text: "" },
    { at: 3_000, step: 11, stepType: "tool", text: "" },
    { at: 4_000, step: 13, stepType: "tool", text: "" },
    { at: 5_000, step: 14, stepType: "model", text: "writing the report" },
  ]);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatch(/^\d\d:\d\d:\d\d {2}step 14 · model {2}writing the report$/);
  expect(rows[1]).toMatch(/^\d\d:\d\d:\d\d {2}steps 8, 11, 13 · tool$/);
  expect(rows[2]).toMatch(/^\d\d:\d\d:\d\d {2}step 7 · tool {2}reading parser\.ts$/);
  // The folded row carries the newest time of its group.
  expect(rows[1]?.slice(0, 8)).toBe(
    recentRows([{ at: 4_000, step: 1, stepType: "", text: "" }])[0]?.slice(0, 8),
  );
  // Mixed step types are not named once for the group.
  expect(
    recentRows([
      { at: 1_000, step: 2, stepType: "tool", text: "" },
      { at: 2_000, step: 3, stepType: "model", text: "" },
    ])[0],
  ).toMatch(/^\d\d:\d\d:\d\d {2}steps 2, 3$/);
});

test("Activity shows the folded row, and search matches its words", async ($, on) => {
  let step = 8;
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({
            runId: RUN_A,
            title: TITLE,
            preview: "",
            stepIndex: step,
            stepType: "tool",
            updatedAt: 10_000 + step * 100,
          }),
        ],
      }),
  });
  step = 11;
  await clock.advance(2_500);
  step = 13;
  await clock.advance(2_500);
  // A narrow pane shows the sole run on screen, so search filters its Activity.
  const pane = await $.ui.mount(paneProps(36, 24));
  await pane.redraw();
  const shown = (await texts(pane)).join("\n");
  expect(shown).toContain("Step 13 · tool");
  expect(shown).toMatch(/\d\d:\d\d:\d\d {2}steps 8, 11, 13 · tool/);
  expect(shown).not.toContain("no text reported");
  expect(shown).not.toContain("details unavailable");

  await pane.press({ key: "agy-search" });
  await clock.advance(50);
  await pane.input({ key: "agy-search-input", text: "steps 8", kind: "change" });
  await clock.advance(50);
  await pane.redraw();
  const found = (await texts(pane)).join("\n");
  expect(found).toMatch(/1 of 2 activity row\(s\) match/);
  expect(found).toMatch(/steps 8, 11, 13 · tool/);
  await pane.unmount();
});

test("activityLine names a bare step and a run that has not started a step", () => {
  expect(activityLine({ preview: "", stepIndex: 13, stepType: "tool" }).text).toBe(
    "Step 13 · tool",
  );
  expect(activityLine({ preview: "", stepIndex: 13 }).text).toBe("Step 13");
  expect(activityLine({ preview: "", stepIndex: 0 }).text).toBe("Waiting for the first step");
  expect(activityLine({ preview: "inspecting parser.ts", stepIndex: 3 })).toEqual({
    text: "inspecting parser.ts",
    grounded: true,
  });
});

test("a narrow header drops the project name before any word is cut", async ($, on) => {
  await openMonitor($, on, { status: () => snapshot({ activeRuns: [] }) });
  const wide = await $.ui.mount(paneProps(64, 24));
  expect((await texts(wide)).some((t) => t.includes("AGY · pos-rail"))).toBe(true);
  await wide.unmount();

  const narrow = await $.ui.mount(paneProps(30, 20));
  const shown = await texts(narrow);
  expect(shown.join("\n")).not.toContain("pos-rail");
  expect(shown.join("")).toContain("AGY · ● connected");
  const header = shown.filter(
    (t) => t.startsWith("AGY") || t.includes("connected") || t.includes("ago"),
  );
  expect(header.some((t) => t.includes("...") || t.includes("…"))).toBe(false);
  await narrow.unmount();
});

async function bandWithActiveRun($: Engine, on: On, screenReader: boolean) {
  const invalidations = countInvalidations(on);
  const { clock } = stubSession(on, {
    screenReader,
    status: () => snapshot({ activeRuns: [liveRun()] }),
  });
  on("tool.call", () => ({ result: "ok" }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({ tool: PLUGIN_DELEGATE, tool_use_id: "tu-band", prompt: "x" });
  await clock.advance(500);
  const band = await $.ui.mount({ ...bandProps(), surface: "terminal" });
  const line = (await texts(band)).join("");
  invalidations.count = 0;
  await clock.advance(300);
  const frames = invalidations.count;
  await band.unmount();
  return { line, frames };
}

test("the band leads with a spinner while a run is active", async ($, on) => {
  const { line, frames } = await bandWithActiveRun($, on, false);
  expect(line).toMatch(/^[⣾⣽⣻⢿⡿⣟⣯⣷] AGY · 1 active/);
  expect(frames).toBeGreaterThan(0);
});

test("the band stays still for a screen reader", async ($, on) => {
  const { line, frames } = await bandWithActiveRun($, on, true);
  expect(line).toMatch(/^AGY · 1 active/);
  expect(frames).toBe(0);
});
