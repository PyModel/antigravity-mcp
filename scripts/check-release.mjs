import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));
const pkg = read("package.json");
const lock = read("package-lock.json");
const manifest = read("server.json");
const claudePlugin = read(".claude-plugin/plugin.json");
const claudeMarketplace = read(".claude-plugin/marketplace.json");
const codexPlugin = read(".codex-plugin/plugin.json");
const codexMarketplace = read(".agents/plugins/marketplace.json");
assert.equal(lock.name, pkg.name, "lockfile name must match package.json");
assert.equal(lock.packages?.[""]?.name, pkg.name, "lock root package name must match package.json");
assert.equal(manifest.name, pkg.mcpName, "MCP registry name must match package.json mcpName");
const primaryBin = pkg.name.split("/").at(-1);
assert.equal(
  pkg.bin?.[primaryBin],
  "dist/index.js",
  "primary executable must match the package name",
);
assert.equal(claudePlugin.name, primaryBin, "Claude plugin name must match primary package bin");
assert.equal(
  claudeMarketplace.plugins?.[0]?.name,
  claudePlugin.name,
  "Claude marketplace entry name must match .claude-plugin/plugin.json",
);
const repoSlug = /github\.com\/([^/]+\/[^/.]+)/.exec(pkg.repository?.url ?? "")?.[1];
assert.deepEqual(
  claudeMarketplace.plugins?.[0]?.source,
  { source: "github", repo: repoSlug, ref: "stable" },
  "Claude marketplace entry must install from this repository's release-promoted stable branch",
);
assert.equal(codexPlugin.name, primaryBin, "Codex plugin name must match primary package bin");
assert.equal(
  codexMarketplace.plugins?.[0]?.name,
  codexPlugin.name,
  "Codex marketplace entry name must match .codex-plugin/plugin.json",
);
for (const [name, version] of Object.entries({
  "lock root": lock.version,
  "lock package": lock.packages?.[""]?.version,
  "MCP registry": manifest.version,
  "MCP npm package": manifest.packages?.find((item) => item.identifier === pkg.name)?.version,
  "Claude plugin": claudePlugin.version,
  "Codex plugin": codexPlugin.version,
  "Roam plugin": read("roam/plugin.json").version,
})) {
  assert.equal(version, pkg.version, `${name} version must match package.json`);
}
for (const file of ["README.md", "docs/multi-client-support.md"]) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const marker = "`" + pkg.name + "@" + pkg.version + "`";
  assert.ok(text.includes(marker), `${file} must display the current release`);
  assert.ok(
    text.includes(`npx -y ${pkg.name}`),
    `${file} must show the canonical \`npx -y ${pkg.name}\` invocation`,
  );
}
for (const file of [
  ".github/ISSUE_TEMPLATE/bug_report.yml",
  ".github/ISSUE_TEMPLATE/feature_request.yml",
]) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.ok(
    !text.includes("@pymodel/claude-agy-mcp"),
    `${file} must not reference legacy package name`,
  );
}
for (const file of ["CONTRIBUTING.md", ".github/PULL_REQUEST_TEMPLATE.md"]) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  assert.ok(text.includes("check:lines"), `${file} must document the single-file line-length gate`);
  assert.ok(text.includes("check:guards"), `${file} must document the repository cleanup guards`);
}
const upstreamState = read("docs/upstream/agy-cli-state.json");
const upstreamTs = readFileSync(new URL("../src/upstream-agy.ts", import.meta.url), "utf8");
const upstreamMirror = readFileSync(
  new URL("../docs/upstream/AGY_CLI_CHANGELOG.md", import.meta.url),
  "utf8",
);
assert.ok(
  upstreamTs.includes(`UPSTREAM_AGY_VERSION = ${JSON.stringify(upstreamState.latestVersion)}`),
  "src/upstream-agy.ts version must match docs/upstream/agy-cli-state.json",
);
assert.ok(
  upstreamMirror.includes(`\`${upstreamState.latestVersion}\``),
  "docs/upstream/AGY_CLI_CHANGELOG.md must match docs/upstream/agy-cli-state.json",
);
console.log(
  `Release metadata agrees on ${pkg.name}@${pkg.version} (upstream agy ${upstreamState.latestVersion})`,
);
