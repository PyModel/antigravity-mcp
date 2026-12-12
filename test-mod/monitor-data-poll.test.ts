import { expect, test, type Engine } from "claude-code/testing";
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
  type On,
} from "./stub.ts";
import type { EngineInterface } from "claude-code";
import { requestStopRun } from "../hooks/backend.ts";
import {
  fetchRunDetail,
  fetchStatusSnapshot,
  resolvedRunId,
  nextPollAt,
  startPoller,
  stopPoller,
  bumpEpoch,
} from "../hooks/poller.js";
import {
  readCompletedCalls,
  readConnection,
  writePaneOpen,
  stampUnknownCalls,
  readFreshness,
  readRunDetail,
  readSnapshot,
  recordCallFinish,
  patchFreshness,
} from "../hooks/state.js";
import {
  writeOutputReading,
  writeSelectedTask,
  writeView,
  writeStopRequest,
  readStopRequest,
} from "../hooks/view-state.ts";

function mockHost(
  clock: ReturnType<typeof stubSession>["clock"],
  reply: (tool: string, args: Record<string, unknown>) => string,
  onRead?: (key: unknown) => Promise<void>,
) {
  const values = new Map();
  const host = {
    state: {
      get: async (key: unknown) => {
        const read = values.get(JSON.stringify(key)) ?? { value: undefined, version: 0 };
        await onRead?.(key);
        return read;
      },
      set: async (key: unknown, value: unknown, opts?: { ifVersion?: number }) => {
        const id = JSON.stringify(key);
        const version = values.get(id)?.version ?? 0;
        if (opts?.ifVersion !== undefined && opts.ifVersion !== version)
          return { isSet: false, version };
        values.set(id, { value, version: version + 1 });
        return { isSet: true, version: version + 1 };
      },
    },
    clock: {
      now: async () => 10000,
      after: (ms: number, callback: () => void) => {
        let cancelled = false;
        void clock.sleep(ms).then(() => {
          if (!cancelled) callback();
        });
        return {
          cancel: () => {
            cancelled = true;
          },
        };
      },
    },
    mcp: {
      connect: async () => ({ isConnected: true, server: "antigravity" }),
      call: async (_: string, tool: string, args: Record<string, unknown>) => ({
        content: [{ type: "text", text: reply(tool, args) }],
      }),
    },
  };
  return host as unknown as EngineInterface;
}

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
test("refusal as sent by server", async ($, on) => {
  const { clock } = await openMonitor($, on, {
    status: () => snapshot({ activeRuns: [liveRun({ runId: RUN_A })] }),
    cancelRun: () => ({
      text:
        "[antigravity-mcp " +
        NONCE +
        "] cancel_run\nnot cancelled: " +
        RUN_A +
        " is running in another bridge process (pid 42); cancel it from the session that started it",
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-stop" });
  await pane.press({ key: "agy-stop-confirm" });
  await clock.advance(100);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  await pane.unmount();
  expect(out).toContain("Stop request failed");
});
test("file tab transition", async ($, on) => {
  let done = false;
  const { clock } = await openMonitor($, on, {
    status: () =>
      snapshot({
        activeRuns: done ? [] : [liveRun({ runId: RUN_A })],
        recentRuns: done ? [recentRun({ runId: RUN_A })] : [],
      }),
    getRun: () => ({
      text: recordText(RUN_A, {
        state: done ? "completed" : "running",
        files: done ? ["M end.txt"] : [],
      }),
    }),
  });
  const pane = await $.ui.mount(paneProps(64, 24));
  await pane.press({ key: "agy-view-files" });
  await clock.advance(150);
  await pane.redraw();
  done = true;
  await clock.advance(6000);
  await pane.redraw();
  const out = (await texts(pane)).join("|");
  await pane.unmount();
  expect(out).toContain("end.txt");
});
test("serialized get_run record_text must carry a matching nonce header", async ($, on) => {
  let run = RUN_A;
  const { clock } = stubSession(on);
  const host = mockHost(clock, () =>
    JSON.stringify({
      record_text: header("run: " + run + " | state: failed") + "\n" + header("next: check quota"),
    }),
  );
  expect(await fetchRunDetail(host, RUN_A, "record")).toBe(true);
  expect(await readRunDetail(host)).toMatchObject({ runId: RUN_A, next: "check quota" });
  run = RUN_B;
  expect(await fetchRunDetail(host, RUN_A, "record")).toBe(false);
  const mismatch = mockHost(clock, () =>
    JSON.stringify({ run_id: RUN_B, record_text: recordText(RUN_A) }),
  );
  expect(await fetchRunDetail(mismatch, RUN_A, "record")).toBe(false);
});
test("stop accepts only a matching acknowledgement", async ($, on) => {
  let status = "not_found";
  let run_id = RUN_A;
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => JSON.stringify({ outcomes: [{ run_id, status }] }));
  for (status of ["not_found", "other_process", "already_finished", "unconfirmed", "unknown"]) {
    expect((await requestStopRun(host, RUN_A)).ok).toBe(false);
  }
  status = "pending";
  expect((await requestStopRun(host, RUN_A)).ok).toBe(true);
  run_id = RUN_B;
  expect((await requestStopRun(host, RUN_A)).ok).toBe(false);
});
test("a late control reply cannot resume a user-paused poller", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on);
  on("tool.call", async () => {
    await clock.sleep(500);
    return { result: "ok" };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const p = $.tool.call({
    tool: "mcp__plugin_antigravity-mcp_antigravity__steer_run",
    tool_use_id: "tu-delay",
    run_id: RUN_A,
    message: "stop",
  });
  await clock.advance(100);
  await $.session.stop({ source: "user", isTurnRunning: true });
  await clock.advance(1000);
  await p;
  expect(mcpCalls).toHaveLength(0);
});
test("the poller uses the same observation time as the pane for an evicted dispatch", async (_$, on) => {
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  await recordCallFinish(host, "a", {
    tool: "delegate",
    toolUseId: "a",
    runId: RUN_A,
    outcome: "dispatched",
    runState: "running",
    finishedAt: 1500,
  });
  await patchFreshness(host, { observedAt: 9000 });
  expect(await resolvedRunId(host, snapshot({ recentRuns: [recentRun()] }))).toBe(RUN_B);
});
test("a late full refresh cannot hide a newer failed live refresh", async (_$, on) => {
  let broken = false;
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  host.mcp.call = async (_server, _tool, args) => {
    if (args?.detail === "full") await clock.sleep(500);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            args?.detail === "live" && broken
              ? { schemaVersion: 999 }
              : snapshot({ activeRuns: args?.detail === "full" ? [liveRun()] : [] }),
          ),
        },
      ],
      isError: false,
    };
  };
  await fetchStatusSnapshot(host);
  const old = fetchStatusSnapshot(host, { detail: "full" });
  await clock.advance(50);
  broken = true;
  await fetchStatusSnapshot(host);
  const failed = await readFreshness(host);
  expect(failed.status).toBe("error");
  await clock.advance(600);
  await old;
  expect(await readFreshness(host)).toEqual(failed);
  expect((await readSnapshot(host)).activeRuns).toEqual([]);
});
test("a hung connect shares a deadline and cannot dispatch a late stop", async (_$, on) => {
  const { clock } = stubSession(on);
  let calls = 0;
  let connects = 0;
  const host = mockHost(clock, () => {
    calls++;
    return "cancel requested";
  });
  host.mcp.connect = async () => {
    connects++;
    await clock.sleep(30000);
    return { isConnected: true, server: "antigravity" };
  };
  const p = requestStopRun(host, RUN_A);
  const status = fetchStatusSnapshot(host);
  await clock.advance(16000);
  await clock.advance(15000);
  await status;
  expect(await p).toMatchObject({ ok: false });
  expect(connects).toBe(1);
  expect(calls).toBe(0);
});
test("an overlapping call finish survives a poll stamping a vanished run", async (_$, on) => {
  const { clock } = stubSession(on);
  let racing = false;
  const host = mockHost(
    clock,
    () => "",
    async () => {
      if (!racing) return;
      racing = false;
      await recordCallFinish(host, "new", {
        toolUseId: "new",
        tool: "delegate",
        runId: RUN_B,
        outcome: "answered",
        finishedAt: 11000,
      });
    },
  );
  await recordCallFinish(host, "old", {
    toolUseId: "old",
    tool: "delegate",
    runId: RUN_A,
    outcome: "dispatched",
    finishedAt: 5000,
  });
  racing = true;
  await stampUnknownCalls(host, snapshot(), 10000);
  const completed = await readCompletedCalls(host);
  expect(completed.new.runId).toBe(RUN_B);
  expect(completed.old.unknownAt).toBe(10000);
});

