#!/usr/bin/env node
// Offline ACP peer for the unit, CLI and Roam integration suites.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  appendFileSync,
  closeSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

const args = process.argv.slice(2);
assert.equal(args[0], "acp");
const flag = (name) => args[args.indexOf(name) + 1];
const home = flag("--gemini-dir");
assert.equal(
  JSON.parse(readFileSync(join(home, "antigravity-cli", "settings.json"))).toolPermission,
  "strict",
);
assert.equal(process.env.FAKE_SECRET, undefined);
const token = join(home, "antigravity-cli", "antigravity-oauth-token");
if (args.includes("--login")) {
  writeFileSync(join(home, "login-env.json"), JSON.stringify(process.env));
  if (existsSync(join(home, "no-link"))) {
    closeSync(1); // The output can close before the host sees the exit.
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.exit(1);
  }
  if (existsSync(join(home, "helper"))) {
    // A wrapper that leaves a helper behind, which holds the output open.
    const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: ["ignore", "inherit", "ignore"],
    });
    writeFileSync(join(home, "helper-pid"), String(helper.pid));
    process.stdout.write("https://accounts.example/auth?state=1\n", () => process.exit(0));
  }
  process.stdout.write(
    "Open this link:\n\n  https://accounts.example/auth?state=1\n\nThen paste the code:\n",
  );
  for await (const line of createInterface({ input: process.stdin })) {
    if (line !== "good-code") process.exit(1);
    writeFileSync(token, "fixture", { mode: 0o600 });
    process.exit(0);
  }
  process.exit(1);
}
const sessionId = "fixture";
let model = "gemini-4-neon";
let effort = "high";
const options = (...values) => values.map((value) => ({ name: value, value }));
const config = () => ({
  configOptions: [
    {
      type: "select",
      id: "model",
      currentValue: model,
      options: options("gemini-4-neon", "gpt-oss-120b-medium"),
    },
    { type: "select", id: "thought_level", currentValue: effort, options: options("low", "high") },
  ],
});
const print = (frame) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...frame }) + "\n");
const update = (update, session = sessionId) =>
  print({ method: "session/update", params: { sessionId: session, update } });
const message = (text, session) =>
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }, session);
const permission = (toolCall) =>
  print({
    id: 99,
    method: "session/request_permission",
    params: { sessionId, toolCall: { toolCallId: "local-call", ...toolCall } },
  });
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line);
  const reply = (result) => print({ id, result });
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentInfo: { name: "agy", version: "1.6.4" } });
  } else if (method === "session/new") {
    assert.equal(realpathSync(params.cwd), realpathSync(process.cwd()));
    assert.deepEqual(params.mcpServers, []);
    if (existsSync(join(home, "signed-out")) && !existsSync(token)) {
      print({ id, error: { code: -32000, message: "sensitive diagnostic" } });
      continue;
    }
    reply({
      sessionId,
      ...config(),
      models: {
        availableModels: ["gemini-4-neon-low", "gemini-4-neon-high", "gpt-oss-120b-medium"].map(
          (modelId) => ({ name: modelId, modelId }),
        ),
      },
    });
  } else if (method === "session/set_config_option") {
    if (params.configId === "model") model = params.value;
    else if (params.configId === "thought_level") effort = params.value;
    else throw new Error();
    reply(config());
  } else if (method === "session/prompt") {
    assert.equal(params.sessionId, sessionId);
    const prompt = params.prompt[0].text;
    if (prompt.includes("pi-hang")) {
      message("still waiting");
      continue;
    }
    if (prompt.includes("pi-foreign")) message("wrong", "foreign");
    else if (prompt.includes("pi-oversize")) message("a".repeat(8 * 1024 * 1024));
    else if (prompt.includes("pi-malformed")) process.stdout.write("not json\n");
    else if (prompt.includes("pi-crash")) process.exit(3);
    else if (prompt.includes("pi-error"))
      print({ id, error: { code: -32603, message: "sensitive diagnostic" } });
    else if (prompt.includes("pi-native"))
      permission({ name: "run_command", args: { command: "echo no" } });
    else if (prompt.includes("pi-invalid")) permission({ name: "mcp_pi_read", args: {} });
    else if (prompt.includes("pi-other"))
      permission({
        name: "call_mcp_tool",
        rawInput: { ServerName: "other", ToolName: "read", Arguments: { path: "doc" } },
      });
    else if (prompt.includes("pi-read")) {
      if (prompt.includes("pi-read-direct"))
        permission({ name: "mcp_pi_read", args: { path: "doc", toolSummary: "Read doc" } });
      else
        permission({
          name: "call_mcp_tool",
          rawInput: { ServerName: "pi", ToolName: "read", Arguments: { path: "doc" } },
        });
    } else {
      update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private thought" },
      });
      const exhausted = prompt.includes("pi-quota");
      const unavailable = prompt.includes("pi-capacity");
      if (prompt.includes("pi-mixed"))
        message(
          "\n⚠ API error (attempt 1): UNAVAILABLE (code 503): No capacity available for model model-high on the server\n",
        );
      if (exhausted)
        message(
          "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h.\n",
        );
      else if (unavailable)
        message(
          "\n⚠ API error (attempt 1): UNAVAILABLE (code 503): No capacity available for model model-high on the server\n\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
        );
      else if (prompt.includes("pi-echo")) message(prompt);
      else if (prompt.includes("pi-peer")) {
        // Another client could not confirm its shutdown while this one was answering.
        writeFileSync(join(home, "pi-shutdown-f6116ecb-f888-47f9-898e-fb1129814c20"), "");
        message("paid answer");
      } else if (prompt.includes("pi-config")) message(model + " " + effort);
      else if (prompt.includes("pi-split")) {
        message("ghp_");
        message("a".repeat(36));
      } else if (!prompt.includes("pi-empty")) {
        message("pi-");
        message("ok");
      }
      reply({
        stopReason: prompt.includes("pi-output-limit")
          ? "max_output_tokens"
          : prompt.includes("pi-cancel")
            ? "cancelled"
            : prompt.includes("pi-length")
              ? "max_tokens"
              : "end_turn",
        usage:
          (exhausted || unavailable) && !prompt.includes("quoted")
            ? undefined
            : {
                inputTokens: 32,
                outputTokens: 10,
                cachedReadTokens: 2,
                thoughtTokens: 3,
                totalTokens: 44,
              },
      });
    }
  } else {
    appendFileSync(join(home, "unexpected"), "unexpected rpc\n");
    process.exit(4);
  }
}
