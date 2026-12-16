import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  checkAgentRuleFiles,
  checkConfigEnvParity,
  checkGitAttributes,
  checkMarkdownLinks,
  checkNoBlockingStdinRead,
  checkPluginManifests,
  checkVersionPins,
  checkWorkflows,
  runAllGuards,
} from "../scripts/check-guards.mjs";
import {
  fetchPrCommits,
  lintCommitMessages,
  readLocalGitCommits,
} from "../scripts/check-pr-commits.mjs";
import { isNonRootDockerUser } from "../scripts/smoke-docker.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-guards-"));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("repository cleanup guards", () => {
  it("passes every guard against the live repository", () => {
    expect(runAllGuards(REPO_ROOT)).toEqual([]);
  });

  it("catches broken relative markdown links and missing heading anchors", () => {
    const root = tempDir();
    mkdirSync(path.join(root, "docs", "nested"), { recursive: true });
    writeFileSync(path.join(root, "README.md"), "# Hello\n");
    writeFileSync(
      path.join(root, "docs", "nested", "guide.md"),
      [
        "# Guide",
        "[root-ok](/README.md#hello)",
        "[root-missing](/docs/nope.md)",
        "[rel-ok](../../README.md#hello)",
        "[missing file](nope.md)",
        "[missing anchor](#does-not-exist)",
        "````markdown",
        "```",
        "[inside-4-backtick-fence](still-ignored.md)",
        "````",
        "```ts",
        "```not-a-closing-fence",
        "[inside-3-backtick-fence](also-ignored.md)",
        "```",
      ].join("\n"),
    );
    const errs = checkMarkdownLinks(root);
    expect(errs).toHaveLength(3);
    expect(errs[0]).toContain('broken relative link "/docs/nope.md"');
    expect(errs[1]).toContain('broken relative link "nope.md"');
    expect(errs[2]).toContain("broken anchor");
  });

  it("handles malformed percent-encoding and query strings in markdown links without throwing", () => {
    const root = tempDir();
    writeFileSync(path.join(root, "README.md"), "# Hello\n");
    writeFileSync(
      path.join(root, "doc.md"),
      [
        "[ok-query](README.md?raw=1#hello)",
        "[bad-percent](missing%ZZ.md)",
        "[bad-anchor](README.md#%E0%A4%A)",
      ].join("\n"),
    );
    const errs = checkMarkdownLinks(root);
    expect(errs).toHaveLength(2);
    expect(errs[0]).toContain('broken relative link "missing%ZZ.md"');
    expect(errs[1]).toContain('broken anchor "#%E0%A4%A"');
  });

  it("accepts inline read-only workflow permissions and rejects inline write scopes", () => {
    const root = tempDir();
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(
      path.join(root, ".github", "workflows", "read.yml"),
      [
        "name: Read",
        "permissions: { contents: read }",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 5",
        "    steps:",
        "      - run: echo ok",
      ].join("\n"),
    );
    writeFileSync(
      path.join(root, ".github", "workflows", "write.yml"),
      [
        "name: Write",
        "permissions: { contents: write }",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    timeout-minutes: 5",
        "    steps:",
        "      - run: echo ok",
      ].join("\n"),
    );
    const errs = checkWorkflows(root);
    expect(errs.filter((e) => e.includes("read.yml"))).toEqual([]);
    expect(errs.some((e) => e.includes("write.yml") && e.includes("move write permission"))).toBe(
      true,
    );
  });

  it("catches undocumented AGY_* config variables", () => {
    const root = tempDir();
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "config.ts"), "export const x = env.AGY_SECRET_TOGGLE;\n");
    writeFileSync(path.join(root, "README.md"), "# Readme\nNo mention here.\n");
    const errs = checkConfigEnvParity(root);
    expect(errs).toEqual([
      "README.md is missing documentation for config env var `AGY_SECRET_TOGGLE`",
    ]);
  });

  it("catches stale package version pins in docs and bug templates", () => {
    const root = tempDir();
    mkdirSync(path.join(root, ".github", "ISSUE_TEMPLATE"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "2.0.0" }),
    );
    writeFileSync(path.join(root, "README.md"), "Run `npx -y @pymodel/antigravity-mcp@1.1.0`.\n");
    writeFileSync(
      path.join(root, ".github", "ISSUE_TEMPLATE", "bug_report.yml"),
      "placeholder: |\n  - @pymodel/antigravity-mcp: 1.1.0\n",
    );
    const errs = checkVersionPins(root);
    expect(errs).toHaveLength(2);
    expect(errs[0]).toContain("stale package pin");
    expect(errs[1]).toContain("hardcoding a concrete bridge version");
  });

  it("bans blocking readFileSync(0) calls in runtime directories", () => {
    const root = tempDir();
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    writeFileSync(
      path.join(root, "scripts", "bad.mjs"),
      'import { readFileSync } from "node:fs";\nconst s = readFileSync(0, "utf8");\n',
    );
    const errs = checkNoBlockingStdinRead(root);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("EAGAIN");
  });

  it("catches unpinned actions, workflow write scopes, missing timeouts, missing --ignore-scripts, fetch-depth: 0, and large inline node -e", () => {
    const root = tempDir();
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(
      path.join(root, ".github", "workflows", "ci.yml"),
      [
        "name: CI",
        "permissions:",
        "  contents: write",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "        with:",
        "          fetch-depth: 0",
        "      - run: npm ci",
        "      - run: |",
        "          node -e '",
        "            const a = 1;",
        "            const b = 2;",
        "            const c = 3;",
        "            const d = 4;",
        "            console.log(a+b+c+d);",
        "          '",
      ].join("\n"),
    );
    const errs = checkWorkflows(root);
    expect(errs.some((e) => e.includes("40-char commit SHA"))).toBe(true);
    expect(errs.some((e) => e.includes("move write permission"))).toBe(true);
    expect(errs.some((e) => e.includes("missing timeout-minutes"))).toBe(true);
    expect(errs.some((e) => e.includes("--ignore-scripts"))).toBe(true);
    expect(errs.some((e) => e.includes("fetch-depth: 0"))).toBe(true);
    expect(errs.some((e) => e.includes("inline multi-line `node -e`"))).toBe(true);
  });

  it("catches plugin manifest version and missing path drift", () => {
    const root = tempDir();
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".agents", "plugins"), { recursive: true });
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "2.0.0" }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "antigravity-mcp", version: "1.9.0" }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "wrong-name", version: "2.0.0", source: "./missing" }] }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "node", args: ["scripts/launch-mcp.mjs"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "antigravity-mcp",
        version: "2.0.0",
        skills: "./missing-skills",
        mcpServers: "./.codex-plugin/mcp.json",
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "npx", args: ["-y", "@pymodel/antigravity-mcp"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".agents", "plugins", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "antigravity-mcp", source: { path: "./" } }] }),
    );
    // A root .mcp.json is also the repo's project MCP config, where the plugin
    // root variable is never expanded and the server fails to start.
    writeFileSync(
      path.join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          antigravity: { command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/scripts/launch-mcp.mjs"] },
        },
      }),
    );
    const errs = checkPluginManifests(root);
    expect(errs.some((e) => e.includes(".claude-plugin/plugin.json: version"))).toBe(true);
    expect(errs.some((e) => e.includes(".claude-plugin/marketplace.json: plugins[0].name"))).toBe(
      true,
    );
    expect(errs.some((e) => e.includes(".claude-plugin/mcp.json: launcher script missing"))).toBe(
      true,
    );
    expect(
      errs.some((e) =>
        e.includes('.claude-plugin/plugin.json: mcpServers must be "./.claude-plugin/mcp.json"'),
      ),
    ).toBe(true);
    expect(
      errs.some((e) =>
        e.includes(".mcp.json: ${CLAUDE_PLUGIN_ROOT} is unset for project MCP servers"),
      ),
    ).toBe(true);
    expect(errs.some((e) => e.includes(".codex-plugin/plugin.json: skills"))).toBe(true);
  });

  it("serves the Claude plugin only from the release-promoted stable branch", () => {
    const marketplaceErrors = (entry: Record<string, unknown>): string[] => {
      const root = tempDir();
      mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
      writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "2.0.0" }),
      );
      writeFileSync(
        path.join(root, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ plugins: [{ name: "antigravity-mcp", ...entry }] }),
      );
      return checkPluginManifests(root).filter((e) =>
        e.startsWith(".claude-plugin/marketplace.json"),
      );
    };
    const stable = { source: "github", repo: "PyModel/antigravity-mcp", ref: "stable" };
    const sourceError = (entry: Record<string, unknown>) =>
      marketplaceErrors(entry).some((e) => e.includes("plugins[0].source"));
    // A path source serves main, which carries the next version before npm publishes it.
    const pathSource = marketplaceErrors({ version: "2.0.0", source: "./" });
    expect(pathSource.some((e) => e.includes("plugins[0].source"))).toBe(true);
    expect(pathSource.some((e) => e.includes("plugins[0].version"))).toBe(true);
    // npm 12 refuses the tarball URL Claude Code passes to `npm pack` (EALLOWREMOTE).
    expect(sourceError({ source: { source: "npm", package: "@pymodel/antigravity-mcp" } })).toBe(
      true,
    );
    expect(sourceError({ source: { ...stable, ref: "main" } })).toBe(true);
    expect(sourceError({ source: { ...stable, sha: "a".repeat(40) } })).toBe(true);
    expect(marketplaceErrors({ source: stable, version: "2.0.0" })).toHaveLength(1);
    expect(marketplaceErrors({ source: stable })).toEqual([]);
  });

  it("catches Claude Code mod manifest errors and sandbox violations in hooks/", () => {
    const root = tempDir();
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".agents", "plugins"), { recursive: true });
    mkdirSync(path.join(root, "hooks"), { recursive: true });
    mkdirSync(path.join(root, "types"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    mkdirSync(path.join(root, "skills"), { recursive: true });
    writeFileSync(path.join(root, "scripts", "launch-mcp.mjs"), "");
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "2.0.0" }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "plugin.json"),
      JSON.stringify({
        name: "antigravity-mcp",
        version: "2.0.0",
        types: "./types/index.d.ts",
        userConfig: { bad_flag: { type: "boolean" } },
      }),
    );
    writeFileSync(path.join(root, "types", "index.d.ts"), "export {};\n");
    writeFileSync(
      path.join(root, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          {
            name: "antigravity-mcp",
            source: { source: "github", repo: "PyModel/antigravity-mcp", ref: "stable" },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "node", args: ["scripts/launch-mcp.mjs"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "antigravity-mcp",
        version: "2.0.0",
        skills: "./skills",
        mcpServers: "./.codex-plugin/mcp.json",
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "npx", args: ["-y", "@pymodel/antigravity-mcp"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".agents", "plugins", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "antigravity-mcp", source: { path: "./" } }] }),
    );
    writeFileSync(
      path.join(root, "hooks", "hooks.json"),
      JSON.stringify({ modules: ["./register.js", "./missing.js"] }),
    );
    writeFileSync(
      path.join(root, "hooks", "register.js"),
      [
        'import fs from "node:fs";',
        "setInterval(() => {}, 1000);",
        'on("classic.SessionStart", () => {});',
        "$.fs.readFile('x');",
      ].join("\n"),
    );
    const errs = checkPluginManifests(root);
    expect(errs.some((e) => e.includes("export {}"))).toBe(true);
    expect(errs.some((e) => e.includes("userConfig.bad_flag"))).toBe(true);
    expect(errs.some((e) => e.includes('module "./missing.js"'))).toBe(true);
    expect(errs.some((e) => e.includes("node:* built-ins"))).toBe(true);
    expect(errs.some((e) => e.includes("setTimeout/setInterval"))).toBe(true);
    expect(errs.some((e) => e.includes("classic.* hooks"))).toBe(true);
    expect(errs.some((e) => e.includes("$.fs/$.process/$.http/$.env"))).toBe(true);
  });
  it("fetches paginated PR commits and reports failing commitlint messages", async () => {
    const pages: number[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const page = Number(url.searchParams.get("page"));
      pages.push(page);
      if (page === 1) {
        const items = Array.from({ length: 100 }, (_, i) => ({
          sha: `aaaaaaa${i}`,
          commit: { message: `chore: commit ${i}` },
        }));
        return new Response(JSON.stringify(items), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ sha: "bbbbbbb0", commit: { message: "bad commit message" } }]),
        { status: 200 },
      );
    };
    const commits = await fetchPrCommits({
      repo: "PyModel/antigravity-mcp",
      prNumber: 99,
      fetchFn,
    });
    expect(pages).toEqual([1, 2]);
    expect(commits).toHaveLength(101);
    const failures = lintCommitMessages(commits, (msg) =>
      msg.startsWith("chore:") ? { ok: true, output: "" } : { ok: false, output: "type missing" },
    );
    expect(failures).toEqual([
      { sha: "bbbbbbb", subject: "bad commit message", output: "type missing" },
    ]);
  });
  it("fails explicitly when GitHub PR commits pagination hits the 250-commit API limit", async () => {
    const cappedFetch: typeof fetch = async (input) => {
      const page = Number(new URL(String(input)).searchParams.get("page"));
      const count = page <= 2 ? 100 : 50;
      const items = Array.from({ length: count }, (_, i) => ({
        sha: `p${page}c${String(i).padStart(4, "0")}abcdef`,
        commit: { message: `chore: commit ${page}-${i}` },
      }));
      return new Response(JSON.stringify(items), { status: 200 });
    };

    await expect(
      fetchPrCommits({
        repo: "PyModel/antigravity-mcp",
        prNumber: 99,
        fetchFn: cappedFetch,
      }),
    ).rejects.toThrow(/250-commit/);

    await expect(
      fetchPrCommits({
        repo: "PyModel/antigravity-mcp",
        prNumber: 99,
        fetchFn: cappedFetch,
        expectedCount: 251,
      }),
    ).rejects.toThrow(/250-commit/);

    // Exact 250-commit PR when expectedCount confirms no commits were truncated.
    const exact = await fetchPrCommits({
      repo: "PyModel/antigravity-mcp",
      prNumber: 99,
      fetchFn: cappedFetch,
      expectedCount: 250,
    });
    expect(exact).toHaveLength(250);
  });

  it("lints the current commit list when a retarget left the event's count stale", async () => {
    const threeCommits: typeof fetch = async () =>
      new Response(
        JSON.stringify(
          ["aaaaaaa1", "bbbbbbb2", "ccccccc3"].map((sha) => ({
            sha,
            commit: { message: "fix: a change" },
          })),
        ),
        { status: 200 },
      );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const commits = await fetchPrCommits({
      repo: "PyModel/antigravity-mcp",
      prNumber: 155,
      fetchFn: threeCommits,
      expectedCount: 6,
    });
    expect(commits).toHaveLength(3);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/reported 6 commits.*lists 3 now/));
    warn.mockRestore();
  });

  it("rejects root, UID 0, and empty user components in Docker USER strings while allowing non-root user:group", () => {
    for (const bad of [
      "",
      "0",
      "0:0",
      "0:1000",
      "root",
      "root:root",
      "ROOT:node",
      ":node",
      " :1000",
    ]) {
      expect(isNonRootDockerUser(bad), `expected "${bad}" to be rejected`).toBe(false);
    }
    for (const good of ["node", "node:node", "1000", "1000:1000", "appuser:0"]) {
      expect(isNonRootDockerUser(good), `expected "${good}" to be accepted`).toBe(true);
    }
  });

  it("retries transient GitHub API failures in fetchPrCommits and rejects option-like git refs", async () => {
    let attempts = 0;
    const flakyFetch: typeof fetch = async () => {
      attempts++;
      if (attempts === 1) return new Response("service unavailable", { status: 503 });
      if (attempts === 2) throw new TypeError("transient network error");
      return new Response(
        JSON.stringify([{ sha: "1234567abcdef", commit: { message: "feat: retry works" } }]),
        { status: 200 },
      );
    };
    const commits = await fetchPrCommits({
      repo: "PyModel/antigravity-mcp",
      prNumber: 78,
      fetchFn: flakyFetch,
      retryDelayMs: 0,
    });
    expect(attempts).toBe(3);
    expect(commits).toEqual([{ sha: "1234567", message: "feat: retry works" }]);

    expect(() => readLocalGitCommits("--all", "HEAD", REPO_ROOT)).toThrow(/invalid git ref/i);
    expect(() => readLocalGitCommits("HEAD", "--format=raw", REPO_ROOT)).toThrow(
      /invalid git ref/i,
    );
  });
});

