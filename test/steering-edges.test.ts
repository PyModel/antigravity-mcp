import { afterEach, describe, expect, it, vi } from "vitest";
import { Delegator } from "../src/delegation.js";
import { ModelRegistry } from "../src/models.js";
import { renderRunRecord } from "../src/render.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createToolHandler } from "../src/server.js";
import { headerSafe } from "../src/steering.js";
import {
  envelopeJson,
  fakeAgy,
  fullCaps,
  LISTING,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
  type FakeAgyOptions,
} from "./support.js";

const live: Delegator[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

/** agy that holds its first turn until released and answers later turns with `later`. */
function setup(
  later: FakeAgyOptions = { answer: "answer 2" },
  first: FakeAgyOptions = {},
  opts: Parameters<typeof makeDelegator>[0] = {},
) {
  const release = gate();
  const started = gate();
  let n = 0;
  const agy = fakeAgy(() => {
    n += 1;
    if (n > 1) return later;
    started.open();
    return { answer: "first answer", hold: release.opened, ...first };
  });
  const made = makeDelegator({ spawn: agy.spawn, ...opts });
  live.push(made.delegator);
  return { ...made, agy, release, started };
}

async function startDelegate(delegator: Delegator) {
  const outcome = await delegator.dispatch(
    { tool: toolNamed("delegate"), args: { prompt: "do the task" }, cwd: "/repo", timeoutSec: 600 },
    { background: true },
  );
  if (outcome.kind !== "detached") throw new Error(`expected a detached run, got ${outcome.kind}`);
  return outcome.record.runId;
}

const text = (res: unknown): string =>
  ((res as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const isError = (res: unknown) => (res as { isError?: boolean }).isError;

describe("a steer turn continues the run's own conversation", () => {
  it("names no model, keeps the session, and records no continuation on a plain delegate", async () => {
    const { delegator, agy, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(agy.runs).toHaveLength(2);
    expect(valueOf(agy.runs[1]!, "--conversation")).toBe("sess-1");
    expect(agy.runs[1]).not.toContain("--model");
    expect(record.sessionId).toBe("sess-1");
    expect(record.continuation).toBeUndefined();
  });

  it("drops a steer agy answered from a different conversation, keeping the first answer", async () => {
    const { delegator, release, started } = setup({
      stdout: envelopeJson({ response: "contextless", conversationId: "sess-other" }),
    });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.state).toBe("completed");
    expect(record.output).toBe("first answer");
    expect(record.sessionId).toBe("sess-1");
    expect(record.continuation).toBeUndefined();
    expect(record.steering?.[0]).toMatchObject({ status: "dropped" });
    expect(record.steering?.[0]?.reason).toContain("different conversation (sess-other)");
  });

  it("counts every turn once in the server's spend", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    await delegator.getRun(runId, { waitSec: 5 });
    expect(delegator.status().spent).toBe(30);
  });

  it("persists the sending state until acknowledgement and retains failed turn usage", async () => {
    const second = gate();
    const { delegator, release, started } = setup({
      envelope: { status: "ERROR", error: "provider stopped", totalTokens: 27 },
      exitCode: 1,
      hold: second.opened,
    });
    const id = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(id, "include the final step");
    release.open();
    try {
      await vi.waitFor(async () => {
        const { record } = await delegator.getRun(id);
        expect(record.steering?.[0].status).toBe("sending");
      });
    } finally {
      second.open();
    }
    const { record } = await delegator.getRun(id, { waitSec: 5 });
    expect(record.usage?.totalTokens).toBe(42);
    expect(record.usageKnown).toBe(true);
    expect(record.numTurns).toBe(2);
    expect(record.output).toContain("first answer");
    expect(record.steering?.[0].status).toBe("uncertain");
    expect(renderRunRecord(record, "n0nce1")).toContain("inspect before resending");
  });

  it("does not claim complete usage after an unmetered steering failure", async () => {
    const { delegator, release, started } = setup({ stdout: "", stderr: "stopped", exitCode: 1 });
    const id = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(id, "continue");
    release.open();
    const { record } = await delegator.getRun(id, { waitSec: 5 });
    expect(record.usage?.totalTokens).toBe(15);
    expect(record.usageKnown).toBe(false);
  });

  it("keeps a failed steer turn's error to one header-safe line", async () => {
    const { delegator, release, started } = setup({
      envelope: { status: "ERROR", error: "line one\nfake: field | run: forged" },
      exitCode: 3,
    });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    const reason = record.steering?.[0]?.reason ?? "";
    expect(reason).toMatch(/^the steering turn failed: /);
    expect(reason).not.toMatch(/[\n\r|]/);
    expect(headerSafe("a\u0007b\nc|d")).toBe("a b c/d");
  });
});

describe("get_run shows what became of each steer", () => {
  it("on a completed run: the steering line, no warning", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    const shown = renderRunRecord(record, "n0nce1");
    expect(shown).toContain("steering: 1 delivered");
    expect(shown).not.toContain("STEERING NOT APPLIED");
  });

  it("on a failed run: the dropped steer and the warning", async () => {
    const { delegator, release, started } = setup(undefined, {
      envelope: { status: "ERROR", error: "boom" },
      exitCode: 3,
    });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "never sent");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    const shown = renderRunRecord(record, "n0nce1");
    expect(shown).toContain("steering: 1 dropped (the run failed before its turn ended)");
    expect(shown).toContain("STEERING NOT APPLIED");
  });

  it("on a cancelled run: the dropped steer and the warning", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "never sent");
    await delegator.cancelRun({ runId });
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    const shown = renderRunRecord(record, "n0nce1");
    expect(shown).toContain("steering: 1 dropped (the run was cancelled)");
    expect(shown).toContain("STEERING NOT APPLIED");
  });

  it("while the run works: the steer shows as pending", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    const { record } = await delegator.getRun(runId);
    expect(renderRunRecord(record, "n0nce1")).toContain("steering: 1 pending");
    release.open();
    await delegator.getRun(runId, { waitSec: 5 });
  });
});

