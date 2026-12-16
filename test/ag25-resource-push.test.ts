import type { CallToolResult } from "@modelcontextprotocol/server";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import { registerRunResources } from "../src/mcp-resources.js";
import {
  RUN_ACTIVE_URI,
  RUN_EVENTS_URI,
  RunEventHub,
  runResourceUri,
  type RunEvent,
} from "../src/run-events.js";
import type { AgyProcess, SpawnAgy } from "../src/runner.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { envelopeJson, fakeAgy, FAST_TIMING, makeDelegator, toolNamed } from "./support.js";

const liveDelegators: Delegator[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()?.();
    } catch {
      // ignore teardown errors
    }
  }
  while (liveDelegators.length) liveDelegators.pop()?.shutdown();
});

interface ControlledChild {
  emitStdout: (l: string) => void;
  finish: (resp?: string) => void;
}

function controlledSpawn(): {
  spawn: SpawnAgy;
  nextChild: () => Promise<ControlledChild>;
} {
  const waiters: Array<(c: ControlledChild) => void> = [];
  const queue: ControlledChild[] = [];
  let count = 0;
  const spawn: SpawnAgy = () => {
    count++;
    let stdout = "";
    let done = false;
    let resolveWait!: (r: { code: number | null }) => void;
    const waitPromise = new Promise<{ code: number | null }>((r) => {
      resolveWait = r;
    });
    const proc: AgyProcess = {
      pid: 9400 + count,
      stdout: () => stdout,
      stderr: () => "",
      wait: () => waitPromise,
      kill: () => {
        if (!done) {
          done = true;
          resolveWait({ code: 143 });
        }
        return true;
      },
    };
    const ctrl = {
      emitStdout(line: string) {
        stdout += line;
      },
      finish(resp = "done") {
        if (done) return;
        done = true;
        stdout += `${envelopeJson({ response: resp })}\n`;
        resolveWait({ code: 0 });
      },
    };
    const w = waiters.shift();
    if (w) w(ctrl);
    else queue.push(ctrl);
    return proc;
  };
  return {
    spawn,
    nextChild: () =>
      queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise((r) => waiters.push(r)),
  };
}

function makeResourceServer(delegator: Delegator, era: "modern" | "legacy") {
  const server = new McpServer(
    { name: "antigravity-mcp", version: "0.0.0-test" },
    { capabilities: { resources: { subscribe: true, listChanged: true } } },
  );
  registerRunResources(server, delegator, { era, redact: true, listChangedDebounceMs: 20 });
  return server;
}

