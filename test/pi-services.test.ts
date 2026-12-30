import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { registerServices } from "../src/pi/services.js";

type Tool = Parameters<Parameters<typeof registerServices>[0]["registerTool"]>[0];
const fetcher = vi.fn<typeof fetch>();
const confirm = vi.fn<() => Promise<boolean>>();
const ctx = { hasUI: true, ui: { confirm } };

function registry() {
  const tools = new Map<string, Tool>();
  registerServices({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  });
  return tools;
}

function call(
  service: string,
  args: Record<string, unknown>,
  context: Parameters<Tool["execute"]>[4] = ctx,
) {
  return registry()
    .get("agy_" + service)!
    .execute("call", args, undefined, undefined, context);
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetcher);
  vi.stubEnv("PI_OFFLINE", "0");
  vi.stubEnv("AGY_PI_SEARCH_TOKEN", "");
  vi.stubEnv("AGY_PI_TASKS_TOKEN", "dummy-task-token");
  vi.stubEnv("AGY_PI_CHAT_TOKEN", "dummy-chat-token");
  vi.stubEnv("AGY_PI_SUPPORT_TOKEN", "dummy-desk-token");
  vi.stubEnv("AGY_PI_SUPPORT_TENANT", "example");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

test("only registers explicitly configured services, with no requests on load", () => {
  vi.stubEnv("AGY_PI_TASKS_TOKEN", "");
  vi.stubEnv("AGY_PI_SUPPORT_TENANT", "foo.example");
  expect([...registry().keys()]).toEqual(["agy_chat"]);
  vi.stubEnv("PI_OFFLINE", "1");
  expect(registry().size).toBe(0);
  expect(fetcher).not.toHaveBeenCalled();
});

test("sends a scoped token and encoded filters to each remote", async () => {
  fetcher
    .mockResolvedValueOnce(
      Response.json({ data: [{ name: "summary" }], next_page: { offset: "k" } }),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        messages: [{ text: "dummy-chat-token" }],
        response_metadata: { next_cursor: "after" },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({ comments: [{ public: false, body: "work in progress" }] }),
    );
  const tasks = await call("tasks", { action: "list", project: "42", cursor: "a&b" });
  expect(tasks.content[0].text).toContain("summary");
  expect(tasks.content[0].text).toContain("offset");
  const thread = await call("chat", { action: "thread", channel: "C10", ts: "110.001" });
  expect(thread.content[0].text).toContain("after");
  expect(thread.content[0].text).not.toContain("dummy-chat-token");
  const comments = await call("support", {
    action: "discussion",
    id: "https://example.zendesk.com/agent/tickets/134",
  });
  expect(comments.content[0].text).toContain('"public":false');
  expect(
    fetcher.mock.calls.map(([url, options]) => [String(url).split("?")[0], options?.headers]),
  ).toEqual([
    [
      "https://app.asana.com/api/1.0/projects/42/tasks",
      expect.objectContaining({ Authorization: "Bearer dummy-task-token" }),
    ],
    [
      "https://slack.com/api/conversations.replies",
      expect.objectContaining({ Authorization: "Bearer dummy-chat-token" }),
    ],
    [
      "https://example.zendesk.com/api/v2/tickets/134/comments.json",
      expect.objectContaining({ Authorization: "Bearer dummy-desk-token" }),
    ],
  ]);
  expect(fetcher.mock.calls[0][0]).toContain("offset=a%26b");
  expect(confirm).not.toHaveBeenCalled();
});

test("failed requests do not echo remote errors and never retry writes", async () => {
  confirm.mockResolvedValue(true);
  fetcher.mockResolvedValue(Response.json({ ok: false, error: "private contents" }));
  await expect(call("chat", { action: "remove", ts: "181.01", channel: "C1" })).rejects.toThrow(
    "Check the remote state",
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith(
    "https://slack.com/api/chat.delete",
    expect.objectContaining({ redirect: "error" }),
  );
});

test("rejects missing approval, declines, malformed IDs and unsafe previews before I/O", async () => {
  const edit = { action: "update", id: "12", done: false };
  await expect(call("tasks", edit, { hasUI: false })).rejects.toThrow(/interactive/);
  confirm.mockResolvedValue(false);
  await expect(call("tasks", edit)).rejects.toThrow(/declined/);
  await expect(
    call("support", { action: "case", id: "https://other.zendesk.com/agent/tickets/12" }),
  ).rejects.toThrow(/Invalid/);
  await expect(
    call("chat", { action: "send", channel: "C5", text: "hidden\u202e" }),
  ).rejects.toThrow(/safely/);
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(fetcher).not.toHaveBeenCalled();
});

test("approval shows the target and preserves internal note visibility", async () => {
  confirm.mockResolvedValue(true);
  fetcher.mockResolvedValue(Response.json({ ticket: { id: 57 } }));
  await call("support", { action: "note", id: "57", text: "pending fix" });
  expect(confirm).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringContaining("tickets/57.json"),
    expect.anything(),
  );
  expect(fetcher).toHaveBeenCalledWith(
    "https://example.zendesk.com/api/v2/tickets/57.json",
    expect.objectContaining({
      method: "PUT",
      body: JSON.stringify({ ticket: { comment: { body: "pending fix", public: false } } }),
    }),
  );
});