test("a failed startup backs off from 2 to 4 seconds with a visible retry time", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  let attempts = 0;
  host.mcp.connect = async () => {
    attempts++;
    return { isConnected: false, reason: "failed", message: "RUNTIME_UNAVAILABLE" };
  };
  await writePaneOpen(host, true);
  startPoller(host);
  try {
    await clock.advance(300);
    expect(attempts).toBe(1);
    expect(await readConnection(host)).toMatchObject({
      phase: "startup",
      message: "RUNTIME_UNAVAILABLE",
    });
    expect(nextPollAt()).toBe(12000);
    await clock.advance(2000);
    expect(attempts).toBe(2);
    expect(nextPollAt()).toBe(14000);
  } finally {
    stopPoller(host);
    bumpEpoch();
  }
});

test("a late stop update cannot overwrite a newer request", async (_$, on) => {
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  const old = { runId: RUN_A, requestedAt: 1 };
  const next = { runId: RUN_B, requestedAt: 2 };
  await writeStopRequest(host, old);
  await writeStopRequest(host, next);
  await writeStopRequest(host, null, old);
  expect(await readStopRequest(host)).toEqual(next);
});

test("a queued get_run reaches its own deadline behind an unresponsive raw call", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  let calls = 0;
  host.mcp.call = async () => {
    calls++;
    await clock.sleep(90000);
    return { content: [], isError: false };
  };
  const first = fetchRunDetail(host, RUN_A, "record");
  await clock.advance(16000);
  expect(await first).toBe(false);
  const second = fetchRunDetail(host, RUN_B, "output");
  await clock.advance(16000);
  try {
    expect(await readRunDetail(host)).toMatchObject({
      runId: RUN_B,
      status: "error",
      error: "Loading the run timed out",
    });
    expect(calls).toBe(1);
  } finally {
    bumpEpoch();
    await second;
  }
});

