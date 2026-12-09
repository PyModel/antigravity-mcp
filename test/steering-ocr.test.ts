// Regressions for the Open Code Review findings on steering (PR #107).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import type { Delegation } from "../src/delegation-types.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry, MemoryCooldownStore } from "../src/quota.js";
import { renderRunRecord } from "../src/render.js";
import { FileRunStore, type RunRecord, type RunStore } from "../src/run-store.js";
import { continueWithSteers, mergeTurns, SteerBox } from "../src/steering.js";
import {
  envelopeJson,
  fakeAgy,
  FAST_TIMING,
  fullCaps,
  LISTING,
  makeDelegator,
  testConfig,
  toolNamed,
  type FakeAgyOptions,
} from "./support.js";

const live: Delegator[] = [];
const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
}

function setup(
  later: FakeAgyOptions | (() => FakeAgyOptions) = { answer: "answer 2" },
  first: FakeAgyOptions = {},
  opts: Parameters<typeof makeDelegator>[0] = {},
) {
  const release = gate();
  const started = gate();
  let n = 0;
  const agy = fakeAgy(() => {
    n += 1;
    if (n > 1) return typeof later === "function" ? later() : later;
    started.open();
    return { answer: "first answer", hold: release.opened, ...first };
  });
  const made = makeDelegator({ spawn: agy.spawn, ...opts });
  live.push(made.delegator);
  return { ...made, agy, release, started };
}

function delegatorWithStore(spawn: ReturnType<typeof fakeAgy>["spawn"], runStore: RunStore) {
  const d = new Delegator(
    testConfig,
    new ModelRegistry(async () => LISTING),
    fullCaps,
    {
      spawn,
      runStore,
      listAgents: async () => [],
      timing: FAST_TIMING,
      cooldowns: new CooldownRegistry(new MemoryCooldownStore()),
      snapshot: async () => ({ method: "scan" as const, digest: "clean" }),
    },
    {},
  );
  live.push(d);
  return d;
}

async function startDelegate(delegator: Delegator) {
  const outcome = await delegator.dispatch(
    { tool: toolNamed("delegate"), args: { prompt: "do the task" }, cwd: "/repo", timeoutSec: 600 },
    { background: true },
  );
  if (outcome.kind !== "detached") throw new Error(`expected detached, got ${outcome.kind}`);
  return outcome.record.runId;
}

// ---------------------------------------------------------------- C9
describe("C9: a cancel that lands after `delivered` but before agy spawns", () => {
  it("does not leave the steer recorded as delivered", async () => {
    const { delegator, agy, release, started } = setup();
    const runId = await startDelegate(delegator);
    await started.opened;
    // Cancel arrives in the window between delivered() and the steer turn's spawn.
    const box = (delegator as unknown as { steers: SteerBox }).steers;
    const orig = box.delivered.bind(box);
    box.delivered = (batch, turn) => {
      orig(batch, turn);
      void delegator.cancelRun({ runId });
    };
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.state).toBe("cancelled");
    expect(agy.runs).toHaveLength(1); // the steer turn never spawned agy
    expect(record.steering?.[0]?.status).toBe("dropped");
    expect(renderRunRecord(record, "n0nce1")).toContain("STEERING NOT APPLIED");
  });

  it("drops a steer whose turn is cancelled while agy runs it", async () => {
    const hold2 = gate();
    const turn2 = gate();
    const { delegator, agy, release, started } = setup(() => {
      turn2.open();
      return { answer: "answer 2", hold: hold2.opened };
    });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    await turn2.opened;
    await delegator.cancelRun({ runId });
    hold2.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect({
      state: record.state,
      agyRuns: agy.runs.length,
      status: record.steering?.[0]?.status,
    }).toEqual({
      state: "cancelled",
      agyRuns: 2,
      status: "dropped",
    });
    expect(record.steering?.[0]?.reason).toBe("the run was cancelled during the steering turn");
  });
});

