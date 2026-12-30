import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const source = "../pi/session.mjs";
const { registerSession } = await import(source);

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "pi-accounting-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PI_AGY_SESSION", "1");
  vi.stubEnv("PI_AGY_LEDGER", undefined);
  vi.stubEnv("PI_AGY_RATES", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const message = {
  role: "assistant",
  provider: "local",
  model: "sample",
  content: [{ type: "text", text: "never persist this" }],
  usage: {
    input: 5000,
    output: 2000,
    cacheRead: 1000,
    cacheWrite: 500,
    reasoning: 200,
    totalTokens: 8500,
    cost: { total: 0.01 },
  },
};
const tool = {
  role: "toolResult",
  toolName: "bash",
  content: [{ type: "text", text: "abc\n".repeat(600) }],
};
const event = { message, toolResults: [] };

function host() {
  const hooks = new Map();
  const pi = {
    on: (name: string, action: unknown) => hooks.set(name, action),
    registerCommand: vi.fn(),
    registerToolRenderer: vi.fn(),
    setThinkingLevel: vi.fn(),
    getThinkingLevel: () => "low",
  };
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: { select: vi.fn(), notify: vi.fn(), setStatus: vi.fn() },
    getContextUsage: () => ({ percent: 45 }),
    sessionManager: {
      getEntries: () => [{ type: "message", timestamp: new Date().toISOString(), message }],
    },
  };
  registerSession(pi);
  return {
    pi,
    ctx,
    emit: (name: string, data: unknown = {}) => hooks.get(name)?.(data, ctx),
    command: (args = "") => pi.registerCommand.mock.calls[0][1].handler(args, ctx),
    renderer: () => pi.registerToolRenderer.mock.calls[0][0],
  };
}

it("registers nothing until opted in", () => {
  vi.stubEnv("PI_AGY_SESSION", undefined);
  const { pi } = host();
  expect(pi.on).toBeDefined();
  expect(pi.registerCommand).not.toHaveBeenCalled();
  expect(pi.registerToolRenderer).not.toHaveBeenCalled();
});

it("shows session history, context size and optional price comparison without writing files", async () => {
  vi.stubEnv("PI_AGY_RATES", "1,5,0.1,1");
  const { emit, ctx, command } = host();
  emit("session_start");
  expect(ctx.ui.setStatus).toHaveBeenCalledWith(
    "0-agy",
    expect.stringContaining("8500 tokens · 45% context"),
  );
  ctx.ui.select.mockResolvedValueOnce("report").mockResolvedValueOnce("all");
  await command();
  expect(ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining(
      "local/sample · 1 calls · 8500 tokens (1000 cached, 200 reasoning) · $0.0100 · $0.0156 equivalent",
    ),
  );
  expect(readdirSync(home)).toEqual([]);
});