test("a serialized saved delegation is linked to its own run without a client ref", async ($, on) => {
  const { clock } = stubSession(on, {
    status: () =>
      snapshot({ recentRuns: [recentRun({ runId: RUN_B, status: "error", error: "offline" })] }),
  });
  on("tool.call", () => ({
    isError: true,
    result: JSON.stringify({ run_id: RUN_B, record_text: recordText(RUN_B, { state: "failed" }) }),
  }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  await $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-saved",
    prompt: "review unreachable server",
  });
  await clock.advance(300);
  const pane = await $.ui.mount(paneProps(70, 20));
  const out = (await texts(pane)).join(" ");
  await pane.unmount();
  expect(out).toContain("review unreachable server");
  expect(out).not.toContain("not started");
});

test("a delegate that settles after a session switch releases its starting row", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on, { status: () => snapshot() });
  on("tool.call", async () => {
    await clock.sleep(600);
    return { result: header("run: " + RUN_A + " | state: completed") };
  });
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const old = $.tool.call({
    tool: PLUGIN_DELEGATE,
    tool_use_id: "tu-switch",
    prompt: "old delegate",
  });
  await clock.advance(100);
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/new" });
  const before = mcpCalls.length;
  await clock.advance(1000);
  await old;
  expect(mcpCalls).toHaveLength(before);
  const pane = await $.ui.mount(paneProps(70, 20));
  const out = (await texts(pane)).join(" ");
  await pane.unmount();
  expect(out).not.toContain("old delegate");
  expect(out).toContain("Active 0");
  expect(out).toContain("Completed 0");
});