describe("agent rule files", () => {
  function ruleRoot(): string {
    const root = tempDir();
    writeFileSync(path.join(root, "AGENTS.md"), "# rules\n");
    return root;
  }

  it("accepts CLAUDE.md and GEMINI.md as symlinks to AGENTS.md", () => {
    const root = ruleRoot();
    symlinkSync("AGENTS.md", path.join(root, "CLAUDE.md"));
    symlinkSync("AGENTS.md", path.join(root, "GEMINI.md"));
    expect(checkAgentRuleFiles(root)).toEqual([]);
  });

  it("rejects a regular file, a wrong link target, and a missing alias", () => {
    const root = ruleRoot();
    writeFileSync(path.join(root, "CLAUDE.md"), "AGENTS.md");
    writeFileSync(path.join(root, "OTHER.md"), "# other\n");
    symlinkSync("OTHER.md", path.join(root, "GEMINI.md"));
    const errs = checkAgentRuleFiles(root);
    expect(errs).toHaveLength(2);
    expect(errs[0]).toMatch(/^CLAUDE\.md: must be a symlink to AGENTS\.md, found a regular file/);
    expect(errs[1]).toMatch(/^GEMINI\.md: must link to "AGENTS\.md", links to "OTHER\.md"/);

    rmSync(path.join(root, "GEMINI.md"));
    expect(checkAgentRuleFiles(root)[1]).toMatch(
      /^GEMINI\.md: missing; run `ln -sf AGENTS\.md GEMINI\.md`/,
    );
  });

  it("reports a missing AGENTS.md", () => {
    expect(checkAgentRuleFiles(tempDir())).toEqual(["AGENTS.md: missing shared agent rule file"]);
  });
});

