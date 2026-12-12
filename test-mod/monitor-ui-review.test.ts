import { expect, test, type Engine } from "claude-code/testing";
import { displayWidth } from "../hooks/parser.js";
import { matchExcerpt } from "../hooks/ui/ui.ts";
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
  type StubOpts,
} from "./stub.ts";

async function open($: Engine, on: On, opts: StubOpts) {
  const { clock } = stubSession(on, opts);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  return clock;
}

async function visible(view: {
  findAll: (q: { type: "Text" }) => Promise<Array<{ text: string }>>;
}) {
  return (await view.findAll({ type: "Text" })).map((row) => row.text).join("|");
}

function pair() {
  return snapshot({
    activeRuns: [
      liveRun({ runId: RUN_A, title: "First" }),
      liveRun({ runId: RUN_B, title: "Target" }),
    ],
  });
}

test("a resized run search keeps matching rows despite a failed Output load", async ($, on) => {
  const clock = await open($, on, {
    status: pair,
    getRun: () => ({ isError: true, text: "broken link" }),
  });
  const narrow = await $.ui.mount(paneProps(32, 12));
  await narrow.press({ key: "agy-run-" + RUN_A });
  await narrow.press({ key: "agy-view-output" });
  await clock.advance(150);
  await narrow.redraw();
  expect(await visible(narrow)).toContain("Could not load output");
  await narrow.press({ key: "agy-back" });
  await narrow.press({ key: "agy-search" });
  await clock.advance(100);
  await narrow.unmount();

  const wide = await $.ui.mount(paneProps(42, 14));
  expect(await wide.find({ key: "agy-run-" + RUN_A })).toBeDefined();
  expect(await wide.find({ key: "agy-run-" + RUN_B })).toBeDefined();
  await wide.input({ key: "agy-search-input", kind: "change", text: "Target" });
  await clock.advance(100);
  await wide.redraw();
  expect(await wide.find({ key: "agy-run-" + RUN_B })).toBeDefined();
  expect(await wide.find({ key: "agy-run-" + RUN_A })).toBeUndefined();
  await wide.unmount();
});

test("a folded search offset maps to the original graphemes after case expansion", () => {
  expect(matchExcerpt("İ".repeat(20) + "NEEDLE", "needle", 16)).toBe("…NEEDLE");
  expect(matchExcerpt("🙂".repeat(20) + "İSTANBUL", "i\u0307stanbul", 16)).toBe("…İSTANBUL");
});

test("an exact-fit search match comes before optional clipping markers and context", () => {
  const phrase = "ABCDEFGHIJKLMNO";
  expect(matchExcerpt("x".repeat(20) + phrase + " tail", phrase.toLowerCase(), 16)).toBe(
    "…" + phrase,
  );
  expect(matchExcerpt(phrase + " tail", phrase, 15)).toBe(phrase);
  expect(matchExcerpt("prefix" + phrase, phrase, 15)).toBe(phrase);
  const wide = matchExcerpt("prefix".repeat(3) + "重い🙂 tail", "重い🙂", 7);
  expect(wide).toBe("…重い🙂");
  expect(displayWidth(wide)).toBe(7);
});

test("a queued routing candidate is only a planned model", async ($, on) => {
  const clock = await open($, on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({
            state: "queued",
            model: "planned-a",
            tokens: 0,
            stepIndex: 0,
            preview: "",
            stepType: "",
          }),
        ],
      }),
    getRun: () => ({ text: header(`run: ${RUN_A} | state: queued | model: planned-a`) }),
  });
  const pane = await $.ui.mount(paneProps(80, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(150);
  await pane.redraw();
  const shown = await visible(pane);
  expect(shown).toContain("Planned model: planned-a");
  expect(shown).not.toContain("Actual model: planned-a");
  await pane.unmount();
});

test("a completed fallback takes precedence over an older planned route", async ($, on) => {
  const clock = await open($, on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_A, model: "fallback-b" })] }),
    getRun: () => ({ text: header(`run: ${RUN_A} | state: queued | model: planned-a`) }),
  });
  const pane = await $.ui.mount(paneProps(80, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(150);
  await pane.redraw();
  const shown = await visible(pane);
  expect(shown).toContain("Actual model: fallback-b");
  expect(shown).not.toContain("Actual model: planned-a");
  await pane.unmount();
});

test("a literal marker in a short prompt is not a capture notice", async ($, on) => {
  on("tool.call", () => ({ result: header(`run: ${RUN_A} | state: running`, "dispatched") }));
  const clock = await open($, on, { status: () => snapshot({ activeRuns: [liveRun()] }) });
  await toolCall($, {
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-marker",
    prompt: "Explain [prompt cut markers]",
  });
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(80, 24));
  await pane.press({ key: "agy-view-details" });
  await clock.advance(150);
  await pane.redraw();
  const shown = await visible(pane);
  expect(shown).toContain("Explain [prompt cut markers]");
  expect(shown).not.toContain("The prompt was cut");
  await pane.unmount();
});

