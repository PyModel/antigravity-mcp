// A dispatch-supplied `title` names a run end to end: the tool accepts it,
// the live snapshot carries it, and the completed record keeps it. Monitors
// show it instead of the prompt's first line; the prompt itself is unchanged.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNonceHeader } from "../hooks/parser.js";
import { LiveRunTracker } from "../src/live-runs.js";
import { renderRunRecord } from "../src/render.js";
import { RunManager } from "../src/run-manager.js";
import { FileRunStore, type RunRecord } from "../src/run-store.js";
import { ROUTING_ARGS, TOOLS_BY_NAME } from "../src/tools.js";

const NONCE = "0123456789ab";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function record(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run_title_00000001",
    pid: process.pid,
    state: "completed",
    tool: "delegate",
    lane: "read",
    priority: "normal",
    cwd: "/work",
    timeoutSec: 60,
    enqueuedAt: 1_000,
    startedAt: 1_000,
    finishedAt: 2_000,
    ...over,
  };
}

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

  it("redacts secrets and strips ANSI/newlines from titles in live and recent snapshots", () => {
    const tracker = new LiveRunTracker(true, () => 1_000);
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    const runId = tracker.start({
      tool: "delegate",
      mode: "plan",
      title: `Audit \u001b[31m${secret}\u001b[0m\ninjected`,
    });

    const liveTitle = tracker.activeRuns().find((r) => r.runId === runId)?.title;
    expect(liveTitle).toBeDefined();
    expect(liveTitle).not.toContain(secret);
    expect(liveTitle).toContain("[redacted");
    expect(liveTitle).not.toContain("\u001b");
    expect(liveTitle).not.toContain("\n");
    expect(liveTitle!.length).toBeLessThanOrEqual(80);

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

    const recentTitle = tracker.recentRuns(5).find((r) => r.runId === runId)?.title;
    expect(recentTitle).toBeDefined();
    expect(recentTitle).not.toContain(secret);
    expect(recentTitle).toContain("[redacted");
    expect(recentTitle).not.toContain("\u001b");
    expect(recentTitle).not.toContain("\n");
    expect(recentTitle!.length).toBeLessThanOrEqual(80);
  });
});

describe("run title persistence", () => {
  it("scrubs secret-shaped titles before keeping them live or writing them to disk", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-title-scrub-"));
    dirs.push(dir);
    const store = new FileRunStore(dir);
    const manager = new RunManager(store, true, () => 1_000);
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";

    const handle = manager.start(
      {
        tool: "delegate",
        lane: "read",
        priority: "normal",
        cwd: "/work",
        timeoutSec: 60,
        title: `Rotate ${secret}`,
      },
      async () => ({
        output: "done",
        model: "gemini-4-neon-high",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 2,
        },
        usageKnown: true,
        numTurns: 1,
        warm: false,
        timedOut: false,
        redactions: 0,
        deniedActions: [],
        attempts: [],
      }),
    );

    expect(handle.record.title).toBeDefined();
    expect(handle.record.title).not.toContain(secret);
    await handle.promise;

    const reopened = new FileRunStore(dir);
    const saved = reopened.get(handle.runId);
    expect(saved?.title).toBeDefined();
    expect(saved?.title).not.toContain(secret);
    expect(saved?.title).toContain("[redacted");
  });

  it("strips ANSI escapes before redacting persisted titles and neutralizes pipes in headers", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-title-ansi-"));
    dirs.push(dir);
    const store = new FileRunStore(dir);
    const manager = new RunManager(store, true, () => 1_000);
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";

    const handle = manager.start(
      {
        tool: "delegate",
        lane: "read",
        priority: "normal",
        cwd: "/work",
        timeoutSec: 60,
        title: `Audit \u001b[31m${secret}\u001b[0m | state: failed\nextra`,
      },
      async () => ({
        output: "done",
        model: "gemini-4-neon-high",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 2,
        },
        usageKnown: true,
        numTurns: 1,
        warm: false,
        timedOut: false,
        redactions: 0,
        deniedActions: [],
        attempts: [],
      }),
    );

    expect(handle.record.title).not.toContain(secret);
    expect(handle.record.title).not.toContain("\u001b");
    expect(handle.record.title).toContain("[redacted");
    await handle.promise;

    const saved = new FileRunStore(dir).get(handle.runId);
    expect(saved?.title).not.toContain(secret);
    expect(saved?.title).not.toContain("\u001b");
    expect(saved?.title).toContain("[redacted");

    // Pipe characters in title cannot spoof other nonce header fields.
    const rendered = renderRunRecord(saved!, NONCE, {});
    const parsed = parseNonceHeader(rendered);
    expect(parsed?.runState).toBe("completed");
    expect(parsed?.title).not.toContain(secret);
  });

  it("survives a store round-trip, so a restarted bridge still reports it", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "agy-title-"));
    dirs.push(dir);
    const store = new FileRunStore(dir);
    store.save(record({ title: "L1 · Verification evidence" }));

    // A second store reads what the first wrote, as a restarted process would.
    const reopened = new FileRunStore(dir);
    expect(reopened.get("run_title_00000001")?.title).toBe("L1 · Verification evidence");
  });

  it("is reported through get_run and read back by the mod", () => {
    const text = renderRunRecord(record({ title: "L1 · Verification evidence" }), NONCE, {});
    expect(text).toContain("title: L1 · Verification evidence");
    expect(parseNonceHeader(text)?.title).toBe("L1 · Verification evidence");
  });

  it("leaves an untitled record untitled", () => {
    const text = renderRunRecord(record(), NONCE, {});
    expect(text).not.toContain("title:");
    expect(parseNonceHeader(text)?.title).toBeUndefined();
  });
});
