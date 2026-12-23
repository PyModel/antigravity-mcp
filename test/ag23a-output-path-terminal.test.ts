// AG-23a: `output_path` must receive the scrubbed partial output on every terminal
// state that has text (failed, token budget exceeded, cancelled), not only on
// completion or timeout, and must say the content is partial.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Delegator } from "../src/delegation.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { FAST_TIMING, fakeAgy, makeDelegator, toolNamed } from "./support.js";

const live: Delegator[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SECRET = "ghp_1234567890abcdefghij1234567890";

function repo(): string {
  const d = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag23a-")));
  dirs.push(d);
  return d;
}
const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const runIdOf = (t: string) => /run:\s*(run_\S+)/.exec(t)?.[1];

function streamWithText(text: string, totalTokens: number): string {
  return (
    `${JSON.stringify({ event: "init", conversation_id: "sess-ag23a" })}\n` +
    `${JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "running",
        step_type: "agent_response",
        text_delta: text,
        usage: {
          thinking_tokens: 0,
          cache_read_tokens: 0,
          total_tokens: totalTokens,
        },
      },
    })}\n`
  );
}

describe("AG-23a: output_path on every terminal state with partial text", () => {
  it("a failed run writes its scrubbed partial report, marked partial", async () => {
    const dir = repo();
    const agy = fakeAgy({
      envelope: {
        status: "ERROR",
        error: "tool crashed mid-report",
        response: `FAILED_PARTIAL_REPORT token=${SECRET} FAILED_END`,
      },
      exitCode: 1,
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const res = await delegate({
      prompt: "write the report",
      cwd: dir,
      write: true,
      output_path: "reports/failed.md",
    });
    expect(asCall(res).isError).toBe(true);
    const out = path.join(dir, "reports", "failed.md");
    expect(existsSync(out)).toBe(true);
    const disk = readFileSync(out, "utf8");
    expect(disk).toContain("FAILED_PARTIAL_REPORT");
    expect(disk).toContain("FAILED_END");
    expect(disk).not.toContain(SECRET);
    expect(disk).toMatch(/partial output/i);
    const rec = store.list(5)[0]!;
    expect(rec.state).toBe("failed");
    expect(rec.outputPath).toBe(out);
    expect(rec.outputBytes).toBe(Buffer.byteLength(disk, "utf8"));
  });

  it("a run stopped by max_tokens writes the streamed text it produced", async () => {
    const dir = repo();
    const agy = fakeAgy(() => ({
      stdout: streamWithText(`BUDGET_PARTIAL token=${SECRET} BUDGET_END`, 5000),
      neverExit: true,
    }));
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    const res = await delegate({
      prompt: "expensive",
      cwd: dir,
      write: true,
      max_tokens: 1000,
      output_path: "reports/budget.md",
    });
    expect(asCall(res).isError).toBe(true);
    // The stream reports only a total, so the error must not invent "0 input, 0 output".
    expect(textOf(res)).toContain("Per-call token budget exceeded (5000 >= 1000 tokens).");
    const out = path.join(dir, "reports", "budget.md");
    expect(existsSync(out)).toBe(true);
    const disk = readFileSync(out, "utf8");
    expect(disk).toContain("BUDGET_PARTIAL");
    expect(disk).not.toContain(SECRET);
    expect(disk).toMatch(/partial output/i);
    expect(store.list(5)[0]!.finishedReason).toBe("token_budget_exceeded");
    expect(store.list(5)[0]!.outputPath).toBe(out);
  });

  it("a cancelled run writes the streamed text it produced before the cancel", async () => {
    const dir = repo();
    const agy = fakeAgy(() => ({
      stdout: streamWithText("CANCEL_PARTIAL halfway through", 50),
      neverExit: true,
    }));
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      timing: FAST_TIMING,
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const cancel = createToolHandler(toolNamed("cancel_run"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const started = textOf(
      await delegate({
        prompt: "long task",
        cwd: dir,
        write: true,
        background: true,
        output_path: "reports/cancelled.md",
      }),
    );
    const runId = runIdOf(started)!;
    expect(runId).toBeTruthy();
    // Let the stream deliver its text before cancelling.
    for (let i = 0; i < 50 && !store.get(runId)?.partialOutput; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await cancel({ run_id: runId });
    for (let i = 0; i < 100 && store.get(runId)?.state !== "cancelled"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(store.get(runId)?.state).toBe("cancelled");
    const out = path.join(dir, "reports", "cancelled.md");
    expect(existsSync(out)).toBe(true);
    const disk = readFileSync(out, "utf8");
    expect(disk).toContain("CANCEL_PARTIAL");
    expect(disk).toMatch(/partial output/i);
    expect(store.get(runId)?.outputPath).toBe(out);
    expect(textOf(await getRun({ run_id: runId }))).toContain("output-file:");
  });

  it("a run that never produced text writes no file", async () => {
    const dir = repo();
    const agy = fakeAgy({
      envelope: { status: "ERROR", error: "refused before any output", response: "" },
      exitCode: 1,
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    await delegate({ prompt: "x", cwd: dir, write: true, output_path: "reports/none.md" });
    expect(existsSync(path.join(dir, "reports", "none.md"))).toBe(false);
  });
});