test("unsupported file hosts receive no request", async () => {
  confirm.mockResolvedValue(true);
  fetcher.mockResolvedValue(
    Response.json({ ok: true, file: { url_private_download: "https://unrelated.example/file" } }),
  );
  await expect(call("chat", { action: "download", file: "F1" })).rejects.toThrow(/Request failed/);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("a cancelled call sends no request", async () => {
  const signal = AbortSignal.abort();
  const tool = registry().get("agy_tasks")!;
  await expect(tool.execute("call", { action: "task", id: "1" }, signal)).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});

test("uploads require a user-selected file and confirmation for the exact destination", async () => {
  await expect(call("chat", { action: "upload", channel: "C2" })).rejects.toThrow(/local Pi/);
  const input = vi.fn().mockResolvedValue(new URL(import.meta.url).pathname);
  const ui = { input, confirm };
  confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(call("tasks", { action: "upload", id: "123" }, { hasUI: true, ui })).rejects.toThrow(
    /declined/,
  );
  expect(fetcher).not.toHaveBeenCalled();
  fetcher.mockResolvedValue(Response.json({ data: { gid: "22" } }));
  await call("tasks", { action: "upload", id: "123" }, { hasUI: true, ui });
  expect(confirm).toHaveBeenCalledWith(
    expect.any(String),
    expect.stringContaining("pi-services.test.ts"),
    expect.anything(),
  );
  const form = fetcher.mock.calls[0][1]?.body as FormData;
  expect(form.get("parent")).toBe("123");
  expect((form.get("file") as File).name).toBe("pi-services.test.ts");
});

test("upload tokens stay on API requests, and redirects are disabled", async () => {
  const input = vi.fn().mockResolvedValue(new URL(import.meta.url).pathname);
  confirm.mockResolvedValue(true);
  fetcher
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        upload_url: "https://files.slack.com/upload/v1/key",
        file_id: "F1",
      }),
    )
    .mockResolvedValueOnce(new Response("OK"))
    .mockResolvedValueOnce(Response.json({ ok: true, files: [{ id: "F1" }] }));
  await call(
    "chat",
    { action: "upload", channel: "C2", ts: "120.04", text: "file" },
    { hasUI: true, ui: { input, confirm } },
  );
  expect(fetcher.mock.calls[1][1]?.headers).toBeUndefined();
  expect(fetcher.mock.calls.every(([, opts]) => opts?.redirect === "error")).toBe(true);
  const completion = fetcher.mock.calls[2][1]?.body as URLSearchParams;
  expect(completion.get("thread_ts")).toBe("120.04");
  expect(completion.get("channel_id")).toBe("C2");
  expect(completion.get("initial_comment")).toBe("file");
});

test("enforces the upload size before any request", async () => {
  const { mkdtemp, truncate, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "test-upload-"));
  try {
    const path = join(directory, "image");
    await writeFile(path, "");
    await truncate(path, 8 * 1024 * 1024 + 1);
    await expect(
      call(
        "tasks",
        { action: "upload", id: "124" },
        { hasUI: true, ui: { input: async () => path, confirm } },
      ),
    ).rejects.toThrow(/8 MiB/);
    expect(confirm).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("download redirects drop service credentials and write private bytes", async () => {
  const { readFile, stat, rm } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  confirm.mockResolvedValue(true);
  fetcher
    .mockResolvedValueOnce(
      Response.json({
        attachment: { content_url: "https://example.zendesk.com/attachments/download/42" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { Location: "https://example.s3.amazonaws.com/42" },
      }),
    )
    .mockResolvedValueOnce(new Response("test download"));
  const result = await call("support", { action: "download", id: "42" });
  const { path } = JSON.parse(result.content[0].text);
  try {
    expect(fetcher.mock.calls[1][1]?.headers).toEqual({ Authorization: "Bearer dummy-desk-token" });
    expect(fetcher.mock.calls[2][1]?.headers).toBeUndefined();
    expect(await readFile(path, "utf8")).toBe("test download");
    expect((await stat(path)).mode & 0o077).toBe(0);
  } finally {
    await rm(dirname(path), { recursive: true });
  }
});

test("keeps progress cursors, hides file links, and blocks requests after going offline", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({
      ok: true,
      messages: [{ url_private_download: "sensitive" }],
      response_metadata: { next_cursor: "continue" },
    }),
  );
  const tool = registry().get("agy_chat")!;
  const page = await tool.execute("call", { action: "history", channel: "C2" });
  expect(page.content[0].text).not.toContain("sensitive");
  expect(page.content[0].text).toContain("continue");
  vi.stubEnv("PI_OFFLINE", "1");
  await expect(
    tool.execute("call", { action: "history", channel: "C2", cursor: "continue" }),
  ).rejects.toThrow("Offline");
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test("reviews task payload changes including explicit false and custom values", async () => {
  confirm.mockResolvedValue(true);
  fetcher.mockResolvedValueOnce(Response.json({ data: { gid: "24" } }));
  await call("tasks", { action: "update", id: "24", fields: { "234": 12 }, done: false });
  expect(fetcher.mock.calls[0][1]?.body).toBe(
    JSON.stringify({ data: { completed: false, custom_fields: { "234": 12 } } }),
  );
  expect(fetcher.mock.calls[0][1]?.method).toBe("PUT");
});

test("search is opt-in and presents the exact outgoing query before billing", async () => {
  expect(registry().has("agy_search")).toBe(false);
  vi.stubEnv("AGY_PI_SEARCH_TOKEN", "dummy-lookup-token");
  const args = {
    action: "find",
    query: "release notes",
    domain: "docs.example.com",
    recency: "oneWeek",
    count: 4,
  };
  confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await expect(call("search", args)).rejects.toThrow("declined");
  expect(fetcher).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining("Charges"),
    expect.stringContaining("release notes"),
    expect.anything(),
  );
  fetcher.mockResolvedValue(
    Response.json({
      search_result: [
        {
          title: "Notes",
          link: "https://docs.example.com",
          content: "Summary",
          internal: "hidden",
        },
      ],
    }),
  );
  const result = await call("search", args);
  expect(result.content[0].text).toContain("Summary");
  expect(result.content[0].text).not.toContain("hidden");
  expect(fetcher).toHaveBeenCalledWith(
    "https://api.z.ai/api/paas/v4/web_search",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      headers: expect.objectContaining({ Authorization: "Bearer dummy-lookup-token" }),
      body: JSON.stringify({
        search_engine: "search-prime",
        search_query: args.query,
        search_domain_filter: args.domain,
        search_recency_filter: args.recency,
        count: 4,
      }),
    }),
  );
});