// ---------------------------------------------------------------- C3
describe("C3: a drop is persisted before the run settles", () => {
  it("the live record shows the steer's real status right after a failed steer turn", async () => {
    const { delegator, release, started } = setup({
      envelope: { status: "ERROR", error: "boom" },
      exitCode: 3,
    });
    const runId = await startDelegate(delegator);
    await started.opened;
    const box = (delegator as unknown as { steers: SteerBox }).steers;
    const runs = (delegator as unknown as { runs: { get(id: string): RunRecord | null } }).runs;
    let seen: RunRecord | null = null;
    const origSeal = box.seal.bind(box);
    box.seal = (id, reason) => {
      origSeal(id, reason);
      // What get_run returns once the drop's synchronous step is over, while the
      // run's post-turn work (write summary, fingerprint) is still pending.
      if (id === runId && !seen) queueMicrotask(() => (seen = runs.get(runId)));
    };
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.steering?.[0]?.status).toBe("dropped"); // final is right
    expect(seen).not.toBeNull();
    expect(seen!.state).toBe("running");
    expect(seen!.steering?.[0]?.status).toBe("dropped");
  });
});

// ---------------------------------------------------------------- C5
describe("C5: a pending steer on a run that can never take it", () => {
  it("shutdown (signal path: process dies right after) leaves no pending steer on a cancelled record", async () => {
    const dir = tempDir("ocr-c5-");
    const store = new FileRunStore(dir);
    const release = gate();
    const started = gate();
    const agy = fakeAgy(() => {
      started.open();
      return { answer: "first", hold: release.opened };
    });
    const d = delegatorWithStore(agy.spawn, store);
    const runId = await startDelegate(d);
    await started.opened;
    d.steerRun(runId, "narrow it");
    d.shutdown(); // installShutdown re-raises the signal right after this returns
    const saved = store.get(runId)!; // read synchronously: what survives the exit
    release.open();
    expect(saved.state).toBe("cancelled");
    const shown = renderRunRecord(saved, "n0nce1");
    expect(shown).not.toContain("pending (sent when the current turn ends)");
  });

  it("shutdown with the process living on: the steer is persisted as dropped", async () => {
    const dir = tempDir("ocr-c5-");
    const store = new FileRunStore(dir);
    const release = gate();
    const started = gate();
    const agy = fakeAgy(() => {
      started.open();
      return { answer: "first", hold: release.opened };
    });
    const d = delegatorWithStore(agy.spawn, store);
    const runId = await startDelegate(d);
    await started.opened;
    d.steerRun(runId, "narrow it");
    d.shutdown();
    release.open();
    await new Promise((r) => setTimeout(r, 200));
    const saved = store.get(runId)!;
    expect({ state: saved.state, status: saved.steering?.[0]?.status }).toEqual({
      state: "cancelled",
      status: "dropped",
    });
  });

  it("a healed interrupted record does not render a pending steer", () => {
    const dir = tempDir("ocr-c5-");
    const store = new FileRunStore(dir);
    const rec: RunRecord = {
      runId: "run_20261208000000_abcdef",
      pid: 2_147_000_000, // dead pid
      state: "running",
      tool: "delegate",
      lane: "write",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 600,
      enqueuedAt: 1,
      startedAt: 2,
      sessionId: "sess-1",
      steering: [{ at: 3, text: "narrow it", status: "pending" }],
    };
    store.save(rec);
    const healed = store.get(rec.runId);
    if (!healed) throw new Error("run id rejected by store; adjust the id format");
    expect(healed.state).toBe("interrupted");
    const shown = renderRunRecord(healed, "n0nce1");
    expect(shown).not.toContain("pending (sent when the current turn ends)");
  });
});

// ---------------------------------------------------------------- C6
describe("C6: a steer turn that reports no session id", () => {
  it("is not reported as delivered into the run's conversation", async () => {
    const noId = `${JSON.stringify({
      status: "SUCCESS",
      response: "from an unknown conversation",
      duration_seconds: 1,
      num_turns: 1,
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        thinking_tokens: 2,
        cache_read_tokens: 7,
        total_tokens: 15,
      },
    })}\n`;
    const { delegator, release, started } = setup({ stdout: noId });
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.steering?.[0]?.status).not.toBe("delivered");
  });
});

