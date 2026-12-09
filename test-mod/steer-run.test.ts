import { expect, test } from "claude-code/testing";
import { AGY_TOOL_NAMES, AGY_TOOL_RE, parseAgyToolName } from "../hooks/parser.js";
import { stubSession } from "./stub.ts";

test("steer_run is one of the bridge's tools, under both registration names", () => {
  expect(AGY_TOOL_NAMES).toContain("steer_run");
  for (const name of [
    "mcp__plugin_antigravity-mcp_antigravity__steer_run",
    "mcp__antigravity__steer_run",
  ]) {
    expect(AGY_TOOL_RE.test(name)).toBe(true);
    expect(parseAgyToolName(name)?.tool).toBe("steer_run");
  }
});

test("every bridge tool name matches the one matcher the hooks use", () => {
  for (const tool of AGY_TOOL_NAMES) {
    for (const prefix of ["mcp__plugin_antigravity-mcp_antigravity__", "mcp__antigravity__"]) {
      expect(parseAgyToolName(`${prefix}${tool}`)?.tool).toBe(tool);
    }
  }
});

test("a steer_run call refreshes the live status, as cancel_run does", async ($, on) => {
  const { clock, mcpCalls } = stubSession(on);
  on("tool.call", () => ({ result: "ok" }));
  await $.session.start({ surface: "terminal", isInteractive: true, cwd: "/work" });
  const before = mcpCalls.filter((c) => c.tool === "agy_status").length;
  await $.tool.call({
    tool: "mcp__plugin_antigravity-mcp_antigravity__steer_run",
    tool_use_id: "tu-steer",
    run_id: "run_steer_000000",
    message: "narrow it",
  });
  await clock.advance(500);
  const live = mcpCalls
    .slice(before)
    .filter((c) => c.tool === "agy_status" && c.args?.detail === "live");
  expect(live.length).toBeGreaterThan(0);
});