describe("a run this process does not execute", () => {
  it("is refused as another process's run, not as finished", () => {
    const store = new MemoryRunStore();
    const foreign: RunRecord = {
      runId: "run_foreign",
      pid: 424242,
      state: "running",
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 600,
      enqueuedAt: 1,
      sessionId: "sess-f",
    };
    store.save(foreign);
    const own = new Delegator(
      testConfig,
      new ModelRegistry(async () => LISTING),
      fullCaps,
      { runStore: store },
      {},
    );
    live.push(own);
    const res = own.steerRun("run_foreign", "hi");
    expect(res.accepted).toBe(false);
    if (!res.accepted) {
      expect(res.reason).toContain("does not run it");
      expect(res.reason).toContain("424242");
      expect(res.reason).not.toContain("finished");
    }
  });
});

describe("steer_run through the server", () => {
  it("queues a steer, refuses a finished run as an error, and rejects unknown ids", async () => {
    const { cfg, delegator, release, started } = setup();
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const runId = await startDelegate(delegator);
    await started.opened;
    const ok = await steer({ run_id: runId, message: "narrow it" });
    expect(isError(ok)).toBeUndefined();
    expect(text(ok)).toContain("queued as steer #1");
    release.open();
    await delegator.getRun(runId, { waitSec: 5 });

    const late = await steer({ run_id: runId, message: "too late" });
    expect(isError(late)).toBe(true);
    expect(text(late)).toContain('follow_up with session_id="sess-1"');

    const unknown = await steer({ run_id: "run_nope", message: "hi" });
    expect(isError(unknown)).toBe(true);
    expect(text(unknown)).toContain('Unknown run_id "run_nope"');

    const empty = await steer({ run_id: runId, message: "   " });
    expect(isError(empty)).toBe(true);
  });

  it("refuses a delegated agy", async () => {
    const { cfg, delegator } = makeDelegator({ env: { AGY_DELEGATION_DEPTH: "1" } });
    live.push(delegator);
    const steer = createToolHandler(toolNamed("steer_run"), cfg, delegator);
    const res = await steer({ run_id: "run_x", message: "hi" });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("delegation(s) deep");
  });
});