// ---------------------------------------------------------------- C7
describe("C7: steer turn budget when usage is unknown", () => {
  const base: Delegation = {
    output: "first",
    sessionId: "sess-1",
    attempts: [],
    deniedActions: [],
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
    },
    usageKnown: false,
    numTurns: 1,
    timedOut: false,
    warm: false,
    redactions: 0,
  } as Delegation;

  it("does not hand the steer turn the whole cap after an unmeasured first turn", async () => {
    const box = new SteerBox();
    box.open("r1");
    box.submit("r1", "narrow it");
    let budget: { maxTokens?: number } | undefined;
    await continueWithSteers({
      runId: "r1",
      box,
      first: base,
      signal: new AbortController().signal,
      maxTokens: 1000,
      secondsLeft: () => 600,
      onSteering: () => {},
      runTurn: async (_p, _s, b) => {
        budget = b;
        return { ...base, output: "second" };
      },
    });
    expect(budget).toBeUndefined(); // the steer is dropped, no turn runs
  });

  it("drops the steer when a capped run's first turn reported no usage", async () => {
    const noUsage = `${JSON.stringify({
      conversation_id: "sess-1",
      status: "SUCCESS",
      response: "first",
      duration_seconds: 1,
      num_turns: 1,
    })}\n`;
    const { delegator, release, started } = setup(
      undefined,
      { stdout: noUsage },
      {
        cfg: { maxTokensPerRun: 1000 },
      },
    );
    const seen: (number | undefined)[] = [];
    const self = delegator as unknown as {
      attemptWithInventoryRefresh: (req: { maxTokens?: number }, ...rest: unknown[]) => unknown;
    };
    const orig = self.attemptWithInventoryRefresh.bind(delegator);
    self.attemptWithInventoryRefresh = (req, ...rest) => {
      seen.push(req.maxTokens);
      return orig(req, ...rest);
    };
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(seen).toHaveLength(1);
    expect(record.steering?.[0]?.status).toBe("dropped");
  });
});

// ---------------------------------------------------------------- C8
describe("C8: mergeTurns drops first-turn metadata and is never re-capped", () => {
  const turn = (over: Partial<Delegation>): Delegation =>
    ({
      output: "x",
      sessionId: "sess-1",
      attempts: [],
      deniedActions: [],
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 2,
      },
      usageKnown: true,
      numTurns: 1,
      timedOut: false,
      warm: false,
      redactions: 0,
      ...over,
    }) as Delegation;

  it("keeps truncatedFrom of a truncated first turn", () => {
    const m = mergeTurns(turn({ truncatedFrom: 120_000 }), turn({}), 1);
    expect(m.truncatedFrom).toBe(120_000);
  });

  it("keeps the first turn's structuredOutput when the steer turn has none", () => {
    const m = mergeTurns(turn({ structuredOutput: { ok: 1 } }), turn({}), 1);
    expect(m.structuredOutput).toEqual({ ok: 1 });
  });

  it("the run's answer stays within maxOutputChars and keeps the truncation notice", async () => {
    const { delegator, release, started } = setup(
      { answer: "y".repeat(200) },
      { answer: "x".repeat(200) },
      { cfg: { maxOutputChars: 100 } },
    );
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    // each turn alone is capped; the merged answer is ~2x
    const single = (await import("../src/runner-args.js")).truncate("x".repeat(200), 100).text
      .length;
    expect(record.output!.length).toBeLessThanOrEqual(single + 10);
  });

  it("structuredOutput survives a steer turn without one", async () => {
    const { delegator, release, started } = setup(
      { answer: "answer 2" },
      { stdout: envelopeJson({ response: "first", structuredOutput: { ok: 1 } }) },
    );
    const runId = await startDelegate(delegator);
    await started.opened;
    delegator.steerRun(runId, "narrow it");
    release.open();
    const { record } = await delegator.getRun(runId, { waitSec: 5 });
    expect(record.steering?.[0]?.status).toBe("delivered");
    expect(record.structuredOutput).toEqual({ ok: 1 });
  });
});
