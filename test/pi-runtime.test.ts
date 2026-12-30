import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import * as ai from "@earendil-works/pi-ai";
import { existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createProvider, discoverModels } from "../src/pi/runtime.js";

let home: string;
const fixture = resolve("test/fixtures/fake-acp.mjs");
const tool: ai.Tool = {
  name: "read",
  description: "Read a file",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
};
const model: ai.Model<ai.Api> = {
  id: "gemini-4-neon",
  api: "antigravity",
  provider: "antigravity",
  name: "Example",
  baseUrl: "agy://local",
  input: ["text"],
  reasoning: true,
  contextWindow: 32768,
  maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const user = (content: string): ai.UserMessage => ({ role: "user", timestamp: 1, content });
const run = (text: string, options?: ai.SimpleStreamOptions, tools: ai.Tool[] = [tool]) =>
  createProvider(ai).streamSimple(
    model,
    ai.normalizeContext({ messages: [user(text)], tools }),
    options,
  );

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pi-provider-"));
  vi.stubEnv("AGY_PI_HOME", home);
  vi.stubEnv("AGY_PATH", fixture);
  vi.stubEnv("FAKE_SECRET", "do-not-forward");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Pi through a real stdio process", () => {
  it("publishes a refreshed inventory through the host and keeps it on failure", async () => {
    const provider = createProvider(ai);
    let update: (() => void) | undefined;
    const ctx: ai.RefreshModelsContext = {
      allowNetwork: true,
      force: true,
      signal: new AbortController().signal,
      publish: async (entry) => {
        update = entry.update;
        return true;
      },
    };
    await provider.refreshModels!({ ...ctx, allowNetwork: false });
    await provider.refreshModels!({ ...ctx, force: false });
    await provider.refreshModels!({ ...ctx, force: undefined });
    vi.stubEnv("PI_OFFLINE", "1");
    await provider.refreshModels!(ctx);
    expect(update).toBeUndefined();
    vi.stubEnv("PI_OFFLINE", "0");
    await provider.refreshModels!(ctx);
    expect(provider.getModels()).toHaveLength(0);
    update!();
    expect(provider.getModels().map((m) => m.id)).toEqual(["gemini-4-neon", "gpt-oss-120b-medium"]);
    vi.stubEnv("AGY_PATH", join(home, "missing"));
    await expect(provider.refreshModels!(ctx)).rejects.toThrow(/AGY_PATH/);
    expect(provider.getModels()).toHaveLength(2);
  });
  it("runs a selected model and effort with balanced events and reported usage", async () => {
    const events = run("pi-config", { reasoning: "low" });
    const types = [];
    for await (const e of events) types.push(e.type);
    expect(types).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
    expect(await events.result()).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "gemini-4-neon low" }],
      usage: { input: 32, output: 10, cacheRead: 2, totalTokens: 44, reasoning: 3 },
    });
  });
  it("sends prior tool calls and results without hidden thoughts or result details", async () => {
    const history: ai.Message[] = [
      user("previous"),
      {
        ...(await run("pi-smoke").result()),
        stopReason: "toolUse",
        content: [
          { type: "thinking", thinking: "private thought" },
          { type: "text", text: "previous answer" },
          { type: "toolCall", id: "old", name: "read", arguments: { path: "notes.txt" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "old",
        toolName: "read",
        isError: true,
        timestamp: 2,
        content: [{ type: "text", text: "previous error" }],
        details: { local: "internal details" },
      },
      user("pi-echo"),
    ];
    const context = ai.normalizeContext({
      systemPrompt: "current instructions",
      messages: history,
    });
    const result = await createProvider(ai).streamSimple(model, context).result();
    expect(result.stopReason).toBe("stop");
    expect(result.content).toHaveLength(1);
    const echo = result.content[0];
    if (echo?.type !== "text") throw new Error("Expected the ACP prompt echo");
    // System instructions reach agy through agent.md, separate from the conversation JSON.
    expect(echo.text).not.toMatch(/private thought|internal details|current instructions/);
    const historyJson = echo.text.slice(echo.text.indexOf("\n") + 1);
    expect(JSON.parse(historyJson)).toEqual([
      { role: "user", content: [{ type: "text", text: "previous" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "previous answer" },
          { type: "toolCall", id: "old", name: "read", arguments: { path: "notes.txt" } },
        ],
      },
      {
        role: "toolResult",
        toolCallId: "old",
        toolName: "read",
        isError: true,
        content: [{ type: "text", text: "previous error" }],
      },
      { role: "user", content: [{ type: "text", text: "pi-echo" }] },
    ]);
  });
  it.each(["pi-read", "pi-read-direct"])(
    "refuses %s even when Pi offers that tool",
    async (text) => {
      const events = run(text);
      const types = [];
      for await (const event of events) types.push(event.type);
      expect(types).toEqual(["error"]);
      expect(await events.result()).toMatchObject({
        stopReason: "error",
        content: [],
        errorMessage: expect.stringContaining("MCP"),
      });
      expect(existsSync(join(home, "unexpected"))).toBe(false);
    },
  );
  it("does not serve as the continuation of another agent's tool loop", async () => {
    const ctx = ai.normalizeContext({
      messages: [
        user("pi-smoke"),
        {
          role: "toolResult",
          toolCallId: "a",
          toolName: "read",
          isError: false,
          timestamp: 1,
          content: [{ type: "text", text: "private result" }],
        },
      ],
    });
    const result = await createProvider(ai).streamSimple(model, ctx).result();
    expect(result.stopReason).toBe("error");
    expect(existsSync(join(home, "antigravity-cli"))).toBe(false);
  });
  it("sends the same prompt whatever tools Pi offers", async () => {
    const removed = ai.normalizeContext({
      tools: [tool],
      messages: [
        { role: "system", timestamp: 1, content: "", toolsRemoved: [{ name: "read" }] },
        user("pi-echo"),
      ],
    });
    const results = await Promise.all([
      run("pi-echo", {}, []).result(),
      run("pi-echo").result(),
      run("pi-echo", { toolChoice: "none" }).result(),
      createProvider(ai).streamSimple(model, removed).result(),
    ]);
    const [plain] = results;
    expect(JSON.stringify(plain.content)).toContain("pi-echo");
    for (const result of results)
      expect(result).toMatchObject({ stopReason: "stop", content: plain.content });
  });
  it("redacts across frames and reports length without inventing a complete response", async () => {
    expect((await run("pi-split").result()).content).toEqual([
      { type: "text", text: "[redacted github token]" },
    ]);
    expect((await run("pi-quota quoted").result()).stopReason).toBe("stop");
    expect((await run("pi-output-limit").result()).stopReason).toBe("length");
    expect((await run("pi-length").result()).stopReason).toBe("length");
  });
  it.each([
    "pi-mixed pi-quota",
    "pi-quota",
    "pi-capacity",
    "pi-empty",
    "pi-error",
    "pi-malformed",
    "pi-crash",
    "pi-foreign",
    "pi-cancel",
    "pi-native",
    "pi-other",
    "pi-invalid",
    "pi-oversize",
  ])("fails closed for %s", async (text) => {
    const events = run(text);
    const types = [];
    for await (const event of events) types.push(event.type);
    expect(types).toEqual(["error"]);
    const result = await events.result();
    expect(result).toMatchObject({ stopReason: "error", content: [] });
    expect(ai.isRetryableAssistantError(result)).toBe(false);
    expect(result.errorMessage).not.toMatch(/sensitive diagnostic|private thought|file-contents/);
    // A process that ended by itself is a confirmed shutdown: the login stays usable.
    expect(result.errorMessage).not.toMatch(/shutdown/i);
    expect(readdirSync(home).filter((name) => name.startsWith("pi-shutdown-"))).toEqual([]);
  });
  it("delivers a finished answer when another client's shutdown failed meanwhile", async () => {
    expect(await run("pi-peer").result()).toMatchObject({
      stopReason: "stop",
      content: [{ type: "text", text: "paid answer" }],
    });
    // The next turn is blocked, before agy starts.
    expect((await run("pi-smoke").result()).errorMessage).toMatch(/shutdown/);
  });
  it("bounds latency, distinguishes cancellation and closes the session", async () => {
    const ctrl = new AbortController();
    const pending = run("pi-hang", { signal: ctrl.signal });
    ctrl.abort();
    expect((await pending.result()).stopReason).toBe("aborted");
    const result = await run("pi-hang", { timeoutMs: 300 }).result();
    expect(result).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("deadline"),
    });
    expect(ai.isRetryableAssistantError(result)).toBe(false);
    await expect(discoverModels(ctrl.signal)).rejects.toThrow();
  });
  it("keeps simultaneous prompts and model choices separate", async () => {
    const provider = createProvider(ai, await discoverModels());
    const results = await Promise.all(
      provider
        .getModels()
        .map((m) =>
          provider.stream(m, ai.normalizeContext({ messages: [user("pi-config")] })).result(),
        ),
    );
    expect(results.map((r) => r.content[0])).toEqual([
      { type: "text", text: "gemini-4-neon high" },
      { type: "text", text: "gpt-oss-120b-medium high" },
    ]);
  });
  it("passes only the inspected payload, and rejects an invalid replacement", async () => {
    const replaced = await run("pi-empty", { onPayload: () => ({ text: "pi-smoke" }) }).result();
    expect(replaced.stopReason).toBe("stop");
    expect((await run("pi-smoke", { onPayload: () => null }).result()).stopReason).toBe("error");
  });
});
it("rejects oversized or sensitive requests before starting a process", async () => {
  expect((await run("😀".repeat(46000)).result()).errorMessage).toMatch(/compact/);
  expect((await run("ghp_" + "a".repeat(36)).result()).errorMessage).toMatch(/credential/);
  expect(existsSync(join(home, "antigravity-cli"))).toBe(false);
});
it("cancels a blocked Pi payload hook without opening a session", async () => {
  const controller = new AbortController();
  const pending = run("pi-smoke", {
    signal: controller.signal,
    onPayload: () => new Promise(() => {}),
  });
  controller.abort();
  expect((await pending.result()).stopReason).toBe("aborted");
  expect(existsSync(join(home, "antigravity-cli"))).toBe(false);
});

it("checks nested historical tool arguments before JSON escaping or payload hooks", async () => {
  const onPayload = vi.fn();
  const command = 'PASSWORD="' + "example value" + '"';
  const messages: ai.Message[] = [
    user("first"),
    {
      role: "assistant",
      timestamp: 1,
      api: model.api,
      model: model.id,
      provider: model.provider,
      stopReason: "toolUse",
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { ...model.cost, total: 0 },
      },
      content: [
        { type: "toolCall", id: "old", name: "batch", arguments: { steps: [{ command }] } },
      ],
    },
    {
      role: "toolResult",
      timestamp: 1,
      toolCallId: "old",
      toolName: "batch",
      isError: false,
      content: [{ type: "text", text: "ok" }],
    },
    user("pi-smoke"),
  ];
  const result = await createProvider(ai)
    .streamSimple(model, ai.normalizeContext({ messages }), { onPayload })
    .result();
  expect(result.errorMessage).toMatch(/credential/);
  expect(result.errorMessage).not.toContain(command);
  expect(onPayload).not.toHaveBeenCalled();
  expect(existsSync(join(home, "antigravity-cli"))).toBe(false);
});
