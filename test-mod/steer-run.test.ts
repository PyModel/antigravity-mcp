import { expect, test } from "claude-code/testing";
import { AGY_TOOL_NAMES, AGY_TOOL_RE, parseAgyToolName } from "../hooks/parser.js";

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
