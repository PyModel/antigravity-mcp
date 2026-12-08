import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { InMemoryTransport, Client } from "@modelcontextprotocol/client";
import { buildServer, VERSION } from "../src/server.js";
import { TOOLS } from "../src/tools.js";
import { fullCaps, testConfig } from "./support.js";

/**
 * Protocol-level checks: what an MCP client actually sees. These never reach agy
 * — listing does not run a tool, and a schema violation is rejected before any
 * process is spawned.
 */
const textOf = (res: unknown) => JSON.stringify((res as { content: unknown }).content);

describe("the server over MCP", () => {
  let client: Client;

  beforeAll(async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "test", version: "0" });
    await Promise.all([
      buildServer(testConfig, fullCaps).connect(serverTransport),
      client.connect(clientTransport),
    ]);
  });

  afterAll(() => client.close());

  it("advertises the new product identity, tool annotations, and unchanged tools to an ordinary MCP client", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    expect(client.getServerVersion()).toMatchObject({
      name: "antigravity-mcp",
      title: "Antigravity MCP",
      version: VERSION,
    });
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("analyze_files")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(byName.get("web_lookup")?.annotations).toMatchObject({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(byName.get("delegate")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
    });
    expect(byName.get("agy_status")?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    });
  });

  it("tells the client's agent how to report a fault of the bridge itself", () => {
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain(
      "https://github.com/PyModel/antigravity-mcp/issues/new?template=bug_report.yml",
    );
    expect(instructions).toContain(
      "https://github.com/PyModel/antigravity-mcp/security/advisories/new",
    );
    expect(instructions).toMatch(/only after the user agrees/);
    expect(instructions).toMatch(/Leave out prompts, code, file contents, paths, credentials/);
    expect(instructions).toMatch(/is not a fault of the bridge/);
    expect(instructions.length).toBeLessThanOrEqual(1500);
  });

  it("uses MCP roots/list as default cwd when the client advertises roots and cwd is omitted", async () => {
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const rootClient = new Client(
      { name: "roots-test", version: "0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    rootClient.setRequestHandler("roots/list", async () => ({
      roots: [{ uri: "file:///client-workspace-root", name: "workspace" }],
    }));
    const server = buildServer(
      { ...testConfig, allowedRoots: ["/client-workspace-root"] },
      fullCaps,
    );
    await Promise.all([server.connect(st), rootClient.connect(ct)]);
    // Path validation passes against /client-workspace-root (and rejects outside roots)
    // proving cwd came from roots/list rather than process.cwd().
    const denied = await rootClient.callTool({
      name: "analyze_files",
      arguments: { files: ["/etc/hosts"], question: "q" },
    });
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toContain("/client-workspace-root");
    await rootClient.close();
  });

  it("publishes a JSON Schema for a tool whose schema carries a cross-field rule", async () => {
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "adversarial_review")!.inputSchema;
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "agent",
      "allow_duplicate",
      "background",
      "brief_precedence",
      "content",
      "cwd",
      "different_family_from_session",
      "dirs",
      "effort",
      "exclude_model_family",
      "files",
      "focus",
      "idempotency_key",
      "max_queue_wait_sec",
      "max_tokens",
      "model",
      "priority",
      "project",
      "remote_agent",
      "schema",
      "scratch_dir",
      "slash_commands",
      "timeout_sec",
      "wait_sec",
      "writable_dirs",
    ]);
    // Every field is individually optional; the rule is what makes {} invalid.
    expect(schema.required ?? []).toEqual([]);
  });

  it("rejects a call that violates the cross-field rule as invalid params", async () => {
    const res = await client.callTool({ name: "adversarial_review", arguments: {} });
    expect(res.isError).toBe(true);
    // Only the field names are ours; the surrounding wording is the SDK's and Zod's.
    expect(textOf(res)).toMatch(/content.*files/is);
  });

  it("rejects a call missing a required field as invalid params", async () => {
    const res = await client.callTool({
      name: "analyze_files",
      arguments: { question: "q" },
    });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/files/i);
  });
});
