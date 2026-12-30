import { afterEach, expect, it, vi } from "vitest";

const entry = "../pi/workspace.mjs";
const { registerWorkspace } = await import(entry);

afterEach(() => vi.unstubAllEnvs());

function setup() {
  vi.stubEnv("PI_OFFLINE", "0");
  vi.stubEnv("PI_AGY_MODELS", "test/primary,test/secondary");
  vi.stubEnv("AGY_ALLOWED_ROOTS", process.cwd());
  const commands = new Map();
  const sendMessage = vi.fn();
  registerWorkspace({
    registerTool: vi.fn(),
    registerCommand: (name: string, command: unknown) => commands.set(name, command),
    sendMessage,
    on: vi.fn(),
  });
  const prompts: string[] = [];
  const editor = vi.fn(async (_title: string, draft: string) => draft);
  const ctx = {
    cwd: process.cwd(),
    hasUI: true,
    isProjectTrusted: () => true,
    ui: {
      editor,
      confirm: async () => true,
      notify: vi.fn(),
      input: async () => undefined,
    },
    modelRegistry: {
      getAvailable: () => ["primary", "secondary"].map((id) => ({ provider: "test", id })),
      streamSimple(_: unknown, context: { messages: { content: string }[] }) {
        prompts.push(context.messages[0]!.content);
        return {
          result: async () => ({
            stopReason: "stop",
            content: [{ type: "text", text: "reply ".repeat(1500) }],
          }),
        };
      },
    },
  };
  const run = (brief: string) => commands.get("agy-design").handler(brief, ctx);
  return { run, prompts, editor, sendMessage, ctx };
}

it("reserves two complete intermediate replies and lets the user edit oversized inputs", async () => {
  const { run, prompts, editor, sendMessage, ctx } = setup();
  const large = "Design a contract. ".repeat(1350).trim();
  editor.mockResolvedValueOnce("Design a small contract.");
  await run(large);
  expect(editor.mock.calls[0]![1]).toBe(large);
  expect(prompts).toHaveLength(3);
  expect(prompts[0]).toContain("Design a small contract.");
  expect(prompts[2]).toContain("[excerpt]");
  expect(prompts[2]).toContain("design response:");
  expect(prompts[2]).toContain("challenge response:");
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(ctx.ui.notify).not.toHaveBeenCalled();
});

it("lets the user shorten their edited reply before the next request", async () => {
  const { run, prompts, editor, sendMessage } = setup();
  const oversized = "draft ".repeat(6000);
  editor.mockResolvedValueOnce(oversized).mockResolvedValueOnce("Revised draft");
  await run("A small plan");
  expect(editor.mock.calls[1]![1]).toContain(oversized);
  expect(prompts[1]).toContain("Revised draft");
  expect(sendMessage).toHaveBeenCalledOnce();
});

it("allows cancellation of an oversized brief before requesting a model", async () => {
  const { run, editor, prompts, sendMessage } = setup();
  editor.mockResolvedValueOnce("");
  await run("test ".repeat(5000));
  expect(prompts).toHaveLength(0);
  expect(sendMessage).not.toHaveBeenCalled();
});
