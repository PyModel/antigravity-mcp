import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { DelegationDepthError } from "../src/delegation-types.js";
import { ModelRegistry } from "../src/models.js";
import { renderDelegation, renderSteerResult } from "../src/render.js";
import { MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { SteerBox, steerPrompt, steeringSummary } from "../src/steering.js";
import { TOOLS } from "../src/tools.js";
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

/** The prompt agy was given in one run's argv. */
function promptOf(args: string[]): string {
  const flag = args.find((a) => a.startsWith("--print="));
  return flag ? flag.slice("--print=".length) : (valueOf(args, "-p") ?? "");
}

/** A deferred: the test releases a held agy turn when it chooses. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

/**
 * agy that holds its first turn until released and answers each later turn at
 * once, naming the turn in its answer.
 */
function steerableAgy(first: FakeAgyOptions = {}) {
  const release = gate();
  const started = gate();
  let n = 0;
  const agy = fakeAgy(() => {
    n += 1;
    if (n === 1) {
      started.open();
      return { answer: "first answer", hold: release.opened, ...first };
    }
    return { answer: `answer ${n}` };
  });
  return { agy, release, started };
}

function setup(cfg: Partial<typeof testConfig> = {}, first: FakeAgyOptions = {}) {
  const s = steerableAgy(first);
  const { delegator } = makeDelegator({ spawn: s.agy.spawn, cfg });
  live.push(delegator);
  return { ...s, delegator };
}

async function startDelegate(delegator: Delegator, extra: Record<string, unknown> = {}) {
  const outcome = await delegator.dispatch(
    {
      tool: toolNamed("delegate"),
      args: { prompt: "do the task" },
      cwd: "/repo",
      timeoutSec: 600,
      ...extra,
    },
    { background: true },
  );
  if (outcome.kind !== "detached") throw new Error(`expected a detached run, got ${outcome.kind}`);
  return outcome.record.runId;
}

describe("SteerBox", () => {
  it("seals at an empty turn boundary, so a later steer is refused, never lost", () => {
    const box = new SteerBox(() => 1);
    box.open("r");
    expect(box.submit("r", "one").accepted).toBe(true);
    expect(box.take("r")).toHaveLength(1);
    // Nothing pending at this boundary: the box seals in the same step.
    expect(box.take("r")).toHaveLength(0);
    expect(box.submit("r", "late")).toEqual({
      accepted: false,
      reason: "the run has finished its last turn",
    });
  });

  it("drops what is pending on close and keeps a scrubbed log", () => {
    const box = new SteerBox(() => 1);
    box.open("r");
    // Built at run time so secret scanners never see a key-shaped literal in the source.
    const fakeKey = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    box.submit("r", `use key ${fakeKey} here`);
    const log = box.close("r", "the run was cancelled");
    expect(log).toHaveLength(1);
    expect(log![0]).toMatchObject({ status: "dropped", reason: "the run was cancelled" });
    expect(log![0]!.text).not.toContain("abcdefghijklmnop");
    expect(box.submit("r", "after close").accepted).toBe(false);
  });

  it("frames one or several messages as the orchestrator's", () => {
    expect(steerPrompt(["narrow to src/"])).toContain("narrow to src/");
    const two = steerPrompt(["a", "b"]);
    expect(two).toContain("Message 1:\na");
    expect(two).toContain("Message 2:\nb");
  });
});

describe("steer_run on a live run", () => {
  it("delivers a steer sent mid-turn as the next turn of the same conversation", async () => {
    const { delegator, agy, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    const res = delegator.steerRun(runId, "Only touch src/parser.ts.");
    expect(res.accepted).toBe(true);
    expect(res.record.steering?.[0]?.status).toBe("pending");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.state).toBe("completed");
    expect(agy.runs).toHaveLength(2);
    expect(valueOf(agy.runs[1]!, "--conversation")).toBe("sess-1");
    expect(promptOf(agy.runs[1]!)).toContain("Only touch src/parser.ts.");
    expect(record.output).toContain("first answer");
    expect(record.output).toContain("answer 2");
    expect(record.usage?.totalTokens).toBe(30);
    expect(record.steering).toEqual([
      expect.objectContaining({ status: "delivered", afterTurn: 1 }),
    ]);
  });

  it("merges steers that arrive during one turn into one extra turn", async () => {
    const { delegator, agy, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "first correction");
    delegator.steerRun(runId, "second correction");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(agy.runs).toHaveLength(2);
    expect(promptOf(agy.runs[1]!)).toContain("Message 2:\nsecond correction");
    expect(record.steering?.every((s) => s.status === "delivered")).toBe(true);
  });

  it("delivers a steer sent while the run is still queued after its first turn", async () => {
    const blocker = gate();
    const agy = fakeAgy((args) =>
      promptOf(args).includes("blocker") ? { answer: "b", hold: blocker.opened } : { answer: "x" },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 1 } });
    live.push(delegator);
    await startDelegate(delegator, { args: { prompt: "blocker" } });
    const runId = await startDelegate(delegator);
    expect((await delegator.getRun(runId)).record.state).toBe("queued");
    expect(delegator.steerRun(runId, "while queued").accepted).toBe(true);
    blocker.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.steering?.[0]).toMatchObject({ status: "delivered", afterTurn: 1 });
    // The steer is a further turn: the run's own prompt is unchanged.
    const own = agy.runs.filter((r) => !promptOf(r).includes("blocker"));
    expect(promptOf(own[0]!)).not.toContain("while queued");
    expect(promptOf(own[1]!)).toContain("while queued");
  });

  it("refuses a finished run and points at follow_up", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    release.open();
    await delegator.getRun(runId, { waitSec: 5 });
    const res = delegator.steerRun(runId, "too late");
    expect(res.accepted).toBe(false);
    const text = renderSteerResult(res, "n0nce1");
    expect(text).toContain("not queued: the run has finished its last turn.");
    expect(text).toContain('follow_up with session_id="sess-1"');
  });

  it("drops the steer with a reason when the run fails, and the record says so", async () => {
    const { delegator, release, started } = setup(
      {},
      { envelope: { status: "ERROR", error: "boom" }, exitCode: 3 },
    );
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "never sent");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.state).toBe("failed");
    expect(record.steering).toEqual([
      expect.objectContaining({
        status: "dropped",
        reason: "the run failed before its turn ended",
      }),
    ]);
  });

  it("drops the steer when the turn returns no session id to continue", async () => {
    const { delegator, agy, release, started } = setup(
      {},
      { stdout: envelopeJson({ response: "first answer", conversationId: "" }) },
    );
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "cannot continue");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(agy.runs).toHaveLength(1);
    expect(record.state).toBe("completed");
    expect(record.steering?.[0]).toMatchObject({
      status: "dropped",
      reason: "the turn returned no session id to continue",
    });
  });

  it("drops the steer when the run's token budget is spent", async () => {
    const { delegator, agy, release, started } = setup({ maxTokensPerRun: 15 });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "over budget");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(agy.runs).toHaveLength(1);
    expect(record.steering?.[0]?.reason).toBe("the run's token budget is spent");
  });

  it("keeps the first answer and reports the loss when the steer turn fails", async () => {
    const release = gate();
    const started = gate();
    let n = 0;
    const agy = fakeAgy(() => {
      n += 1;
      if (n === 1) {
        started.open();
        return { answer: "first answer", hold: release.opened };
      }
      return { envelope: { status: "ERROR", error: "steer turn broke" }, exitCode: 3 };
    });
    const { delegator } = makeDelegator({ spawn: agy.spawn });
    live.push(delegator);
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "try this");
    release.open();
    const outcome = await delegator.getRun(runId, { waitSec: 5 });
    expect(outcome.record.state).toBe("completed");
    expect(outcome.record.output).toBe("first answer");
    expect(outcome.record.steering?.[0]?.status).toBe("dropped");
    expect(outcome.record.steering?.[0]?.reason).toMatch(/^the steering turn failed: /);
    expect(outcome.record.note).toMatch(/Steering was not applied/);
  });

  it("drops a pending steer when the run is cancelled", async () => {
    const { delegator, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "cancelled first");
    await delegator.cancelRun({ runId });
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.state).toBe("cancelled");
    expect(record.steering?.[0]).toMatchObject({
      status: "dropped",
      reason: "the run was cancelled",
    });
  });

  it("a blocking caller gets the steered answer, with the steer in its header", async () => {
    const { delegator, release, started } = setup();
    const running = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "do the task" },
      cwd: "/repo",
      timeoutSec: 600,
    });
    await started.opened;
    const runId = delegator.listRuns({ state: "running" })[0]!.runId;
    delegator.steerRun(runId, "and add a test");
    release.open();
    const d = await running;
    expect(d.output).toContain("answer 2");
    const text = renderDelegation(d, 600, "n0nce1");
    expect(text).toContain("steering: 1 delivered");
    expect(text).not.toContain("STEERING NOT APPLIED");
  });
});

