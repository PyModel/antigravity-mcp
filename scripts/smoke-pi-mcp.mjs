// Run inside the temporary host install. Both hosts use this client for stdio servers.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";
// Exercise the pinned Roam plugin's file parser and code-mode result adapter without a live server.
import { parseMachineFile } from "./file-config.ts";
import { answerOf } from "./code-mode-tools.ts";

const [entry, cwd] = process.argv.slice(2);
const { registerWorkspace } = await import(join(dirname(entry), "../pi/workspace.mjs"));
const tools = new Map();
const events = new Map();
const commands = new Map();
const displayed = [];
process.env.PI_AGY_MODELS = "fixture/first,fixture/second";
process.env.PI_OFFLINE = "0";
registerWorkspace({
  sendMessage: (message) => displayed.push(message),
  registerTool: (t) => tools.set(t.name, t),
  on: (event, fn) => events.set(event, fn),
  registerCommand: (name, c) => commands.set(name, c),
});
assert(commands.has("agy-review"));
assert(commands.has("agy-panel"));
assert(tools.has("agy_work"));
let calls = 0;
const sessions = new Set();
const ctx = {
  cwd,
  hasUI: true,
  isProjectTrusted: () => true,
  ui: { confirm: async () => false, notify() {} },
  modelRegistry: {
    getAvailable: () => ["first", "second"].map((id) => ({ provider: "fixture", id })),
    streamSimple(_model, _context, { sessionId }) {
      assert.match(sessionId, /^[a-f0-9-]{36}$/);
      assert(!sessions.has(sessionId), "each provider request needs a fresh session");
      sessions.add(sessionId);
      calls++;
      return {
        result: async () => ({
          stopReason: "stop",
          content: [{ type: "text", text: "Opinion " + calls }],
        }),
      };
    },
  },
};
const invoke = (args) =>
  tools
    .get("agy_panel")
    .execute("test", args, undefined, undefined, ctx)
    .then((r) => r.content[0].text);
const ask = { action: "ask", text: "Evaluate the public API" };
await assert.rejects(invoke(ask), /approval/);
assert.equal(calls, 0);
ctx.ui.confirm = async () => true;
assert.match(await invoke(ask), /Opinion 3/);
assert.equal(calls, 3);
const job = await invoke({ ...ask, background: true });
await new Promise((resolve) => setImmediate(resolve));
assert.match(await invoke({ action: "check", id: job }), /Opinion 6/);

const design = commands.get("agy-design");
assert(design);
ctx.ui.editor = async (_, draft) => draft;
ctx.ui.input = async () => undefined;
ctx.ui.notify = (text) => assert.fail(text);
await design.handler("Draft a small contract", ctx);
assert.equal(calls, 9);
assert.equal(displayed[0].content, "Opinion 9");
ctx.ui.editor = async () => undefined;
await design.handler("Cancel after the first draft", ctx);
assert.equal(calls, 10);
assert.equal(displayed.length, 1);
events.get("session_shutdown")();
await assert.rejects(invoke({ action: "check", id: job }), /Unknown/);
const config = (host, ...flags) =>
  execFileSync(process.execPath, [entry, "pi-mcp-config", host, ...flags], { encoding: "utf8" });
for (const [args, agy, status] of [
  [[], process.env.AGY_PATH, 2],
  [["unknown"], process.env.AGY_PATH, 2],
  [["cli", "roam"], process.env.AGY_PATH, 2],
  [["roam"], join(cwd, "missing-agy"), 1],
  [["cli"], cwd, 1],
]) {
  const result = spawnSync(process.execPath, [entry, "pi-mcp-config", ...args], {
    env: { ...process.env, AGY_PATH: agy },
    encoding: "utf8",
  });
  assert.equal(result.status, status);
  assert.equal(result.stdout, "");
  assert(!result.stderr.includes(agy));
}
const cli = config("cli");
const roam = config("roam");
const cliServer = JSON.parse(cli).mcpServers.antigravity;
const expanded = JSON.parse(config("cli", "--workspace", cwd)).mcpServers.antigravity;
assert.deepEqual(expanded.args, [realpathSync(entry), "workspace", realpathSync(cwd)]);
const { exposure, toolExposure, ...server } = cliServer;
assert.equal(exposure, "deferred");
assert.deepEqual(toolExposure, { delegate: "direct", get_run: "direct" });
assert.deepEqual(JSON.parse(roam), { mcpServers: { antigravity: server } });
assert.deepEqual(server.env, { AGY_PATH: realpathSync(process.env.AGY_PATH) });
assert.equal(server.command, process.execPath);
assert.deepEqual(server.args, [realpathSync(entry)]);
const { servers, problems } = parseMachineFile(roam);
assert.deepEqual(problems, []);
assert.equal(servers.length, 1);
const [{ name, transport, timeoutMs }] = servers;
assert.equal(name, "antigravity");
assert.equal(transport.kind, "stdio");
assert.equal(timeoutMs, 3_660_000);
const project = new McpClient({ name: "pi-workspace", version: "1", requestTimeoutMs: 15000 });
try {
  await project.connect(new StdioTransport({ ...transport, args: expanded.args, cwd }));
  const inventory = await project.listTools();
  assert(inventory.some((t) => t.name === "project_notes"));
  const health = await project.callTool("project_notes", { action: "health" });
  assert.match(JSON.stringify(health), /128 notes/);
} finally {
  await project.close();
}
writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "mcp.json"), cli);
const client = new McpClient({ name: "pi-host-smoke", version: "1", requestTimeoutMs: 15000 });
async function call(name, args) {
  const reply = await client.callTool(name, args);
  const result = await answerOf("antigravity", name, reply);
  assert(!result.isError, JSON.stringify(result.output));
  return result.structuredOutput;
}
try {
  await client.connect(new StdioTransport({ ...transport, cwd }));
  const tools = await client.listTools();
  for (const name of [...Object.keys(toolExposure), "agy_status", "cancel_run"])
    assert(tools.some((tool) => tool.name === name));
  const task = { prompt: "pi-background", cwd, background: true, idempotency_key: "pi-smoke" };
  const started = await call("delegate", task);
  const { run_id, state } = started.structuredContent;
  assert.match(run_id, /^run_/);
  assert(["queued", "running"].includes(state));
  const finished = await call("get_run", { run_id, wait_sec: 10 });
  assert.equal(finished.structuredContent.state, "completed");
  assert.match(finished.structuredContent.record_text, /echo: .*pi-background/);
  const replay = await call("delegate", task);
  assert.equal(replay.structuredContent.run_id, run_id);
  assert.equal(replay.structuredContent.state, "completed");
  const summary = await call("get_run", { run_id, include_output: false });
  assert.equal(summary.structuredContent.state, "completed");
  assert(!JSON.stringify(summary).includes("echo:"));
  console.log("Pi MCP client dispatched, fetched and replayed a background run.");
} finally {
  await client.close();
}