it("records usage across sessions without text or raw requests and filters reports", async () => {
  vi.stubEnv("PI_AGY_LEDGER", "1");
  const { emit } = host();
  await emit("turn_end", { message, toolResults: [{ ...tool, usage: message.usage }] });
  const dir = join(home, ".pi", "agy-usage");
  const stored = readFileSync(join(dir, readdirSync(dir)[0]), "utf8");
  expect(stored).not.toContain("never persist this");
  expect(
    stored
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([
    { model: "local/sample", tokens: 8500, usd: 0.01 },
    { model: "Other", tokens: 8500, usd: 0.01 },
  ]);
  const resumed = host();
  await resumed.command("report week sample");
  expect(resumed.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("Total · 1 calls · 8500 tokens"),
  );
  await resumed.command("report all");
  expect(resumed.ctx.ui.notify).toHaveBeenCalledWith(
    expect.stringContaining("Total · 2 calls · 17000 tokens"),
  );
  await resumed.command("report month other");
  expect(resumed.ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("No matching usage"));
});

it("refuses linked accounting directories and warns once", async () => {
  vi.stubEnv("PI_AGY_LEDGER", "1");
  const other = join(home, "personal");
  writeFileSync(other, "original");
  symlinkSync(other, join(home, ".pi"));
  const { ctx, emit } = host();
  await emit("turn_end", event);
  await emit("turn_end", event);
  expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
  expect(readFileSync(other, "utf8")).toBe("original");
});

it("warns on consecutive matching calls while retaining structured results and resetting on user input", () => {
  const { emit } = host();
  const call = { ...tool, input: { a: { key: 2, extra: 3 } }, structuredContent: { ok: true } };
  expect(emit("tool_result", call)).toBeUndefined();
  expect(emit("tool_result", { ...call, parentToolCallId: "outer" })).toBeUndefined();
  expect(emit("tool_result", { ...call, input: { a: { extra: 3, key: 2 } } })).toBeUndefined();
  const patch = emit("tool_result", call);
  expect(patch.structuredContent).toEqual(call.structuredContent);
  expect(patch.content[0]).toEqual(call.content[0]);
  expect(patch.content.at(-1).text).toContain("3 times");
  emit("message_start", { message: { role: "user" } });
  expect(emit("tool_result", call)).toBeUndefined();
  expect(emit("tool_result", call)).toBeUndefined();
  expect(emit("tool_result", { ...call, toolName: "ls" })).toBeUndefined();
});

it("preserves transcript, reads and errors while projecting duplicated shell text", async () => {
  const { command, emit } = host();
  const failed = { ...tool, isError: true };
  const read = { ...tool, toolName: "read" };
  const messages = [tool, failed, read, tool];
  const projected = emit("context", { messages }).messages;
  expect(projected[0].content[0].text).toContain("Identical output");
  expect(projected[1]).toBe(failed);
  expect(projected[2]).toBe(read);
  expect(projected[3].content[0].text).toContain("599 identical lines");
  expect(messages[0].content[0].text).toBe("abc\n".repeat(600));
  await command("compact");
  expect(emit("context", { messages })).toBeUndefined();
});

it("only folds earlier tool images after explicit opt-in", async () => {
  const { command, emit } = host();
  const img = { type: "image", data: "b64", mimeType: "image/jpeg" };
  const snap = { ...tool, toolName: "snapshot", content: [img, img] };
  const messages = [snap, { ...snap, role: "user" }, { ...snap, toolName: "read" }, snap];
  expect(emit("context", { messages })).toBeUndefined();
  await command("images");
  const projected = emit("context", { messages }).messages;
  expect(projected[0].content[0].type).toBe("text");
  expect(projected.slice(1)).toEqual(messages.slice(1));
  expect(messages[0].content[0]).toBe(img);
});

it("keeps errors and expanded output with the native renderer", async () => {
  const { renderer, command } = host();
  const original = { render: () => ["1", "2", "3", "4", "5", "6"], invalidate: vi.fn() };
  const next = () => ({ renderResult: () => original });
  const resolved = renderer()("bash", next);
  const draw = (expanded: boolean, isError: boolean) =>
    resolved.renderResult(tool, { expanded }, { fg: (_: string, s: string) => s }, { isError });
  expect(draw(false, false).render(40)).toEqual(["1", "2", "… 3 more", "6"]);
  expect(draw(false, true)).toBe(original);
  expect(draw(true, false)).toBe(original);
  await command("cards");
  expect(draw(false, false)).toBe(original);
});

it("supports direct thinking controls and cancelled dialogs", async () => {
  const { pi, command, ctx } = host();
  await command();
  await command("think unsupported");
  expect(pi.setThinkingLevel).not.toHaveBeenCalled();
  await command("think medium");
  expect(pi.setThinkingLevel).toHaveBeenCalledWith("medium");
  expect(ctx.ui.notify).toHaveBeenCalledWith("Thinking effort: low");
});

it("changes compatible reasoning only when selected, preserving Pi's original payload", async () => {
  const { command, emit, ctx } = host();
  const model = {
    id: "glm-5.3",
    api: "openai-completions",
    compat: { thinkingFormat: "zai" },
    reasoning: true,
    thinkingLevelMap: { low: "low" },
  };
  const payload = {
    model: model.id,
    messages: [{ role: "user", content: "brief prompt" }],
    thinking: { type: "enabled", clear_thinking: false },
    reasoning_effort: "high",
  };
  Object.assign(ctx, { model });
  expect(emit("before_provider_request", { payload })).toBeUndefined();
  await command("adaptive");
  const effort = (content: unknown) =>
    emit("before_provider_request", {
      payload: { ...payload, messages: [{ role: "user", content }] },
    })?.reasoning_effort;
  const short = { type: "text", text: "brief prompt" };
  expect(effort([short])).toBe("low");
  expect(effort([short, short])).toBe("low");
  expect(
    effort([short, { type: "image_url", image_url: { url: "data:image/png;base64,a" } }]),
  ).toBeUndefined();
  expect(effort([short, { type: "text", text: "x".repeat(70) }])).toBeUndefined();
  await command("clear");
  expect(emit("before_provider_request", { payload })).toEqual({
    ...payload,
    thinking: { type: "enabled", clear_thinking: true },
    reasoning_effort: "low",
  });
  expect(payload.thinking.clear_thinking).toBe(false);
  expect(payload.reasoning_effort).toBe("high");
  expect(
    emit("before_provider_request", { payload: { ...payload, model: "other" } }),
  ).toBeUndefined();
  const legacy = { ...model, id: "glm-5.2" };
  Object.assign(ctx, { model: legacy });
  const lowered = emit("before_provider_request", { payload: { ...payload, model: legacy.id } });
  expect(lowered.thinking.type).toBe("disabled");
  expect(lowered.reasoning_effort).toBeUndefined();
  Object.assign(ctx, { model: { ...model, api: "antigravity" } });
  expect(emit("before_provider_request", { payload })).toBeUndefined();
});

it("respects the effort field serialized by the provider on short text-block prompts", async () => {
  const { command, emit, ctx } = host();
  const model = {
    id: "custom",
    api: "openai-completions",
    compat: { thinkingFormat: "zai", supportsReasoningEffort: false },
    reasoning: true,
    thinkingLevelMap: { low: "low" },
  };
  Object.assign(ctx, { model });
  const payload = {
    model: model.id,
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    thinking: { type: "enabled", clear_thinking: false },
  };
  const request = (effort?: string) => {
    const input = effort ? { ...payload, reasoning_effort: effort } : payload;
    return emit("before_provider_request", { payload: input }) ?? input;
  };
  await command("adaptive");
  expect(request()).toEqual(payload);
  expect(request("high").reasoning_effort).toBe("high");
  model.compat.supportsReasoningEffort = true;
  expect(request()).toEqual(payload);
  for (const effort of ["minimal", "low", "none", "custom"]) {
    expect(request(effort).reasoning_effort).toBe(effort);
  }
  for (const effort of ["medium", "high", "xhigh", "max"]) {
    expect(request(effort).reasoning_effort).toBe("low");
  }
  model.compat.supportsReasoningEffort = false;
  await command("clear");
  expect(request()).toEqual({
    ...payload,
    thinking: { type: "enabled", clear_thinking: true },
  });
  expect(payload.thinking.clear_thinking).toBe(false);
});

it("preserves system instructions when opting into budget guidance", async () => {
  const { command, emit, ctx } = host();
  const input = { systemPrompt: "Always ask before writing." };
  Object.assign(ctx, { model: { reasoning: true } });
  expect(emit("before_agent_start", input)).toBeUndefined();
  await command("budget");
  expect(emit("before_agent_start", input).systemPrompt).toMatch(
    /^Always ask before writing\.\n\nKeep/,
  );
});

it("never sends history to another configured route without confirmation", async () => {
  const { command, pi, ctx } = host();
  const target = { id: "local", provider: "alternate", baseUrl: "https://example.org/api" };
  const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const setModel = vi.fn().mockResolvedValue(true);
  Object.assign(pi, { setModel });
  Object.assign(ctx.ui, { confirm });
  Object.assign(ctx, {
    model: { id: "local", provider: "initial" },
    modelRegistry: { getAvailable: () => [target] },
  });
  await command("route alternate");
  expect(setModel).not.toHaveBeenCalled();
  await command("route alternate");
  expect(setModel).toHaveBeenCalledWith(target);
});

it("keeps native image display for text-only models while masking tool history on request", async () => {
  const { command, emit, ctx } = host();
  Object.assign(ctx, { model: { input: ["text"] } });
  const image = { type: "image", data: "b64", mimeType: "image/png" };
  const messages = [{ ...tool, content: [image] }];
  expect(emit("context", { messages })).toBeUndefined();
  await command("images");
  expect(emit("context", { messages }).messages[0].content[0].type).toBe("text");
  expect(messages[0].content).toEqual([image]);
});

it("compares catalog and estimated spend on a shared scale, including zero usage", async () => {
  vi.stubEnv("PI_AGY_RATES", "1,5,0.1,1");
  const { command, ctx } = host();
  await command("report all");
  const report = ctx.ui.notify.mock.calls[0][0];
  expect(report).toContain("Catalog  " + "▰".repeat(10) + "▱".repeat(6) + " $0.0100");
  expect(report).toContain("Estimate " + "▰".repeat(16) + " $0.0156");
  vi.stubEnv("PI_AGY_RATES", "0,0,0,0");
  await command("report today");
  expect(ctx.ui.notify.mock.calls[1][0]).toContain("Estimate " + "▱".repeat(16) + " $0.0000");
});

it("switches presets without hiding inline pixels in the terminal or changing separate controls", async () => {
  const { renderer, command, emit, ctx } = host();
  const capture = {
    ...tool,
    toolName: "screen",
    content: [{ type: "image", mimeType: "image/png", data: "qg==" }],
  };
  const messages = [capture, capture];
  const preview = { render: () => ["1", "2", "3", "4", "5"], invalidate: vi.fn() };
  const toolView = renderer()("screen", () => ({ renderResult: () => preview }));
  ctx.ui.select.mockResolvedValueOnce("preset").mockResolvedValueOnce("lean");
  await command("loops");
  await command();
  expect(emit("context", { messages }).messages[0].content[0].type).toBe("text");
  expect(toolView.renderResult(capture, {}, {}, {})).toBe(preview);
  expect(messages[0].content[0].data).toBe("qg==");
  await command("preset exact");
  expect(emit("context", { messages: [...messages, tool, tool] })).toBeUndefined();
  expect(toolView.renderResult(tool, {}, {}, {})).toBe(preview);
  await command("status");
  expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("loops off"));
  await command("preset balanced");
  expect(emit("context", { messages })).toBeUndefined();
  expect(emit("context", { messages: [tool, tool] })).toBeDefined();
});