describe("steer_run guards", () => {
  it("is refused to a delegated agy, as delegating is", () => {
    const { delegator } = makeDelegator({ env: { AGY_DELEGATION_DEPTH: "1" } });
    live.push(delegator);
    expect(() => delegator.steerRun("run_x", "hi")).toThrow(DelegationDepthError);
  });

  it("refuses a fan-out parent and names its legs", () => {
    const store = new MemoryRunStore();
    const parent: RunRecord = {
      runId: "run_parent",
      pid: process.pid,
      state: "running",
      tool: "delegate_many",
      lane: "read",
      priority: "high",
      cwd: "/repo",
      timeoutSec: 600,
      enqueuedAt: 1,
      fanoutParent: true,
      fanout: {
        total: 2,
        completed: 0,
        answered: 0,
        legs: [
          { label: "a", runId: "run_leg_a", state: "running" },
          { label: "b", runId: "run_leg_b", state: "queued" },
        ],
      },
    };
    store.save(parent);
    const delegator = new Delegator(
      testConfig,
      new ModelRegistry(async () => LISTING),
      fullCaps,
      { runStore: store },
      {},
    );
    live.push(delegator);
    const res = delegator.steerRun("run_parent", "hi");
    expect(res.accepted).toBe(false);
    if (!res.accepted) expect(res.reason).toContain("run_leg_a, run_leg_b");
  });

  it("is listed as a control tool that never reaches agy on its own", () => {
    const tool = TOOLS.find((t) => t.name === "steer_run")!;
    expect(tool.kind).toBe("steer_run");
    expect(tool.chain).toBeUndefined();
    expect(steeringSummary(undefined)).toBeUndefined();
  });
});