test("paused Output keeps both Resume and the load error at 16 by 6", async ($, on) => {
  let failed = false;
  const clock = await open($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun({ updatedAt: failed ? 20000 : 12000 }), liveRun({ runId: RUN_B })],
      }),
    getRun: () =>
      failed
        ? { isError: true, text: "broken link" }
        : { text: header(`run: ${RUN_A} | state: running`, "old text") },
  });
  const pane = await $.ui.mount(paneProps(32, 12));
  await pane.press({ key: "agy-run-" + RUN_A });
  await pane.press({ key: "agy-view-output" });
  await clock.advance(200);
  await pane.press({ key: "agy-follow" });
  failed = true;
  await clock.advance(3000);
  await pane.unmount();
  const tiny = await $.ui.mount(paneProps(16, 6, "dock", "desktop"));
  const shown = await visible(tiny);
  expect(shown).toContain("Resume");
  expect(shown).toMatch(/Could not load|Load error/);
  expect(shown).not.toContain("old text");
  await tiny.unmount();
});

test("an ended partial answer stays visibly partial in a two-row Output reader", async ($, on) => {
  const clock = await open($, on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_A })] }),
    getRun: () => ({
      text: header(`run: ${RUN_A} | state: completed`, "a fragment").replace(
        "agy output begins",
        "agy partial output begins",
      ),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(150);
  await pane.unmount();
  const tiny = await $.ui.mount(paneProps(16, 6, "dock", "desktop"));
  const shown = await visible(tiny);
  expect(shown).toContain("Partial");
  expect(shown).not.toContain("Final");
  expect(shown).toContain("a fragment");
  await tiny.unmount();
});

test("the server cut notice is displayed with its output", async ($, on) => {
  const clock = await open($, on, {
    status: () => snapshot({ recentRuns: [recentRun({ runId: RUN_A })] }),
    getRun: () => ({
      text: header(`run: ${RUN_A} | state: completed | truncated from 8500 chars`, "end of answer"),
    }),
  });
  const pane = await $.ui.mount(paneProps(80, 24));
  await pane.press({ key: "agy-view-output" });
  await clock.advance(150);
  await pane.redraw();
  const shown = await visible(pane);
  expect(shown).toContain("Server returned part of 8500 characters.");
  expect(shown).toContain("end of answer");
  await pane.unmount();
});

for (const count of [2, 3]) {
  test(`compact Files keeps the scope warning and access to all ${count} files`, async ($, on) => {
    const files = [
      `run: ${RUN_A} | state: running`,
      "WRITE SCOPE VIOLATION - 1 file(s) changed outside the allowed write scope: a.ts",
      `changed files (${count}):`,
      "  M a.ts (sha256:aaaa -> bbbb)",
      "  A b.ts (sha256:cccc)",
      ...(count === 3 ? ["  A c.ts (sha256:dddd)"] : []),
    ];
    const clock = await open($, on, {
      status: pair,
      getRun: () => ({ text: files.map((s) => `[antigravity-mcp ${NONCE}] ${s}`).join("\n") }),
    });
    const pane = await $.ui.mount(paneProps(32, 12));
    await pane.press({ key: "agy-run-" + RUN_A });
    await pane.press({ key: "agy-view-files" });
    await clock.advance(150);
    await pane.redraw();
    expect(await visible(pane)).toContain("WRITE SCOPE VIOLATION");
    await pane.unmount();
    const tiny = await $.ui.mount(paneProps(16, 6, "dock", "desktop"));
    expect(await visible(tiny)).toContain("SCOPE");
    expect(await tiny.find({ key: "agy-file-0" })).toBeDefined();
    if (count === 2) expect(await tiny.find({ key: "agy-file-1" })).toBeDefined();
    else
      for (let index = 1; index < count; index++) {
        await tiny.press({ key: "agy-files-next" });
        await clock.advance(100);
        await tiny.redraw();
        expect(await visible(tiny)).toContain("SCOPE");
        expect(await tiny.find({ key: "agy-file-" + index })).toBeDefined();
        expect(await tiny.find({ key: "agy-files-prev" })).toBeDefined();
      }
    expect(await tiny.find({ key: "agy-view-more" })).toBeDefined();
    await tiny.unmount();
  });
}

test("a fan-out row reads failed even when progress competes for space", async ($, on) => {
  const clock = await open($, on, {
    status: () =>
      snapshot({
        activeRuns: [liveRun()],
        recentRuns: [
          recentRun({
            runId: RUN_B,
            tool: "delegate_many",
            title: "Fan out",
            status: "error",
            error: "quota",
            fanout: { answered: 0, total: 3 },
          }),
        ],
      }),
  });
  const pane = await $.ui.mount(paneProps(24, 12));
  await pane.press({ key: "agy-filter-attention" });
  await clock.advance(100);
  await pane.redraw();
  expect(await visible(pane)).toContain("failed");
  await pane.unmount();
  const wide = await $.ui.mount(paneProps(80, 24));
  expect(await visible(wide)).toContain("failed · 0/3 answered");
  await wide.unmount();
});
