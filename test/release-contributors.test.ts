import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildReleaseCommitMessage,
  collectContributors,
  creditPublishedRelease,
  creditReleasePullRequest,
  enrichChangelogTopSection,
  enrichPullRequestBody,
  enrichReleaseNotes,
  extractCoAuthorLogins,
  formatThankYouLine,
  isBotLogin,
  parseCompareBaseTag,
  wrapLine,
} from "../scripts/credit-release-contributors.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("scripts/credit-release-contributors.mjs", () => {
  it("filters bots and extracts human co-author logins from GitHub noreply emails", () => {
    expect(isBotLogin("github-actions[bot]")).toBe(true);
    expect(isBotLogin("dependabot[bot]")).toBe(true);
    expect(isBotLogin("alice", "Bot")).toBe(true);
    expect(isBotLogin("alice", "User")).toBe(false);
    expect(
      parseCompareBaseTag(
        "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.4.2) (2026-12-09)",
      ),
    ).toBe("v2.4.1");
    expect(
      parseCompareBaseTag(
        "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1-rc.1...v2.4.2)",
      ),
    ).toBe("v2.4.1-rc.1");

    const msg = [
      "feat: add widget",
      "",
      "Co-authored-by: Alice <12345+AliceDev@users.noreply.github.com>",
      "Co-authored-by: Bob <bob-user@users.noreply.github.com>",
      "Co-authored-by: Bot <41898282+github-actions[bot]@users.noreply.github.com>",
      "Co-authored-by: External <someone@example.com>",
    ].join("\n");
    expect(extractCoAuthorLogins(msg)).toEqual(["AliceDev", "bob-user"]);
  });

  it("formats thank-you lines and wraps release commit messages within commitlint limits", () => {
    expect(formatThankYouLine([])).toBe("");
    expect(formatThankYouLine(["alice"])).toBe(
      "Thanks to @alice for contributing to this release!",
    );
    expect(formatThankYouLine(["bob", "alice"])).toBe(
      "Thanks to @alice and @bob for contributing to this release!",
    );
    expect(formatThankYouLine(["carol", "alice", "bob"])).toBe(
      "Thanks to @alice, @bob, and @carol for contributing to this release!",
    );

    const many = Array.from({ length: 12 }, (_, i) => `contributor-number-${i + 1}`);
    const commitMsg = buildReleaseCommitMessage("chore(main): release 2.5.0", many);
    expect(commitMsg.startsWith("chore(main): release 2.5.0\n\n")).toBe(true);
    for (const line of commitMsg.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(95);
    }
    // Idempotent across repeated updates.
    expect(buildReleaseCommitMessage(commitMsg, many)).toBe(commitMsg);
    expect(wrapLine("short line", 40)).toBe("short line");

    // Passes the repository's actual commitlint configuration.
    const require = createRequire(import.meta.url);
    const commitlintBin = require.resolve("@commitlint/cli/cli.js");
    expect(() =>
      execFileSync(process.execPath, [commitlintBin], {
        cwd: REPO_ROOT,
        input: commitMsg,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 15_000,
        windowsHide: true,
      }),
    ).not.toThrow();
  });

  it("enriches release notes, PR body, and top CHANGELOG section idempotently", () => {
    const authors = new Map<string, string[]>([
      ["290f35c", ["elkaix"]],
      ["290f35cc1c9483bac195aa58cfcef39fce5ad22c", ["elkaix"]],
      ["abcdef1", ["alice", "bob"]],
      ["abcdef1234567890abcdef1234567890abcdef12", ["alice", "bob"]],
    ]);
    const notes = [
      "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.4.2) (2026-12-09)",
      "",
      "### Bug Fixes",
      "",
      "* fix one ([#112](https://github.com/PyModel/antigravity-mcp/issues/112)) ([290f35c](https://github.com/PyModel/antigravity-mcp/commit/290f35cc1c9483bac195aa58cfcef39fce5ad22c))",
      "* fix two ([#115](https://github.com/PyModel/antigravity-mcp/issues/115)) ([abcdef1](https://github.com/PyModel/antigravity-mcp/commit/abcdef1234567890abcdef1234567890abcdef12)), closes [#71](https://github.com/PyModel/antigravity-mcp/issues/71)",
    ].join("\n");

    const enriched = enrichReleaseNotes(notes, authors, ["elkaix", "alice", "bob"]);
    expect(enriched).toContain(
      "([290f35c](https://github.com/PyModel/antigravity-mcp/commit/290f35cc1c9483bac195aa58cfcef39fce5ad22c)) by @elkaix",
    );
    expect(enriched).toContain(
      "([abcdef1](https://github.com/PyModel/antigravity-mcp/commit/abcdef1234567890abcdef1234567890abcdef12)) by @alice, @bob, closes [#71]",
    );
    expect(enriched).toContain(
      "### Contributors\n\nThanks to @alice, @bob, and @elkaix for contributing to this release!",
    );
    // Idempotent.
    expect(enrichReleaseNotes(enriched, authors, ["elkaix", "alice", "bob"])).toBe(enriched);

    // PR body keeps release-please `---` delimiters intact.
    const prBody = [
      ":robot: I have created a release *beep* *boop*",
      "---",
      "",
      "",
      notes,
      "",
      "---",
      "This PR was generated with [Release Please](https://github.com/googleapis/release-please).",
    ].join("\n");
    const enrichedPr = enrichPullRequestBody(prBody, authors, ["elkaix", "alice", "bob"]);
    expect(enrichedPr.split("\n").filter((l) => l === "---")).toHaveLength(2);
    expect(enrichedPr).toContain("### Contributors");
    expect(enrichPullRequestBody(enrichedPr, authors, ["elkaix", "alice", "bob"])).toBe(enrichedPr);

    // Only top CHANGELOG.md section is touched; older sections remain untouched.
    const changelog = `# Changelog\n\n${notes}\n\n## [2.4.1](https://github.com/PyModel/antigravity-mcp/compare/v2.4.0...v2.4.1) (2026-12-08)\n\n### Bug Fixes\n\n* older fix ([1111111](https://github.com/PyModel/antigravity-mcp/commit/1111111111111111111111111111111111111111))\n`;
    const nextChangelog = enrichChangelogTopSection(changelog, "2.4.2", authors, [
      "elkaix",
      "alice",
      "bob",
    ]);
    expect(nextChangelog).toContain("### Contributors\n\nThanks to @alice, @bob, and @elkaix");
    expect(nextChangelog).toContain("* older fix ([1111111]");
    expect(nextChangelog).not.toContain("1111111111111111111111111111111111111111)) by @");
  });

  it("updates release PR body, CHANGELOG.md, and single release commit via GitHub API", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const prNotes = [
      "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.4.2) (2026-12-09)",
      "",
      "### Bug Fixes",
      "",
      "* harden ci runner ([#117](https://github.com/PyModel/antigravity-mcp/issues/117)) ([aaaaaaa](https://github.com/PyModel/antigravity-mcp/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa))",
    ].join("\n");
    const prBody = `:robot: I have created a release *beep* *boop*\n---\n\n\n${prNotes}\n\n---\nFooter`;
    const changelogB64 = Buffer.from(`# Changelog\n\n${prNotes}\n`, "utf8").toString("base64");

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body: parsedBody });

      if (method === "GET" && url.endsWith("/pulls/120")) {
        return jsonResponse({
          number: 120,
          title: "chore(main): release 2.4.2",
          body: prBody,
          head: { ref: "release-please--branches--main" },
          base: { ref: "main" },
        });
      }
      if (method === "GET" && url.includes("/compare/v2.4.1...main")) {
        return jsonResponse({
          commits: [
            {
              sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              author: { login: "crimson-paw9", type: "User" },
              commit: { message: "fix(ci): harden ci runner (#117)" },
            },
            {
              sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              author: null,
              commit: { message: "docs: clarify workflow (#118)" },
            },
            {
              sha: "cccccccccccccccccccccccccccccccccccccccc",
              author: { login: "github-actions[bot]", type: "Bot" },
              commit: { message: "chore(upstream): sync changelog (#114)" },
            },
          ],
        });
      }
      if (method === "GET" && url.endsWith("/pulls/118")) {
        return jsonResponse({ user: { login: "doc-helper", type: "User" }, body: "" });
      }
      if (method === "GET" && url.endsWith("/pulls/117")) {
        return jsonResponse({
          user: { login: "crimson-paw9", type: "User" },
          merged_by: { login: "elkaix", type: "User" },
          body: "Fixes #90",
        });
      }
      if (method === "GET" && url.includes("/reviews?per_page=100")) {
        return jsonResponse([]);
      }
      if (method === "GET" && url.endsWith("/issues/90")) {
        return jsonResponse({
          state: "closed",
          user: { login: "issue-finder", type: "User" },
        });
      }
      if (method === "GET" && url.includes("/commits?sha=v2.4.1&author=")) {
        return jsonResponse(url.includes("author=crimson-paw9") ? [] : [{ sha: "old1" }]);
      }
      if (method === "PATCH" && url.endsWith("/pulls/120")) {
        return jsonResponse({ number: 120 });
      }
      if (method === "GET" && url.endsWith("/git/ref/heads/release-please--branches--main")) {
        return jsonResponse({ object: { sha: "head111" } });
      }
      if (method === "GET" && url.endsWith("/git/commits/head111")) {
        return jsonResponse({
          sha: "head111",
          message: "chore(main): release 2.4.2",
          tree: { sha: "tree111" },
          parents: [{ sha: "main000" }],
        });
      }
      if (method === "GET" && url.includes("/contents/CHANGELOG.md?ref=head111")) {
        return jsonResponse({ content: changelogB64 });
      }
      if (method === "POST" && url.endsWith("/git/blobs")) {
        return jsonResponse({ sha: "blob222" });
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        return jsonResponse({ sha: "tree222" });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return jsonResponse({ sha: "commit222" });
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/release-please--branches--main")) {
        return jsonResponse({ object: { sha: "commit222" } });
      }
      return jsonResponse({ message: `unexpected ${method} ${url}` }, 404);
    };

    const res = await creditReleasePullRequest({
      repo: "PyModel/antigravity-mcp",
      prNumber: 120,
      client: { token: "test-token", fetchFn },
    });

    expect(res).toEqual({
      prUpdated: true,
      commitUpdated: true,
      contributors: ["crimson-paw9", "doc-helper"],
      newContributors: [{ login: "crimson-paw9", prNumber: 117 }],
      reviewers: ["elkaix"],
      reporters: ["issue-finder"],
    });
    const prPatch = calls.find((c) => c.method === "PATCH" && c.url.endsWith("/pulls/120"));
    expect((prPatch?.body as { body: string }).body).toContain("by @crimson-paw9");
    expect((prPatch?.body as { body: string }).body).toContain(
      "### New Contributors\n\n* @crimson-paw9 made their first contribution in #117",
    );
    expect((prPatch?.body as { body: string }).body).toContain(
      "Thanks to @crimson-paw9 and @doc-helper for contributing to this release!",
    );
    expect((prPatch?.body as { body: string }).body).toContain(
      "Special thanks to @elkaix for reviewing and merging PRs in this release.",
    );
    expect((prPatch?.body as { body: string }).body).toContain(
      "Special thanks to @issue-finder for reporting issues addressed in this release.",
    );
    const blobPost = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/blobs"));
    expect((blobPost?.body as { content: string }).content).toContain("by @crimson-paw9");
    expect((blobPost?.body as { content: string }).content).toContain("### New Contributors");
    const commitPost = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/commits"));
    expect((commitPost?.body as { message: string }).message).toBe(
      "chore(main): release 2.4.2\n\nThanks to @crimson-paw9, @doc-helper, @elkaix, and @issue-finder for contributing to this\nrelease!",
    );
  });

  it("enriches published GitHub Release notes idempotently", async () => {
    let patchedBody = "";
    const releaseBody = [
      "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.4.2) (2026-12-09)",
      "",
      "### Features",
      "",
      "* add contributor thanks ([ddddddd](https://github.com/PyModel/antigravity-mcp/commit/dddddddddddddddddddddddddddddddddddddddd))",
    ].join("\n");

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/releases/9001")) {
        return jsonResponse({ id: 9001, tag_name: "v2.4.2", body: releaseBody });
      }
      if (method === "GET" && url.includes("/compare/v2.4.1...v2.4.2")) {
        return jsonResponse({
          commits: [
            {
              sha: "dddddddddddddddddddddddddddddddddddddddd",
              author: { login: "elkaix", type: "User" },
              commit: { message: "feat(release): add contributor thanks" },
            },
          ],
        });
      }
      if (method === "PATCH" && url.endsWith("/releases/9001")) {
        patchedBody = (JSON.parse(String(init?.body)) as { body: string }).body;
        return jsonResponse({ id: 9001 });
      }
      return jsonResponse({ message: `unexpected ${method} ${url}` }, 404);
    };

    const res = await creditPublishedRelease({
      repo: "PyModel/antigravity-mcp",
      releaseId: 9001,
      tagName: "v2.4.2",
      client: { token: "test-token", fetchFn },
    });
    expect(res).toEqual({
      releaseUpdated: true,
      contributors: ["elkaix"],
      newContributors: [],
      reviewers: [],
      reporters: [],
    });
    expect(patchedBody).toContain("by @elkaix");
    expect(patchedBody).toContain("Thanks to @elkaix for contributing to this release!");
  });

  it("falls back to commit-list pagination when Compare API truncates, and throws if still truncated", async () => {
    const fetchTruncatedComplete: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/compare/v2.4.0...main")) {
        return jsonResponse({
          total_commits: 2,
          merge_base_commit: { sha: "0000000000000000000000000000000000000000" },
          commits: [
            {
              sha: "1111111111111111111111111111111111111111",
              author: { login: "alice", type: "User" },
              commit: { message: "feat: first" },
            },
          ],
        });
      }
      if (url.includes("/commits?sha=main") && url.includes("page=1")) {
        return jsonResponse([
          {
            sha: "2222222222222222222222222222222222222222",
            author: { login: "late-docs-author", type: "User" },
            commit: { message: "docs: beyond compare cap" },
          },
          {
            sha: "1111111111111111111111111111111111111111",
            author: { login: "alice", type: "User" },
            commit: { message: "feat: first" },
          },
          {
            sha: "0000000000000000000000000000000000000000",
            author: { login: "base-owner", type: "User" },
            commit: { message: "chore(main): release 2.4.0" },
          },
        ]);
      }
      return jsonResponse({ message: `unexpected ${url}` }, 404);
    };

    const full = await collectContributors({
      repo: "PyModel/antigravity-mcp",
      baseTag: "v2.4.0",
      headRef: "main",
      client: { token: "t", fetchFn: fetchTruncatedComplete, retryDelayMs: 0 },
    });
    expect(full.contributors).toEqual(["alice", "late-docs-author"]);

    // Exceeding commit-list cap without reaching merge-base throws instead of returning partial list.
    const fetchNeverReachesBase: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/compare/v2.4.0...main")) {
        return jsonResponse({
          total_commits: 500,
          merge_base_commit: { sha: "0000000000000000000000000000000000000000" },
          commits: [
            {
              sha: "1111111111111111111111111111111111111111",
              author: { login: "alice", type: "User" },
              commit: { message: "feat: one" },
            },
          ],
        });
      }
      if (url.includes("/commits?sha=main")) {
        return jsonResponse(
          Array.from({ length: 100 }, (_, i) => ({
            sha: `${String(i).padStart(40, "a")}`,
            author: { login: "alice", type: "User" },
            commit: { message: `fix: item ${i}` },
          })),
        );
      }
      return jsonResponse({ message: `unexpected ${url}` }, 404);
    };

    await expect(
      collectContributors({
        repo: "PyModel/antigravity-mcp",
        baseTag: "v2.4.0",
        headRef: "main",
        client: { token: "t", fetchFn: fetchNeverReachesBase, retryDelayMs: 0 },
        maxComparePages: 1,
        maxCommitListPages: 1,
      }),
    ).rejects.toThrow(/exceeded 1 commit-list pages/);
  });

  it("propagates transient 503 when reading CHANGELOG.md instead of silently skipping it, while allowing 404", async () => {
    const makeFetch =
      (changelogStatus: number): typeof fetch =>
      async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const notes =
          "## [2.4.2](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.4.2) (2026-12-09)\n\n* fix ([aaaaaaa](https://github.com/PyModel/antigravity-mcp/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa))";
        if (method === "GET" && url.endsWith("/pulls/120")) {
          return jsonResponse({
            number: 120,
            title: "chore(main): release 2.4.2",
            body: `:robot:\n---\n\n\n${notes}\n\n---\nFooter`,
            head: { ref: "release-please--branches--main" },
            base: { ref: "main" },
          });
        }
        if (method === "GET" && url.includes("/compare/v2.4.1...main")) {
          return jsonResponse({
            total_commits: 1,
            commits: [
              {
                sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                author: { login: "alice", type: "User" },
                commit: { message: "fix: one" },
              },
            ],
          });
        }
        if (method === "PATCH" && url.endsWith("/pulls/120")) return jsonResponse({ number: 120 });
        if (method === "GET" && url.includes("/git/ref/heads/"))
          return jsonResponse({ object: { sha: "head111" } });
        if (method === "GET" && url.endsWith("/git/commits/head111")) {
          return jsonResponse({
            sha: "head111",
            message: "chore(main): release 2.4.2",
            tree: { sha: "tree111" },
            parents: [{ sha: "main000" }],
          });
        }
        if (method === "GET" && url.includes("/contents/CHANGELOG.md")) {
          return jsonResponse({ message: `status ${changelogStatus}` }, changelogStatus);
        }
        if (method === "POST" && url.endsWith("/git/commits"))
          return jsonResponse({ sha: "commit222" });
        if (method === "PATCH" && url.includes("/git/refs/heads/"))
          return jsonResponse({ object: { sha: "commit222" } });
        return jsonResponse({ message: `unexpected ${method} ${url}` }, 404);
      };

    await expect(
      creditReleasePullRequest({
        repo: "PyModel/antigravity-mcp",
        prNumber: 120,
        client: { token: "t", fetchFn: makeFetch(503), retryDelayMs: 0 },
      }),
    ).rejects.toThrow(/HTTP 503/);

    const missingRes = await creditReleasePullRequest({
      repo: "PyModel/antigravity-mcp",
      prNumber: 120,
      client: { token: "t", fetchFn: makeFetch(404), retryDelayMs: 0 },
    });
    expect(missingRes.commitUpdated).toBe(true);
  });

  it("wires release.yml to run credit-release-contributors.mjs and build before tests", () => {
    const wf = readFileSync(path.join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
    expect(wf).toContain("scripts/credit-release-contributors.mjs");
    expect(wf).toContain("PRS_CREATED: ${{ steps.release.outputs.prs_created }}");
    expect(wf).toContain("RELEASE_CREATED: ${{ steps.release.outputs.release_created }}");
    const buildIdx = wf.indexOf("npm run build");
    const runTestsIdx = wf.indexOf("scripts/run-ci-tests.mjs");
    expect(buildIdx).toBeGreaterThan(-1);
    expect(runTestsIdx).toBeGreaterThan(buildIdx);
  });
});