test("an older full probe only backfills diagnostics not owned by live status", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  const host = mockHost(clock, () => "");
  let recovered = false;
  host.mcp.call = async (_server, _tool, args) => {
    const full = args?.detail === "full";
    if (full) await clock.sleep(500);
    const status = snapshot({
      detail: full ? "full" : "live",
      login: full ? "unauthenticated" : "authenticated",
      ...(full
        ? { modelsError: "old", faults: [{ summary: "startup" }] }
        : recovered
          ? {}
          : { modelsError: "new" }),
    });
    return { content: [{ type: "text", text: JSON.stringify(status) }], isError: false };
  };
  const old = fetchStatusSnapshot(host, { detail: "full" });
  await clock.advance(50);
  await fetchStatusSnapshot(host);
  await clock.advance(600);
  await old;
  expect(await readSnapshot(host)).toMatchObject({
    login: "authenticated",
    modelsError: "new",
    faults: [{ summary: "startup" }],
  });
  recovered = true;
  await fetchStatusSnapshot(host);
  expect((await readSnapshot(host)).modelsError).toBeUndefined();
});

test("a capped active list leaves Stop pending until a terminal observation", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  let status = snapshot({ activeRunsOmitted: 1 });
  const host = mockHost(clock, () => JSON.stringify(status));
  const stop = { runId: RUN_A, requestedAt: 1000 };
  await writeStopRequest(host, stop);
  await fetchStatusSnapshot(host);
  expect(await readStopRequest(host)).toEqual(stop);
  status = snapshot({ activeRuns: [liveRun()] });
  await fetchStatusSnapshot(host);
  expect(await readStopRequest(host)).toEqual(stop);
  expect((await readSnapshot(host)).activeRunsOmitted).toBeUndefined();
  status = snapshot({});
  await fetchStatusSnapshot(host);
  expect((await readStopRequest(host))?.error).toContain("Stop unconfirmed");
  status = snapshot({ activeRuns: [liveRun()] });
  await fetchStatusSnapshot(host);
  expect(await readStopRequest(host)).toEqual(stop);
  const refused = { ...stop, error: "Stop refused by owner" };
  await writeStopRequest(host, refused);
  await fetchStatusSnapshot(host);
  expect(await readStopRequest(host)).toEqual(refused);
  status = snapshot({ activeRunsOmitted: 1, recentRuns: [recentRun({ runId: RUN_A })] });
  await fetchStatusSnapshot(host);
  expect(await readStopRequest(host)).toBeNull();
});

test("an omitted queued record refreshes at cancellation even if it never appears in the active list", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  let done = false;
  const host = mockHost(clock, (tool) =>
    tool === "get_run"
      ? recordText(RUN_A, { state: done ? "cancelled" : "queued" })
      : JSON.stringify(
          snapshot({
            activeRunsOmitted: 1,
            recentRuns: done
              ? [recentRun({ runId: RUN_A, status: "error", failureKind: "cancelled" })]
              : [],
          }),
        ),
  );
  await recordCallFinish(host, "a", {
    tool: "delegate",
    toolUseId: "a",
    runId: RUN_A,
    outcome: "dispatched",
    runState: "queued",
    finishedAt: 1000,
  });
  await writePaneOpen(host, true);
  await writeView(host, "details");
  await writeSelectedTask(host, RUN_A);
  await fetchStatusSnapshot(host);
  await clock.advance(50);
  expect(await readRunDetail(host)).toMatchObject({ runId: RUN_A, runState: "queued" });
  done = true;
  await fetchStatusSnapshot(host);
  await clock.advance(50);
  expect(await readRunDetail(host)).toMatchObject({ runId: RUN_A, runState: "cancelled" });
});

