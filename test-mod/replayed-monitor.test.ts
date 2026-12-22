// Monitor defects that were fixed once and could return without a red test.
import { expect, test } from "claude-code/testing";
import { clearStopPause, pauseForStop } from "../hooks/poller.js";
import { register } from "../hooks/register.js";
import { writePaneOpen } from "../hooks/state.js";
import { RUN_A, RUN_B, liveRun, paneProps, runCommand, snapshot, stubSession } from "./stub.ts";

test("every view keeps the selected run, Files included", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({
        activeRuns: [
          liveRun({ runId: RUN_A, title: "First" }),
          liveRun({ runId: RUN_B, title: "Target" }),
        ],
      }),
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  const pane = await $.ui.mount(paneProps(32, 16));
  for (const view of ["activity", "output", "files"]) {
    await pane.press({ key: "agy-run-" + RUN_B });
    await pane.press({ key: "agy-view-" + view });
    await clock.advance(150);
    await pane.redraw();
    const shown = (await pane.findAll({ type: "Text" })).map((t) => t.text).join("|");
    expect(view + ": " + shown).toContain("Target");
    expect(view + ": " + shown).not.toContain("First");
    await pane.press({ key: "agy-back" });
    await clock.advance(50);
    await pane.redraw();
  }
  await pane.unmount();
});

test("Stop during an in-flight status poll does not freeze the reopened monitor", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [], recentRuns: [] }),
    statusDelayMs: () => 1000,
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(400);
  await $.session.stop({ source: "user", isTurnRunning: true });
  await runCommand($, "agy");
  await clock.advance(2_000);
  const count = () => mcpCalls.filter((c) => c.tool === "agy_status").length;
  const afterReopen = count();
  await clock.advance(31_000);
  expect(count()).toBeGreaterThanOrEqual(afterReopen + 2);
});

test("a stop that lands while /rewind reads the pane state keeps polling stopped", async () => {
  type Hook = (api: unknown, ev: unknown, next: (ev: unknown) => Promise<unknown>) => unknown;
  let loadHook: Hook | null = null;
  const collect = (event: string, second: unknown, third?: unknown) => {
    if (event === "session.load")
      loadHook = (typeof second === "function" ? second : third) as Hook;
    return { catch: () => {} };
  };
  register(collect as never);
  const atoms = new Map<string, unknown>();
  const scheduled: number[] = [];
  let armed = false;
  const api = {
    state: {
      get: async (q: { plugin: string; key: string }) => {
        const k = q.plugin + ":" + q.key;
        if (armed && q.key === "paneOpen") pauseForStop(api as never);
        return atoms.has(k)
          ? { value: atoms.get(k), isSet: true, version: 1 }
          : { value: undefined, isSet: false, version: 0 };
      },
      set: async (q: Record<string, unknown>, ...rest: unknown[]) => {
        const v = "value" in q ? q.value : "next" in q ? q.next : "data" in q ? q.data : rest[0];
        atoms.set(String(q.plugin) + ":" + String(q.key), v);
        return { isSet: true, version: 2 };
      },
    },
    store: { get: async () => undefined, set: async () => undefined },
    clock: {
      now: async () => 0,
      after: (ms: number) => {
        scheduled.push(ms);
        return { cancel: () => {} };
      },
    },
  };
  clearStopPause();
  await writePaneOpen(api as never, true);
  armed = true;
  await loadHook!(api, { id: "sess-2" }, async () => ({ id: "sess-2" }));
  expect(scheduled).toHaveLength(0);
  clearStopPause();
});

test("no Spinner hook is registered while its badge is off", () => {
  const hooks: string[] = [];
  const collect = (event: string, second: unknown) => {
    if (typeof second === "object") hooks.push(event + ":" + JSON.stringify(second));
    return { catch: () => {} };
  };
  register(collect as never);
  expect(hooks.filter((h) => h.includes("Spinner"))).toEqual([]);
});

test("status polling restarts after a hung agy_status call passes the 60s ceiling", async ($, on) => {
  let hang = false;
  const { clock, mcpCalls } = stubSession(on, {
    status: () => snapshot({ activeRuns: [liveRun()] }),
    statusDelayMs: () => (hang ? 10_000_000 : 0),
  });
  const polls = () => mcpCalls.filter((c) => c.tool === "agy_status").length;
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await runCommand($, "agy");
  await clock.advance(1_000);
  hang = true;
  const before = polls();
  await clock.advance(30_000);
  const hung = polls();
  expect(hung).toBeGreaterThan(before);
  hang = false;
  // One call never settles. Past the ceiling a new poll must still go out.
  await clock.advance(120_000);
  expect(polls()).toBeGreaterThan(hung);
});
