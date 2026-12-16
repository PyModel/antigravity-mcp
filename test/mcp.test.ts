import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { InMemoryTransport, Client } from "@modelcontextprotocol/client";
import { buildServer, VERSION } from "../src/server.js";
import { TOOLS } from "../src/tools.js";
import { fullCaps, testConfig } from "./support.js";

const FAKE_AGY = path.join(import.meta.dirname, "fixtures", "fake-agy.mjs");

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
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-mcp-roots-")));
    const workspaceRoot = path.join(dir, "client-workspace-root");
    mkdirSync(workspaceRoot, { recursive: true });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const rootClient = new Client(
      { name: "roots-test", version: "0" },
      { capabilities: { roots: { listChanged: true } } },
    );
    let rootsRequests = 0;
    rootClient.setRequestHandler("roots/list", async () => {
      rootsRequests++;
      return {
        roots: [{ uri: pathToFileURL(workspaceRoot).href, name: "workspace" }],
      };
    });
    const server = buildServer(
      { ...testConfig, agyPath: FAKE_AGY, allowedRoots: [workspaceRoot] },
      fullCaps,
      undefined,
      {
        env: {
          AGY_DELEGATION_DEPTH: "0",
          XDG_CONFIG_HOME: path.join(dir, "config"),
          XDG_CACHE_HOME: path.join(dir, "cache"),
        },
      },
    );
    try {
      await Promise.all([server.connect(st), rootClient.connect(ct)]);
      // Path validation rejects the offending outside path (not process.cwd()), proving
      // cwd came from roots/list. analyze_files checks dirname("/etc/hosts") === "/etc" first;
      // delegate with dirs: ["/etc/hosts"] rejects "/etc/hosts" directly.
      const deniedFile = await rootClient.callTool({
        name: "analyze_files",
        arguments: { files: ["/etc/hosts"], question: "q" },
      });
      expect(rootsRequests).toBeGreaterThanOrEqual(1);
      expect(deniedFile.isError).toBe(true);
      expect(textOf(deniedFile)).toContain('Path \\"/etc\\"');
      expect(textOf(deniedFile)).toContain(workspaceRoot);
      expect(textOf(deniedFile)).not.toContain(process.cwd());

      const deniedDir = await rootClient.callTool({
        name: "delegate",
        arguments: { prompt: "q", dirs: ["/etc/hosts"] },
      });
      expect(deniedDir.isError).toBe(true);
      expect(textOf(deniedDir)).toContain('Path \\"/etc/hosts\\"');
      expect(textOf(deniedDir)).not.toContain(process.cwd());

      // An allowed-root call with cwd omitted resolves relative files against the client root and succeeds.
      const allowed = await rootClient.callTool({
        name: "analyze_files",
        arguments: { files: ["allowed.ts"], question: "q" },
      });
      expect(allowed.isError).toBeFalsy();
      expect(textOf(allowed)).toContain("session: conv-e2e-1");
    } finally {
      await rootClient.close().catch(() => {});
      await server.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes a JSON Schema for a tool whose schema carries a cross-field rule", async () => {
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "adversarial_review")!.inputSchema;
    expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
      "after",
      "agent",
      "allow_duplicate",
      "background",
      "brief_precedence",
      "client_ref",
      "content",
      "cwd",
      "different_family_from_session",
      "dirs",
      "effort",
      "exclude_model_family",
      "files",
      "focus",
      "idempotency_key",
      "idle_timeout_sec",
      "max_cache_read_tokens",
      "max_queue_wait_sec",
      "max_tokens",
      "model",
      "output_path",
      "priority",
      "project",
      "prompt_file",
      "reference_dirs",
      "remote_agent",
      "retry_failed",
      "schema",
      "scratch_dir",
      "slash_commands",
      "timeout_sec",
      "title",
      "wait_sec",
      "wrap_up_sec",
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
