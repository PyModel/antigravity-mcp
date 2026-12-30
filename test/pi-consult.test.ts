import { it, expect, vi } from "vitest";
import { TOOLS_BY_NAME } from "../src/tools.js";
import { question, panel } from "../src/pi/panel.js";
import { trustedWorkspace } from "../src/pi/mcp-tools.js";
import { parse, resolve } from "node:path";

const modulePath = "../pi/dispatch.mjs";
const { registerDispatch } = await import(modulePath);

it("validates each nested operation with the server's current schema and scopes it to the connected server", async () => {
  const registerTool = vi.fn();
  registerDispatch({ registerTool });
  const tool = registerTool.mock.calls[0]![0];
  const executeTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
    expect(name).toMatch(/^mcp__antigravity__/);
    const spec = TOOLS_BY_NAME.get(name.split("__")[2]!);
    expect(spec, name).toBeDefined();
    if (name.endsWith("__follow_up")) {
      if (Object.hasOwn(args, "session_id")) expect(args).toHaveProperty("cwd", ctx.cwd);
      else expect(args).not.toHaveProperty("cwd");
    }
    expect(spec!.schema.parse(args)).toEqual(args);
    return { result: { content: [] }, isError: false };
  });
  const ctx = { executeTool, cwd: resolve("test"), isProjectTrusted: () => true };
  for (const action of tool.parameters.properties.action.enum)
    await tool.execute(
      "",
      { action, id: "test-123", text: "Check this" },
      undefined,
      undefined,
      ctx,
    );
  expect(executeTool).toHaveBeenCalledTimes(11);
  await expect(tool.execute("", { action: "stop" }, undefined, undefined, ctx)).rejects.toThrow(
    /ID/,
  );
  await expect(
    tool.execute("", { action: "start", text: "x" }, undefined, undefined, {
      ...ctx,
      isProjectTrusted: () => false,
    }),
  ).rejects.toThrow();
});

it("pins the directory to an explicit path within allowed roots", () => {
  const root = process.cwd();
  expect(trustedWorkspace(root, [root])).toBe(root);
  for (const bad of [".", resolve(".."), parse(root).root, resolve("package.json")])
    expect(() => trustedWorkspace(bad, [root])).toThrow();
});

it("runs independent consultations, reports partial failure and synthesizes once", async () => {
  const requests: string[] = [];
  const invoke = async (model: string, text: string) => {
    requests.push(text);
    if (model === "missing") throw Error("provider internal diagnostic");
    return "reply " + model;
  };
  const prompt = question("challenge", "plan");
  const result = await panel(
    ["one", "missing", "two"],
    prompt,
    invoke,
    new AbortController().signal,
  );
  expect(requests.slice(0, 3)).toEqual([prompt, prompt, prompt]);
  expect(requests[3]).toContain("reply two");
  expect(result).toContain("reply one");
  expect(result).toContain("missing");
  expect(result).not.toContain("diagnostic");
  expect(() => question("consult", "API_KEY=" + "a".repeat(38))).toThrow();
  const control = new AbortController();
  control.abort();
  await expect(panel(["one"], prompt, invoke, control.signal)).rejects.toThrow();
});
