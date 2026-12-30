// Exercise the tarball through the actual host loaders. Keep their Node and
// dependency requirements out of production installs of the stdio server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = mkdtempSync(join(tmpdir(), "pi-hosts-"));
const project = join(temp, "package");
const sandbox = join(temp, "private");
const binary = (name) => join(temp, "node_modules", ".bin", name);
const env = {
  PATH: process.env.PATH,
  HOME: sandbox,
  PI_CODING_AGENT_DIR: join(sandbox, "agent"),
  PI_SKIP_VERSION_CHECK: "1",
  AGY_UPDATE_CHECK: "off",
  AGY_DAEMON: "off",
  AGY_WARM_SESSIONS: "false",
  AGY_ASK_MODEL: "false",
  AGY_PI_HOME: join(sandbox, "login"),
  AGY_PATH: join(root, "test", "fixtures", "fake-acp.mjs"),
};
function run(command, args, cwd = temp, settings = {}) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
    stdio: "inherit",
    env,
    ...settings,
  });
}
try {
  mkdirSync(sandbox, { mode: 0o700 });
  writeFileSync(
    join(temp, "package.json"),
    JSON.stringify({ name: "pi-host-smoke", private: true, type: "module" }),
  );
  const version = "1.12.0";
  run(
    "npm",
    [
      "install",
      "--no-save",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "@earendil-works/pi-coding-agent@" + version,
      "@earendil-works/pi-roam@" + version,
    ],
    temp,
    { env: process.env },
  );
  const packResult = JSON.parse(
    run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", temp], root, {
      stdio: "pipe",
      env: process.env,
    }),
  );
  // npm 12 keys the result by package name; older versions return a list.
  const packed = Array.isArray(packResult) ? packResult[0] : Object.values(packResult)[0];
  run("tar", ["-xzf", packed.filename]);
  const pi = (args) =>
    run(binary("pi"), args, sandbox, { stdio: ["ignore", "pipe", "inherit"] }).trim();
  const flags = [
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-context-files",
    "--no-session",
    "--no-approve",
    "-e",
    project,
  ];
  assert.equal(pi(["--version"]), version);
  env.PI_AGY_SESSION = "1";
  env.PI_AGY_WORKSPACE = "1";
  pi([...flags, "--offline", "--list-models", "antigravity"]);
  assert(!existsSync(env.AGY_PI_HOME), "offline startup must not launch agy");
  pi([...flags, "--models", "openai/*,other/antigravity/foo", "--list-models", "deepseek"]);
  pi([...flags, "--list-models"]);
  assert(!existsSync(env.AGY_PI_HOME), "ordinary startup must not launch agy");
  const scoped = pi([...flags, "--models", "openai/*,antigravity/*", "--list-models"]);
  assert.match(scoped, /antigravity\s+gemini-4-neon/);
  const rows = pi([...flags, "--list-models", "antigravity"]);
  assert.match(rows, /antigravity\s+gemini-4-neon/);
  assert.match(rows, /antigravity\s+gpt-oss-120b-medium/);
  const ask = (model, prompt) => pi([...flags, "--model", "antigravity/" + model, "-p", prompt]);
  assert.equal(ask("gemini-4-neon", "pi-smoke"), "pi-ok");
  assert.equal(ask("gpt-oss-120b-medium", "pi-config"), "gpt-oss-120b-medium high");
  // The stdio bundle keeps its production dependencies external.
  cpSync(join(root, "package-lock.json"), join(project, "package-lock.json"));
  run(
    "npm",
    ["ci", "--omit=dev", "--no-save", "--ignore-scripts", "--no-audit", "--no-fund"],
    project,
    { env: process.env },
  );
  const smoke = "smoke-pi-mcp.mjs";
  cpSync(join(root, "scripts", smoke), join(temp, smoke));
  // Node strips types outside node_modules only.
  for (const file of ["file-config.ts", "file-entries.ts", "code-mode-tools.ts"])
    cpSync(join(temp, "node_modules/@earendil-works/pi-roam/plugins/mcp", file), join(temp, file));
  run(process.execPath, [smoke, join(project, "dist", "index.js"), sandbox], temp, {
    env: {
      ...env,
      AGY_PATH: join(root, "test", "fixtures", "fake-agy.mjs"),
      AGY_ALLOWED_ROOTS: sandbox,
      AGY_DEFAULT_MODEL: "gemini-flash@latest-high",
    },
  });
  const { servers, errors } = JSON.parse(pi(["mcp", "list", "--json"]));
  assert.deepEqual(errors, []);
  assert.equal(servers[0].state, "connected");
  assert.equal(servers[0].exposure, "deferred");
  for (const name of ["agy_status", "delegate", "get_run", "cancel_run"])
    assert(servers[0].tools.includes(name));
  console.log(
    "Pi CLI loaded both models and discovered " + servers[0].tools.length + " MCP tools.",
  );
  run(binary("pi-roam"), ["plugin", "check", "."], project);
  for (const path of ["roam/test", "roam/tsconfig.json", "test/fixtures/fake-acp.mjs"]) {
    cpSync(join(root, path), join(project, path), { recursive: true });
  }
  run(join(root, "node_modules/.bin/tsc"), ["-p", "roam", "--noEmit"], project);
  run(
    process.execPath,
    [
      "--import",
      "@earendil-works/pi-roam/v1/testing/register",
      "--test",
      "--test-timeout=120000",
      "roam/test/provider.cases.ts",
    ],
    project,
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