describe("AG-25: MCP resource push notifications, budget alerts & live get_run progress", () => {
  it("supports legacy 2025-11-25 resources/subscribe, reads, completion, and safe onclose chaining", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({ spawn: ctrl.spawn, timing: FAST_TIMING });
    liveDelegators.push(delegator);

    const server = makeResourceServer(delegator, "legacy");
    let priorClosed = false;
    const originalClose = server.server.onclose;
    server.server.onclose = () => {
      priorClosed = true;
      originalClose?.();
    };

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "legacy-sub-test", version: "0" });
    const updatedUris: string[] = [];
    let listChangedCount = 0;
    client.setNotificationHandler("notifications/resources/updated", (n) => {
      updatedUris.push(n.params.uri);
    });
    client.setNotificationHandler("notifications/resources/list_changed", () => {
      listChangedCount++;
    });
    await Promise.all([server.connect(st), client.connect(ct)]);
    cleanups.push(() => client.close());

    // Static resources & templates advertised.
    const listed = await client.listResources();
    expect(listed.resources.map((r) => r.uri)).toContain(RUN_ACTIVE_URI);
    expect(listed.resources.map((r) => r.uri)).toContain(RUN_EVENTS_URI);
    const templates = await client.listResourceTemplates();
    expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toContain("agy://runs/{runId}");

    // Subscribe to events URI only; active URI must NOT notify while unsubscribed.
    await client.subscribeResource({ uri: RUN_EVENTS_URI });

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const dispatched = asCall(
      await delegate({ prompt: "push test", cwd: process.cwd(), background: true }),
    );
    const runId = runIdOf(textOf(dispatched))!;
    const child = await ctrl.nextChild();

    // Subscribe to the specific run URI too.
    const runUri = runResourceUri(runId);
    await client.subscribeResource({ uri: runUri });

    // Read active & run resources while running.
    const activeDoc = await client.readResource({ uri: RUN_ACTIVE_URI });
    const activeJson = JSON.parse((activeDoc.contents[0] as { text: string }).text) as {
      runs: Array<{ run_id: string; resource_uri: string }>;
    };
    expect(activeJson.runs[0]).toMatchObject({ run_id: runId, resource_uri: runUri });

    const runDoc = await client.readResource({ uri: runUri });
    const runJson = JSON.parse((runDoc.contents[0] as { text: string }).text) as {
      run_id: string;
      state: string;
      resource_uri: string;
    };
    expect(runJson).toMatchObject({ run_id: runId, state: "running", resource_uri: runUri });

    // Unknown run returns ResourceNotFoundError.
    await expect(
      client.readResource({ uri: runResourceUri("run_does_not_exist_1") }),
    ).rejects.toThrow();

    child.finish("completed payload");
    await delegator.getRun(runId, { waitSec: 5 });
    await new Promise((r) => setTimeout(r, 60));

    expect(updatedUris).toContain(RUN_EVENTS_URI);
    expect(updatedUris).toContain(runUri);
    expect(updatedUris).not.toContain(RUN_ACTIVE_URI);
    expect(listChangedCount).toBeGreaterThanOrEqual(1);

    // Events ring contains run_started and run_settled.
    const eventsDoc = await client.readResource({ uri: RUN_EVENTS_URI });
    const eventsJson = JSON.parse((eventsDoc.contents[0] as { text: string }).text) as {
      events: RunEvent[];
    };
    expect(eventsJson.events.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["run_started", "run_settled"]),
    );

    // Unsubscribe stops further updates.
    const beforeUnsub = updatedUris.length;
    await client.unsubscribeResource({ uri: RUN_EVENTS_URI });
    delegator.runEvents.emit({ kind: "run_started", runId: "run_after_unsub" });
    await new Promise((r) => setTimeout(r, 20));
    expect(updatedUris.length).toBe(beforeUnsub);

    await client.close();
    expect(priorClosed).toBe(true);
  });

  it("routes modern 2026-07-28 resource pushes through serveStdio StdioListenRouter via client.listen()", async () => {
    const { delegator } = makeDelegator({ timing: FAST_TIMING });
    liveDelegators.push(delegator);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const handle = serveStdio(({ era }) => makeResourceServer(delegator, era), {
      transport: serverTransport,
    });
    cleanups.push(() => handle.close());

    const client = new Client(
      { name: "modern-sub-test", version: "0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    const updatedUris: string[] = [];
    client.setNotificationHandler("notifications/resources/updated", (n) => {
      updatedUris.push(n.params.uri);
    });
    await client.connect(clientTransport);
    cleanups.push(() => client.close());
    expect(client.getProtocolEra()).toBe("modern");

    const sub = await client.listen({ resourceSubscriptions: [RUN_EVENTS_URI] });
    cleanups.push(() => sub.close());

    // Emit an event on the hub: modern server sends sendResourceUpdated unconditionally,
    // and StdioListenRouter stamps subscriptionId and delivers only the matching URI.
    delegator.runEvents.emit({
      kind: "run_settled",
      runId: "run_modern_1",
      state: "completed",
      tool: "delegate",
    });
    await new Promise((r) => setTimeout(r, 40));

    expect(updatedUris).toContain(RUN_EVENTS_URI);
    // Unmatched URI (agy://runs/active) must have been filtered out by StdioListenRouter.
    expect(updatedUris).not.toContain(RUN_ACTIVE_URI);
  });

  it("emits one-shot 80%/100% budget_threshold events (run tokens, cache reads, session budget) and run_stalled with redaction", async () => {
    const events: RunEvent[] = [];
    const hub = new RunEventHub(true, () => 1_000, 0);
    hub.subscribe((e) => events.push(e));

    // Per-run token & cache-read crossings fire once at 80% and once at 100%.
    hub.emitProgress({
      runId: "run_b1",
      step: 1,
      tokens: 800,
      maxTokens: 1_000,
      cacheReadTokens: 8_000,
      maxCacheReadTokens: 10_000,
      preview: "secret sk-ant-1234567890abcdefghij",
    });
    hub.emitProgress({
      runId: "run_b1",
      step: 2,
      tokens: 850,
      maxTokens: 1_000,
      cacheReadTokens: 8_500,
      maxCacheReadTokens: 10_000,
    });
    hub.emitProgress({
      runId: "run_b1",
      step: 3,
      tokens: 1_050,
      maxTokens: 1_000,
      cacheReadTokens: 10_500,
      maxCacheReadTokens: 10_000,
    });

    const runThresholds = events.filter((e) => e.kind === "budget_threshold");
    expect(runThresholds.map((e) => `${e.budgetKind}:${e.thresholdPct}`)).toEqual([
      "run_tokens:80",
      "run_cache_read:80",
      "run_tokens:100",
      "run_cache_read:100",
    ]);
    const progressEvt = events.find((e) => e.kind === "run_progress")!;
    expect(progressEvt.preview).not.toContain("sk-ant-1234567890abcdefghij");

    // Session AGY_BUDGET_TOKENS fires 80% and 100% through UsageLedger.
    const agy = fakeAgy(() => ({
      stdout: envelopeJson({ response: "ok", totalTokens: 850 }),
    }));
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { budgetTokens: 1_000 },
      timing: FAST_TIMING,
    });
    liveDelegators.push(delegator);
    const seenSession: RunEvent[] = [];
    delegator.runEvents.subscribe((e) => {
      if (e.kind === "budget_threshold" && e.budgetKind === "session_tokens") seenSession.push(e);
    });
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    await delegate({ prompt: "run 1", cwd: process.cwd() });
    await delegate({ prompt: "run 2", cwd: process.cwd() });
    expect(seenSession.map((e) => e.thresholdPct)).toEqual([80, 100]);

    // Mid-run idle_stall emits run_stalled + run_paused.
    const ctrl = controlledSpawn();
    const store = new MemoryRunStore();
    const { cfg: cfgStall, delegator: dStall } = makeDelegator({
      spawn: ctrl.spawn,
      runStore: store,
      timing: { ...FAST_TIMING, idleStallMs: 80 },
    });
    liveDelegators.push(dStall);
    const stallEvents: RunEvent[] = [];
    dStall.runEvents.subscribe((e) => stallEvents.push(e));
    const delegateStall = createToolHandler(toolNamed("delegate"), cfgStall, dStall);
    const p = delegateStall({ prompt: "stall push", cwd: process.cwd(), idle_timeout_sec: 60 });
    const c = await ctrl.nextChild();
    c.emitStdout(`${JSON.stringify({ event: "init", conversation_id: "sess-st" })}\n`);
    c.emitStdout(
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "Halfway through analysis",
        },
      })}\n`,
    );
    await p;
    expect(stallEvents.map((e) => e.kind)).toEqual(
      expect.arrayContaining(["run_started", "run_stalled", "run_paused"]),
    );
  });

  it("forwards live run_progress events to get_run(..., wait_sec) progressReporter and includes resource_uri in list_runs", async () => {
    const ctrl = controlledSpawn();
    const { cfg, delegator } = makeDelegator({ spawn: ctrl.spawn, timing: FAST_TIMING });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const listRuns = createToolHandler(toolNamed("list_runs"), cfg, delegator);

    const dispatched = asCall(
      await delegate({ prompt: "live progress run", cwd: process.cwd(), background: true }),
    );
    const runId = runIdOf(textOf(dispatched))!;
    const child = await ctrl.nextChild();

    const notifications: Array<{ progress: number; message?: string }> = [];
    const waitPromise = getRun(
      { run_id: runId, wait_sec: 5 },
      {
        _meta: { progressToken: "tok-get-run-1" },
        sendNotification: async (n) => {
          notifications.push({ progress: n.params.progress, message: n.params.message });
        },
      },
    );

    // Emit a live step update while get_run is waiting.
    await new Promise((r) => setTimeout(r, 30));
    child.emitStdout(
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 3,
          state: "running",
          step_type: "agent_response",
          text_delta: "Scanning module widgets...",
          usage: { total_tokens: 420 },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 150));
    child.finish("all done");

    const waited = asCall(await waitPromise);
    expect(textOf(waited)).toContain("state: completed");
    expect(notifications.some((n) => (n.message ?? "").includes("Scanning module widgets"))).toBe(
      true,
    );

    // list_runs structuredContent exposes resource_uri.
    const listed = asCall(await listRuns({ state: "all" }));
    const runs = (
      listed.structuredContent as { runs: Array<{ run_id: string; resource_uri?: string }> }
    ).runs;
    expect(runs.find((r) => r.run_id === runId)?.resource_uri).toBe(runResourceUri(runId));
  });

  it("normalizes ANSI before redaction, tail-clips cumulative preview, and fires final-usage budget thresholds", async () => {
    const hub = new RunEventHub(true, () => 1_000, 0);
    // ANSI escape splitting an API key must be stripped BEFORE redaction and clipping.
    const ansiSplit = `${"x".repeat(220)} sk-ant-\x1b[31m1234567890abcdefghij`;
    const evt = hub.emit({
      kind: "run_progress",
      runId: "run_ansi_1",
      tool: "delegate",
      preview: ansiSplit,
      summary: `${"head-part ".repeat(35)}tail-marker`,
    });
    expect(evt.preview).not.toContain("sk-ant-");
    expect(evt.preview).toContain("[redacted");
    // Summary stays head-clipped; preview keeps the latest tail.
    expect(evt.summary?.startsWith("head-part")).toBe(true);
    expect(evt.summary).not.toContain("tail-marker");

    const latestTail = hub.emit({
      kind: "run_progress",
      runId: "run_ansi_1",
      tool: "delegate",
      preview: `${"old-chunk ".repeat(40)}LATEST-PROGRESS-TAIL`,
    });
    expect(latestTail.preview).toContain("LATEST-PROGRESS-TAIL");

    // Final non-streamed envelope usage must still trigger 80% per-run budget alerts.
    const agy = fakeAgy(() => ({
      stdout: `${JSON.stringify({
        status: "SUCCESS",
        conversation_id: "sess-budget-final",
        response: "Done in single envelope",
        num_turns: 1,
        usage: {
          input_tokens: 500,
          output_tokens: 350,
          thinking_tokens: 0,
          cache_read_tokens: 850,
          total_tokens: 850,
        },
      })}\n`,
    }));
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, timing: FAST_TIMING });
    liveDelegators.push(delegator);
    const alerts: RunEvent[] = [];
    delegator.runEvents.subscribe((e) => {
      if (e.kind === "budget_threshold") alerts.push(e);
    });
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    await delegate({
      prompt: "single envelope budget check",
      cwd: process.cwd(),
      max_tokens: 1_000,
      max_cache_read_tokens: 1_000,
    });
    expect(alerts.some((a) => a.budgetKind === "run_tokens" && a.thresholdPct === 80)).toBe(true);
    expect(alerts.some((a) => a.budgetKind === "run_cache_read" && a.thresholdPct === 80)).toBe(
      true,
    );
  });
});
