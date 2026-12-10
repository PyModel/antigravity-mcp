// A dispatch-supplied `title` names a run end to end: the tool accepts it,
// the live snapshot carries it, and the completed record keeps it. Monitors
// show it instead of the prompt's first line; the prompt itself is unchanged.
import { describe, expect, it } from "vitest";
import { LiveRunTracker } from "../src/live-runs.js";
import { ROUTING_ARGS, TOOLS_BY_NAME } from "../src/tools.js";

describe("run title", () => {
  it("is accepted by the delegate schema, the server's routing args, and bounded", () => {
    const delegate = TOOLS_BY_NAME.get("delegate");
    expect(delegate, "delegate must exist").toBeDefined();
    const parsed = delegate!.schema.safeParse({
      prompt: "Carry out the lane brief in the attached file exactly.",
      title: "L1 · Verification evidence",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data?.title).toBe("L1 · Verification evidence");
    expect(ROUTING_ARGS.safeParse({ title: "L1 · Verification evidence" }).success).toBe(true);

    expect(delegate!.schema.safeParse({ prompt: "x", title: "a".repeat(81) }).success).toBe(false);
    expect(delegate!.schema.safeParse({ prompt: "x", title: "   " }).success).toBe(false);
    expect(delegate!.schema.safeParse({ prompt: "x", title: "a\u0000b" }).success).toBe(false);
    // Absent stays absent: an older caller is unaffected.
    const without = delegate!.schema.safeParse({ prompt: "x" });
    expect(without.success).toBe(true);
    expect(without.data?.title).toBeUndefined();
  });

  it("rides the live snapshot and survives into the completed record", () => {
    const tracker = new LiveRunTracker(false, () => 1_000);
    const runId = tracker.start({
      tool: "delegate",
      mode: "plan",
      title: "L1 · Verification evidence",
    });

    const live = tracker.activeRuns().find((r) => r.runId === runId);
    expect(live?.title).toBe("L1 · Verification evidence");

    tracker.finish(runId, {
      tool: "delegate",
      mode: "plan",
      warm: false,
      status: "ok",
      finishedAt: 2_000,
      numTurns: 1,
      usageKnown: true,
      usage: {
        inputTokens: 1,
        outputTokens: 1,
        thinkingTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 2,
      },
      deniedActions: 0,
      deniedNames: [],
      redactions: 0,
      attempts: [],
    });

    const done = tracker.recentRuns(5).find((r) => r.runId === runId);
    expect(done?.title).toBe("L1 · Verification evidence");
  });

  it("leaves a run without a title untitled", () => {
    const tracker = new LiveRunTracker(false, () => 1_000);
    const runId = tracker.start({ tool: "delegate", mode: "plan" });
    expect(tracker.activeRuns().find((r) => r.runId === runId)?.title).toBeUndefined();
  });
});
