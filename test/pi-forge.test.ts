import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerForge } from "../src/pi/forge.js";

type Tool = Parameters<Parameters<typeof registerForge>[0]["registerTool"]>[0];
type Params = Parameters<Tool["execute"]>[1];
const token = "fixture-access-string";
const confirm = vi.fn(async (_title: string, _message: string) => true);
const remote = vi.fn<typeof fetch>();
function load() {
  let tool: Tool | undefined;
  registerForge({
    registerTool(t) {
      tool = t;
    },
  });
  return tool;
}
function run(params: Params, hasUI = true, signal?: AbortSignal) {
  return load()!.execute("id", params, signal, undefined, { hasUI, ui: { confirm } });
}
function reply(data: unknown) {
  remote.mockResolvedValueOnce(new Response(JSON.stringify(data)));
}
beforeEach(() => {
  vi.stubEnv("PI_OFFLINE", "0");
  vi.stubEnv("AGY_PI_REPO", "sample/project");
  vi.stubEnv("AGY_PI_REPO_TOKEN", token);
  vi.stubGlobal("fetch", remote);
  confirm.mockReset().mockResolvedValue(true);
  remote.mockReset().mockRejectedValue(new Error(token));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("registers only for an explicit project and permits public reads without a token", async () => {
  for (const value of [
    "",
    "sample/..",
    "https://host/project",
    "sample/project?redirect",
    "sample/project/more",
  ]) {
    vi.stubEnv("AGY_PI_REPO", value);
    expect(load()).toBeUndefined();
  }
  vi.stubEnv("AGY_PI_REPO", "sample/project");
  vi.stubEnv("AGY_PI_REPO_TOKEN", undefined);
  reply([{ number: 1234 }]);
  await run({ action: "pulls", page: 2 });
  expect(remote).toHaveBeenCalledWith(
    "https://api.github.com/repos/sample/project/pulls?per_page=20&page=2",
    expect.objectContaining({ method: "GET", redirect: "error" }),
  );
  expect(remote.mock.calls[0]![1]?.headers).not.toHaveProperty("Authorization");
  await expect(run({ action: "open_issue", title: "Draft" })).rejects.toThrow(/access/);
  vi.stubEnv("PI_OFFLINE", "1");
  expect(load()).toBeUndefined();
});

it("requires approved writes and rejects cancellation and invalid IDs without sending", async () => {
  const change = { action: "reply", number: 52, body: "Publish comment" };
  await expect(run(change, false)).rejects.toThrow(/interactive/);
  await expect(run({ ...change, body: token })).rejects.toThrow(/preview/);
  await expect(run({ action: "issue", number: -1 })).rejects.toThrow(/positive/);
  confirm.mockResolvedValueOnce(false);
  await expect(run(change)).rejects.toThrow(/declined/);
  await expect(run(change, true, AbortSignal.abort())).rejects.toThrow();
  expect(remote).not.toHaveBeenCalled();
});

it("pins the approved content and scrubs tokens and provider errors", async () => {
  const change = {
    action: "open_pull",
    title: "Review",
    body: "Draft",
    head: "work",
    base: "main",
  };
  confirm.mockImplementationOnce(async (_title, preview) => {
    expect(preview).toContain("sample/project");
    expect(preview).toContain("Draft");
    change.body = "Later";
    return true;
  });
  reply({ title: "Review", body: token });
  const result = await run(change);
  expect(result.content[0]!.text).not.toContain(token);
  expect(remote).toHaveBeenCalledWith(
    "https://api.github.com/repos/sample/project/pulls",
    expect.objectContaining({
      method: "POST",
      redirect: "error",
      body: JSON.stringify({ title: "Review", body: "Draft", head: "work", base: "main" }),
      headers: expect.objectContaining({ Authorization: "Bearer " + token }),
    }),
  );
  await expect(run({ action: "issue", number: 1 })).rejects.toThrow(/Check repository/);
});

it("checks author ownership and current head before making a change", async () => {
  reply({ user: { id: 9 } });
  reply({ id: 22 });
  await expect(run({ action: "edit_reply", comment: 123, body: "Fix" })).rejects.toThrow(
    /your own/,
  );
  reply({ head: { sha: "a".repeat(40) } });
  await expect(
    run({ action: "review", event: "APPROVE", revision: "f".repeat(40), number: 3, body: "OK" }),
  ).rejects.toThrow(/changed/);
  expect(remote.mock.calls.map(([, options]) => options?.method)).toEqual(["GET", "GET", "GET"]);
});

it("resolves parents by ID regardless of position and binds the configured discussion", async () => {
  const params = { action: "respond", number: 34, parent: "comment-31", body: "A message" };
  reply({
    data: {
      repository: { discussion: { id: "thread" } },
      node: { id: params.parent, discussion: { id: "thread" }, replyTo: null },
    },
  });
  reply({ data: { addDiscussionComment: { comment: { url: "example" } } } });
  await run(params);
  const request = JSON.parse(String(remote.mock.calls[0]![1]!.body));
  expect(request.query).toContain("node(id:$parent)");
  expect(request.query).toContain("discussion(number:$number)");
  expect(request.variables).toEqual({
    owner: "sample",
    name: "project",
    number: 34,
    parent: "comment-31",
  });
  expect(JSON.parse(String(remote.mock.calls[1]![1]!.body)).variables).toEqual({
    input: { discussionId: "thread", body: params.body, replyToId: params.parent },
  });
});

it.each([
  null,
  { id: "stranger", discussion: { id: "other" }, replyTo: null },
  { id: "stranger", discussion: { id: "thread" }, replyTo: { id: "nested" } },
  { id: "wrong", discussion: { id: "thread" }, replyTo: null },
])("rejects nonmembers and nested comments before sending the mutation", async (node) => {
  reply({ data: { repository: { discussion: { id: "thread" } }, node } });
  await expect(
    run({ action: "respond", number: 34, parent: "stranger", body: "Message" }),
  ).rejects.toThrow(/parent/);
  expect(remote).toHaveBeenCalledOnce();
});

it("top-level replies resolve the configured discussion without a parent lookup", async () => {
  reply({ data: { repository: { discussion: { id: "thread" } } } });
  reply({ data: { addDiscussionComment: { comment: { url: "example" } } } });
  await run({ action: "respond", number: 34, body: "Message" });
  expect(JSON.parse(String(remote.mock.calls[0]![1]!.body)).query).not.toContain("node(");
  expect(JSON.parse(String(remote.mock.calls[1]![1]!.body)).variables.input).toEqual({
    discussionId: "thread",
    body: "Message",
  });
});