test("a status refresh cannot take the load token from a newer selection", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  let switchNow = false;
  const calls: unknown[] = [];
  const host = mockHost(
    clock,
    (tool, args) => {
      if (tool === "agy_status")
        return JSON.stringify(snapshot({ activeRuns: [liveRun(), liveRun({ runId: RUN_B })] }));
      calls.push(args.run_id);
      return recordText(String(args.run_id));
    },
    async (key) => {
      if (!switchNow || !JSON.stringify(key).includes("selectedTask")) return;
      switchNow = false;
      await writeSelectedTask(host, RUN_B);
      await fetchRunDetail(host, RUN_B, "record");
    },
  );
  await writePaneOpen(host, true);
  await writeView(host, "details");
  await writeSelectedTask(host, RUN_A);
  switchNow = true;
  await fetchStatusSnapshot(host);
  await clock.advance(100);
  expect(calls).toEqual([RUN_B]);
  expect((await readRunDetail(host)).runId).toBe(RUN_B);
});

test("paused output retains its own server truncation count until new text is accepted", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  let count = 3000;
  const host = mockHost(clock, () =>
    header(
      "run: " + RUN_A + " | state: running | truncated from " + count + " chars",
      "output " + count,
    ),
  );
  await fetchRunDetail(host, RUN_A, "output");
  await writeOutputReading(host, RUN_A, { follow: false });
  count = 9000;
  await fetchRunDetail(host, RUN_A, "output");
  await writeOutputReading(host, RUN_A, { follow: true });
  expect((await readRunDetail(host)).output).toMatchObject({
    lines: ["output 3000"],
    truncatedFrom: 3000,
  });
  await fetchRunDetail(host, RUN_A, "output");
  expect((await readRunDetail(host)).output).toMatchObject({
    lines: ["output 9000"],
    truncatedFrom: 9000,
  });
});

test("a superseded output read cannot replace a paused snapshot during Inspect", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  const host = mockHost(clock, () =>
    header("run: " + RUN_A + " | state: running | truncated from 3000 chars", "original"),
  );
  await fetchRunDetail(host, RUN_A, "output");
  await writeOutputReading(host, RUN_A, { follow: false });
  host.mcp.call = async (_server, _tool, args) => {
    await clock.sleep(200);
    const text = header(
      "run: " + RUN_A + " | state: running | truncated from 9000 chars",
      args?.include_output ? "replacement" : undefined,
    );
    return { content: [{ type: "text", text }], isError: false };
  };
  const outputLoad = fetchRunDetail(host, RUN_A, "output");
  await clock.advance(25);
  const inspect = fetchRunDetail(host, RUN_A, "record");
  await clock.advance(500);
  await Promise.all([outputLoad, inspect]);
  expect((await readRunDetail(host)).output).toMatchObject({
    lines: ["original"],
    truncatedFrom: 3000,
  });
});

test("Details only confirms the executing model once work is observed", async (_$, on) => {
  bumpEpoch();
  const { clock } = stubSession(on);
  let meta = "state: queued | model: candidate";
  const host = mockHost(clock, () => header("run: " + RUN_A + " | " + meta));
  await fetchRunDetail(host, RUN_A, "record");
  expect((await readRunDetail(host)).actualModel).toBeUndefined();
  for (const evidence of [
    "state: running | tokens: 2 (live)",
    "state: failed | turns: 1",
    "state: completed",
  ]) {
    meta = evidence + " | model: fallback";
    await fetchRunDetail(host, RUN_A, "record");
    expect((await readRunDetail(host)).actualModel).toBe("fallback");
  }
});
