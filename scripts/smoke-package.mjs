import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Exercise the published shape in an empty production installation. No real
// provider is contacted: every agy call goes to the repository's fake CLI.
const root = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const temp = mkdtempSync(path.join(tmpdir(), "agy-package-smoke-"));
let client;
const baseEnv = () => {
  const copy = { ...process.env };
  delete copy.HUSKY;
  delete copy.NODE_ENV;
  return copy;
};
const run = (command, args, cwd, extraEnv = {}) =>
  execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    env: { ...baseEnv(), ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });

try {
  // Verify npm ci --omit=dev itself, including the prepare lifecycle that used
  // to call an absent Husky. This is also the Docker production dependency shape.
  // npm ci checks devDependency engines in package-lock.json even under --omit=dev,
  // and dev tooling (commitlint, vitest, lint-staged) requires Node >=22.12 while
  // runtime consumers support Node >=20; the consumer tarball install below still
  // runs with engine-strict enabled on every Node version.
  const prod = path.join(temp, "production-ci");
  mkdirSync(prod);
  for (const file of ["package.json", "package-lock.json"])
    copyFileSync(path.join(root, file), path.join(prod, file));
  const majorNode = Number(process.versions.node.split(".")[0]);
  run(
    "npm",
    ["ci", "--omit=dev", "--no-audit", "--no-fund"],
    prod,
    majorNode < 22 ? { npm_config_engine_strict: "false" } : {},
  );
  assert.equal(existsSync(path.join(prod, "node_modules", ".bin", "husky")), false);

  const packResult = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp], root),
  );
  const packed = Array.isArray(packResult) ? packResult[0] : packResult[pkg.name];
  assert.equal(packed?.id, `${pkg.name}@${pkg.version}`, "unexpected npm pack result");
  for (const file of [
    "dist/index.js",
    "dist/pi-runtime.js",
    "pi/extension.mjs",
    "pi/workspace.mjs",
    "pi/session.mjs",
    "pi/dispatch.mjs",
    "roam/README.md",
    "roam/plugin.json",
    "roam/contract.ts",
    "roam/server.ts",
    "roam/worker.ts",
    "roam/web.tsx",
    "docs/pi.md",
    "README.md",
    "AGENTS.md",
    "docs/multi-client-support.md",
    "assets/banner.svg",
    "assets/benchmarks.svg",
    ".claude-plugin/plugin.json",
    ".claude-plugin/marketplace.json",
    ".codex-plugin/plugin.json",
    ".codex-plugin/mcp.json",
    ".agents/plugins/marketplace.json",
    ".claude-plugin/mcp.json",
    "scripts/install-skills.mjs",
    "scripts/launch-mcp.mjs",
    "hooks/hooks.json",
    "hooks/register.js",
    "hooks/state.js",
    "hooks/store.js",
    "hooks/parser.js",
    "hooks/poller.js",
    "hooks/ui/spinner.js",
    "hooks/ui/shimmer.js",
    "hooks/ui/tool-rows.js",
    "hooks/ui/above-prompt.tsx",
    "hooks/ui/look.js",
    "hooks/ui/monitor.tsx",
    "hooks/ui/run-detail.tsx",
    "hooks/ui/run-facts.tsx",
    "hooks/ui/page-body.tsx",
    "hooks/deadline.ts",
    "hooks/ui/runs-list.tsx",
    "hooks/ui/output-view.tsx",
    "hooks/ui/context.ts",
    "hooks/ui/ui.ts",
    "hooks/view-state.ts",
    "hooks/backend.ts",
    "types/index.d.ts",
    "skills/antigravity-mcp/SKILL.md",
    "skills/antigravity-mcp/scripts/relay.mjs",
    "skills/antigravity-mcp/scripts/workspace.mjs",
    "skills/antigravity-mcp/scripts/model-selection.mjs",
    "skills/antigravity-mcp/scripts/kill-tree.mjs",
    "skills/antigravity-mcp/scripts/relay-helpers.mjs",
    "skills/antigravity-mcp-routing/SKILL.md",
  ]) {
    assert(
      packed.files.some((entry) => entry.path === file),
      `tarball is missing ${file}`,
    );
  }
  assert(
    !packed.files.some(
      (entry) =>
        entry.path.startsWith("test/") ||
        entry.path.startsWith("test-mod/") ||
        entry.path.startsWith("src/"),
    ),
  );
  for (const previous of ["agy-delegate", "agy-delegation"]) {
    assert(
      !packed.files.some((entry) => entry.path.startsWith(`skills/${previous}/`)),
      `tarball still bundles the legacy skill ${previous}`,
    );
  }
  const project = path.join(temp, "consumer");
  mkdirSync(project);
  writeFileSync(
    path.join(project, "package.json"),
    '{"name":"agy-package-smoke","private":true,"type":"module"}\n',
  );
  run(
    "npm",
    [
      "install",
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      path.join(temp, packed.filename),
    ],
    project,
  );
  const installed = path.join(project, "node_modules", ...pkg.name.split("/"));
  const primaryBin = pkg.name.split("/").at(-1);
  for (const bin of Object.keys(pkg.bin)) {
    assert(
      existsSync(path.join(project, "node_modules", ".bin", bin)),
      `missing executable: ${bin}`,
    );
  }
  const requireRoot = createRequire(path.join(root, "package.json"));
  const { Client } = await import(
    pathToFileURL(requireRoot.resolve("@modelcontextprotocol/client")).href
  );
  const { StdioClientTransport } = await import(
    pathToFileURL(requireRoot.resolve("@modelcontextprotocol/client/stdio")).href
  );
  const work = path.join(temp, "work");
  mkdirSync(work);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined),
  );
  Object.assign(env, {
    AGY_PATH: path.join(root, "test", "fixtures", "fake-agy.mjs"),
    AGY_DELEGATION_DEPTH: "0",
    AGY_ASK_MODEL: "false",
    AGY_WARM_SESSIONS: "false",
    AGY_UPDATE_CHECK: "off",
    AGY_DEFAULT_MODEL: "gemini-flash@latest-high",
    AGY_EFFORT: "",
    AGY_SANDBOX: "false",
    AGY_ALLOWED_ROOTS: work,
    AGY_BUDGET_TOKENS: "",
    AGY_READ_ONLY_ENFORCEMENT: "off",
    XDG_CONFIG_HOME: path.join(temp, "config"),
    XDG_CACHE_HOME: path.join(temp, "cache"),
  });
  const cliVersion = run(
    path.join(project, "node_modules", ".bin", primaryBin),
    ["--version"],
    project,
  ).trim();
  assert.equal(cliVersion, pkg.version);
  const launcherVersion = run(
    process.execPath,
    [path.join(installed, "scripts", "launch-mcp.mjs"), "--version"],
    project,
  ).trim();
  assert.equal(launcherVersion, pkg.version);

  // A released bridge reads the JSON even when interrupted cleanup left a
  // clear marker. Exercise the offline command against an isolated cache.
  const bin = path.join(project, "node_modules", ".bin", primaryBin);
  const records = path.join(temp, "rollback", primaryBin, "cooldowns.d");
  const rollbackEnv = { ...env, XDG_CACHE_HOME: path.join(temp, "rollback") };
  const modelHash = createHash("sha256").update("example").digest("hex");
  const obsolete = path.join(records, `${modelHash}.+900.json`);
  mkdirSync(records, { recursive: true });
  writeFileSync(path.join(records, `${modelHash}-a-0-${"a".repeat(32)}`), "");
  writeFileSync(obsolete, '{"example":900}');
  assert.throws(() => run(bin, ["prepare-rollback", "--unexpected"], project, rollbackEnv), {
    status: 2,
  });
  assert.ok(existsSync(obsolete));
  assert.match(run(bin, ["prepare-rollback"], project, rollbackEnv), /removed: 1/);
  assert.ok(!existsSync(obsolete));
  assert.match(run(bin, ["prepare-rollback"], project, rollbackEnv), /removed: 0/);
  writeFileSync(obsolete, "invalid");
  assert.throws(() => run(bin, ["prepare-rollback"], project, rollbackEnv), { status: 1 });
  assert.equal(readFileSync(obsolete, "utf8"), "invalid");

  const connectTransport = async (mcpClient, command) => {
    const transport = new StdioClientTransport({
      command,
      env,
      stderr: "pipe",
    });
    transport.stderr?.resume();
    await mcpClient.connect(transport);
  };

  // Verify MCP 2026-07-28 modern era via auto negotiation (server/discover).
  client = new Client(
    { name: "package-smoke-modern", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await connectTransport(client, path.join(project, "node_modules", ".bin", primaryBin));
  assert.equal(client.getProtocolEra(), "modern");
  assert.equal(client.getServerVersion()?.version, pkg.version);
  assert.equal(client.getServerVersion()?.name, primaryBin);
  assert.equal(client.getServerVersion()?.title, "Antigravity MCP");
  const { tools } = await client.listTools();
  for (const name of ["delegate", "follow_up", "set_model", "delegate_many", "agy_status"]) {
    assert(
      tools.some((tool) => tool.name === name),
      `missing MCP tool: ${name}`,
    );
  }
  const first = await client.callTool({
    name: "delegate",
    arguments: { prompt: "package smoke", cwd: work },
  });
  assert(!first.isError, JSON.stringify(first));
  const next = await client.callTool({
    name: "follow_up",
    arguments: { session_id: "conv-e2e-1", question: "continue package smoke", cwd: work },
  });
  assert(!next.isError, JSON.stringify(next));
  const modernStatus = await client.callTool({
    name: "agy_status",
    arguments: { detail: "live" },
  });
  assert(!modernStatus.isError, JSON.stringify(modernStatus));
  assert.equal(modernStatus.structuredContent?.schemaVersion, 1);
  assert.equal(modernStatus.structuredContent?.detail, "live");
  assert(
    Array.isArray(modernStatus.structuredContent?.recentRuns) &&
      modernStatus.structuredContent.recentRuns.length >= 1,
    `expected recentRuns in live status: ${JSON.stringify(modernStatus.structuredContent)}`,
  );
  await client.close();

  // Verify backward-compatible MCP 2025-11-25 legacy era on the legacy alias bin.
  client = new Client(
    { name: "legacy-executable-smoke", version: "1.0.0" },
    { versionNegotiation: { mode: "legacy" } },
  );
  await connectTransport(client, path.join(project, "node_modules", ".bin", "claude-agy-mcp"));
  assert.equal(client.getProtocolEra(), "legacy");
  assert.equal(client.getServerVersion()?.name, primaryBin);
  assert.equal(client.getServerVersion()?.version, pkg.version);
  const legacyStatus = await client.callTool({
    name: "agy_status",
    arguments: { detail: "live" },
  });
  assert(!legacyStatus.isError, JSON.stringify(legacyStatus));
  assert.equal(legacyStatus.structuredContent?.schemaVersion, 1);
  assert.equal(legacyStatus.structuredContent?.detail, "live");
  const skillsDir = path.join(temp, "installed-skills");
  run(
    path.join(project, "node_modules", ".bin", "antigravity-mcp-install-skills"),
    ["--dir", skillsDir],
    project,
  );
  assert(existsSync(path.join(skillsDir, "antigravity-mcp", "SKILL.md")));
  for (const script of [
    "relay.mjs",
    "workspace.mjs",
    "model-selection.mjs",
    "kill-tree.mjs",
    "relay-helpers.mjs",
  ]) {
    assert(existsSync(path.join(skillsDir, "antigravity-mcp", "scripts", script)));
  }
  assert(existsSync(path.join(skillsDir, "antigravity-mcp-routing", "SKILL.md")));
  const stamped = JSON.parse(
    readFileSync(path.join(skillsDir, "antigravity-mcp", ".antigravity-mcp-version"), "utf8"),
  );
  assert.equal(stamped.version, pkg.version);
  for (const previous of ["agy-delegate", "agy-delegation"])
    assert.equal(existsSync(path.join(skillsDir, previous)), false);
  const legacyHelp = run(
    path.join(project, "node_modules", ".bin", "claude-agy-mcp-install-skills"),
    ["--help"],
    project,
  );
  assert(legacyHelp.includes("antigravity-mcp-install-skills"));
  console.log(
    `Package smoke passed: ${pkg.name}@${pkg.version}, Node ${process.versions.node}, MCP 2026-07-28 + 2025-11-25, production install, stdio, follow-up, stamped skills`,
  );
} finally {
  await client?.close().catch(() => {});
  rmSync(temp, { recursive: true, force: true });
}