test("MCP advertises search with required inputs and refuses headless requests", async () => {
  vi.stubEnv("AGY_PI_SEARCH_TOKEN", "dummy-search-token");
  const { workspaceTools } = await import("../src/pi/mcp-tools.js");
  const { Client, InMemoryTransport } = await import("@modelcontextprotocol/client");
  const { McpServer } = await import("@modelcontextprotocol/server");
  const server = new McpServer({ name: "fixture", version: "0" });
  workspaceTools(process.cwd())(server, "legacy");
  const client = new Client({ name: "fixture", version: "0" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(left), client.connect(right)]);
    const tool = (await client.listTools()).tools.find((t) => t.name === "agy_search");
    expect(tool?.inputSchema.required).toEqual(["action", "query"]);
    const response = await client.callTool({
      name: "agy_search",
      arguments: { action: "find", query: "release notes" },
    });
    expect(response.isError).toBe(true);
    expect(JSON.stringify(response.content)).toContain("approval");
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await client.close();
    await server.close();
  }
});

test("task-list filters support the current user and numeric assignees", async () => {
  for (const assignee of ["me", "451"]) {
    fetcher.mockResolvedValueOnce(Response.json({ data: [] }));
    await call("tasks", { action: "list", workspace: "42", assignee });
    const url = new URL(String(fetcher.mock.calls.at(-1)![0]));
    expect(url.searchParams.get("assignee")).toBe(assignee);
  }
  await expect(
    call("tasks", { action: "list", workspace: "42", assignee: "somebody" }),
  ).rejects.toThrow("Invalid assignee");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test("a long history page keeps all timestamps and a usable continuation cursor", async () => {
  const messages = Array.from({ length: 15 }, (_, i) => ({
    ts: `123.${i}`,
    text: "x".repeat(4000) + "dummy-chat-token",
  }));
  fetcher
    .mockResolvedValueOnce(
      Response.json({ ok: true, messages, response_metadata: { next_cursor: "continue+here=" } }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, messages: [] }));
  const result = await call("chat", { action: "history", channel: "C2" });
  const text = result.content[0].text;
  expect(text.length).toBeLessThanOrEqual(48000);
  expect(text).not.toContain("dummy-chat-token");
  const page = JSON.parse(text);
  expect(page.response_metadata.next_cursor).toBe("continue+here=");
  expect(page.messages.map((item: { ts: string }) => item.ts)).toEqual(
    messages.map(({ ts }) => ts),
  );
  expect(page.messages[0].text).toContain("[truncated]");
  await call("chat", {
    action: "history",
    channel: "C2",
    cursor: page.response_metadata.next_cursor,
  });
  expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get("cursor")).toBe(
    "continue+here=",
  );
});

test("a long project result keeps the next offset", async () => {
  fetcher.mockResolvedValueOnce(
    Response.json({ data: [{ name: "a".repeat(50_000) }], next_page: { offset: "page2" } }),
  );
  const result = await call("tasks", { action: "list", project: "77" });
  expect(JSON.parse(result.content[0].text).next_page.offset).toBe("page2");
});