describe("gitattributes guard", () => {
  it("accepts plugin-runtime/** -text, binary, safe post-rules, and custom -text macros", () => {
    for (const body of [
      "plugin-runtime/** -text\n",
      "/plugin-runtime/** -text\n",
      "plugin-runtime/** binary\n",
      "* text=auto\nplugin-runtime/** -text\n",
      "plugin-runtime/** -text\nplugin-runtime/** -binary\n",
      "plugin-runtime/** binary\nplugin-runtime/** -text\nplugin-runtime/** -binary\n",
      "plugin-runtime/** text\nplugin-runtime/** binary\n",
      '"plugin-runtime/**" -text\n',
      "plugin-runtime/** -text\n*.txt eol=crlf\n",
      "plugin-runtime/** -text\nplugin-runtime/[z-a]ndex.js text\n",
      "[attr]exact -text\nplugin-runtime/** exact\n",
    ]) {
      const root = tempDir();
      writeFileSync(path.join(root, ".gitattributes"), body);
      expect(checkGitAttributes(root), body).toEqual([]);
    }
  });

  it("rejects missing, commented, narrow, char-class/macro/quoted overridden, or standalone rules", () => {
    expect(checkGitAttributes(tempDir())[0]).toContain(".gitattributes: missing");
    for (const [label, body] of [
      ["literal unset value", "plugin-runtime/** text=unset\n"],
      ["commented out", "# plugin-runtime/** -text\n"],
      ["non-recursive single star", "plugin-runtime/* -text\n"],
      ["standalone -binary", "plugin-runtime/** -binary\n"],
      ["binary unset on same line", "plugin-runtime/** binary -binary\n"],
      ["binary unset on later rule", "plugin-runtime/** binary\nplugin-runtime/index.js -binary\n"],
      [
        "binary unspecified on later rule",
        "plugin-runtime/** binary\nplugin-runtime/index.js !binary\n",
      ],
      [
        "binary valued on later rule",
        "plugin-runtime/** binary\nplugin-runtime/index.js binary=v\n",
      ],
      ["custom macro unset", "[attr]exact -text\nplugin-runtime/** exact -exact\n"],
      ["nested macro inner unset", "[attr]outer binary\nplugin-runtime/** outer -binary\n"],
      ["quoted override pattern", 'plugin-runtime/** -text\n"plugin-runtime/index.js" text\n'],
      [
        "quoted octal escape override",
        'plugin-runtime/** -text\n"plugin-runtime/\\151ndex.js" text\n',
      ],
      ["standalone eol=crlf without -text", "*.txt eol=crlf\n"],
      ["overridden by * text=auto", "plugin-runtime/** -text\n* text=auto\n"],
      ["overridden by *.js text", "plugin-runtime/** -text\n*.js text\n"],
      [
        "overridden by char class [i]ndex.js",
        "plugin-runtime/** -text\nplugin-runtime/[i]ndex.js text\n",
      ],
      [
        "overridden by negated char class [!a]ndex.js",
        "plugin-runtime/** -text\nplugin-runtime/[!a]ndex.js text\n",
      ],
      ["overridden by redefined binary macro", "[attr]binary text\nplugin-runtime/** binary\n"],
      ["macro redefined after use", "plugin-runtime/** binary\n[attr]binary text\n"],
      [
        "POSIX character class",
        "plugin-runtime/** -text\nplugin-runtime/[[:alpha:]]ndex.js text\n",
      ],
      ["reset by !text", "plugin-runtime/** -text\nplugin-runtime/** !text\n"],
    ] as const) {
      const root = tempDir();
      writeFileSync(path.join(root, ".gitattributes"), body);
      expect(checkGitAttributes(root).length, label).toBeGreaterThan(0);
    }
  });
});
