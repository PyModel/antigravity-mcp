import { describe, expect, it } from "vitest";
import { bridgeSpend, renderBridgeSpend, BRIDGE_SPEND_WINDOW_MS } from "../src/bridge-spend.js";
import type { RunRecord } from "../src/run-store.js";

const now = 1_800_000_000_000;
const rec = (over: Partial<RunRecord>): RunRecord => ({
  runId: `run_bs_${Math.random().toString(36).slice(2, 10)}`,
  pid: 1,
  bootId: "self",
  tool: "delegate",
  lane: "read",
  priority: "normal",
  cwd: "/repo",
  timeoutSec: 60,
  state: "completed",
  enqueuedAt: now - 1_000,
  finishedAt: now - 500,
  usage: { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
  ...over,
});
const tokens = (n: number) => ({
  inputTokens: n,
  outputTokens: 0,
  thinkingTokens: 0,
  cacheReadTokens: 0,
  totalTokens: n,
});

describe("item 10: spend per bridge against the shared quota", () => {
  it("totals reported tokens per bridge process over the window, most first", () => {
    const rows = bridgeSpend(
      [
        rec({ pid: 1, bootId: "self", usage: tokens(100) }),
        rec({ pid: 1, bootId: "self", usage: tokens(50) }),
        rec({ pid: 2, bootId: "peer", usage: tokens(900) }),
        rec({ pid: 2, bootId: "peer", usageKnown: false, usage: undefined }),
        // The same pid with another boot id is another bridge (a restarted server).
        rec({ pid: 1, bootId: "old", usage: tokens(10) }),
        // Outside the window: not counted.
        rec({
          pid: 3,
          bootId: "gone",
          usage: tokens(5_000),
          finishedAt: now - BRIDGE_SPEND_WINDOW_MS - 1,
        }),
        // Still running, no usage yet: a run, not an unreported one.
        rec({ pid: 1, bootId: "self", state: "running", finishedAt: undefined, usage: undefined }),
      ],
      { pid: 1, bootId: "self" },
      now,
    );
    expect(rows).toEqual([
      { pid: 2, self: false, runs: 2, unknownRuns: 1, tokens: 900 },
      { pid: 1, self: true, runs: 3, unknownRuns: 0, tokens: 150 },
      { pid: 1, self: false, runs: 1, unknownRuns: 0, tokens: 10 },
    ]);
    expect(renderBridgeSpend(rows)).toEqual([
      "spend by bridge, last 24h (shared run store): pid 2: 900 tokens, 2 runs, 1 unreported; " +
        "pid 1 (this bridge): 150 tokens, 3 runs; pid 1: 10 tokens, 1 run",
    ]);
  });

  it("prints nothing when no bridge ran in the window", () => {
    expect(renderBridgeSpend(bridgeSpend([], { pid: 1, bootId: "self" }, now))).toEqual([]);
  });
});
