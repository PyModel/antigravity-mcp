import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildReleaseCommitMessage,
  enrichReleaseNotes,
  formatNewContributorsSection,
} from "../scripts/credit-release-contributors.mjs";
import {
  buildReleaseComment,
  hasReleaseMarker,
  notifyReleasedItems,
  releaseMarker,
} from "../scripts/notify-release-prs.mjs";
import {
  collectReviewersAndReporters,
  findNewContributors,
  parseClosingIssueNumbers,
} from "../scripts/release-contributors-github.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("release bot enhancements: new contributors, reviewers, reporters, and notifications", () => {
  it("extracts only same-repo closing issue numbers and ignores cross-repo references", () => {
    const body = [
      "Closes #12, fixes #34",
      "Resolves: PyModel/antigravity-mcp#56",
      "Fixed https://github.com/PyModel/antigravity-mcp/issues/78",
      "Fixes other-org/other-repo#99",
      "Closes https://github.com/other-org/other-repo/issues/101",
    ].join("\n");
    expect(parseClosingIssueNumbers(body, "PyModel/antigravity-mcp")).toEqual([12, 34, 56, 78]);
  });

  it("renders New Contributors, reviewers, and reporters idempotently and passes commitlint", () => {
    expect(
      formatNewContributorsSection([
        { login: "bob", prNumber: null },
        { login: "alice", prNumber: 115 },
        { login: "alice", prNumber: 118 },
        { login: "github-actions[bot]", prNumber: 114 },
      ]),
    ).toBe(
      [
        "### New Contributors",
        "",
        "* @alice made their first contribution in #115",
        "* @bob made their first contribution",
      ].join("\n"),
    );

    const authors = new Map<string, string[]>([
      ["aaaaaaa", ["alice"]],
      ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", ["alice"]],
    ]);
    const notes = [
      "## [2.6.0](https://github.com/PyModel/antigravity-mcp/compare/v2.5.0...v2.6.0) (2026-12-10)",
      "",
      "### Features",
      "",
      "* add feature ([#115](https://github.com/PyModel/antigravity-mcp/issues/115)) ([aaaaaaa](https://github.com/PyModel/antigravity-mcp/commit/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa))",
    ].join("\n");
    const extras = {
      newContributors: [{ login: "alice", prNumber: 115 }],
      reviewers: ["elkaix"],
      reporters: ["bug-reporter"],
    };
    const once = enrichReleaseNotes(notes, authors, ["alice"], extras);
    expect(once).toContain(
      "### New Contributors\n\n* @alice made their first contribution in #115",
    );
    expect(once).toContain("Thanks to @alice for contributing to this release!");
    expect(once).toContain(
      "Special thanks to @elkaix for reviewing and merging PRs in this release.",
    );
    expect(once).toContain(
      "Special thanks to @bug-reporter for reporting issues addressed in this release.",
    );
    expect(enrichReleaseNotes(once, authors, ["alice"], extras)).toBe(once);

    const commitMsg = buildReleaseCommitMessage("chore(main): release 2.6.0", ["alice"], extras);
    expect(commitMsg).toContain("@alice");
    expect(commitMsg).toContain("@bug-reporter");
    expect(commitMsg).toContain("@elkaix");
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

  it("identifies first-time contributors before baseTag and propagates non-404 API errors", async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("author=new-user")) return jsonResponse([]);
      if (url.includes("author=returning-user")) return jsonResponse([{ sha: "prev123" }]);
      return jsonResponse({ message: "server error" }, 503);
    };

    const found = await findNewContributors({
      repo: "PyModel/antigravity-mcp",
      baseTag: "v2.5.0",
      contributors: ["returning-user", "new-user"],
      earliestPrByAuthor: new Map([["new-user", 121]]),
      client: { token: "t", fetchFn, retryDelayMs: 0 },
    });
    expect(found).toEqual([{ login: "new-user", prNumber: 121 }]);

    await expect(
      findNewContributors({
        repo: "PyModel/antigravity-mcp",
        baseTag: "v2.5.0",
        contributors: ["flaky-user"],
        client: { token: "t", fetchFn, retryDelayMs: 0 },
      }),
    ).rejects.toThrow(/HTTP 503/);
  });

  it("collects human PR reviewers, mergers, and linked issue reporters while filtering bots and self-reviews", async () => {
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/pulls/121")) {
        return jsonResponse({
          user: { login: "alice", type: "User" },
          merged_by: { login: "elkaix", type: "User" },
          body: "Fixes #45 and closes other-org/other-repo#999",
        });
      }
      if (url.includes("/pulls/121/reviews")) {
        return jsonResponse([
          { state: "APPROVED", user: { login: "reviewer-1", type: "User" } },
          { state: "COMMENTED", user: { login: "alice", type: "User" } }, // self-comment ignored
          { state: "COMMENTED", user: { login: "coderabbitai[bot]", type: "Bot" } },
          { state: "DISMISSED", user: { login: "dismissed-user", type: "User" } },
        ]);
      }
      if (url.endsWith("/issues/45")) {
        return jsonResponse({
          state: "closed",
          user: { login: "reporter-1", type: "User" },
        });
      }
      return jsonResponse({ message: `unexpected ${url}` }, 404);
    };

    const res = await collectReviewersAndReporters({
      repo: "PyModel/antigravity-mcp",
      prNumbers: [121],
      codeContributors: ["alice"],
      client: { token: "t", fetchFn, retryDelayMs: 0 },
    });
    expect(res.reviewers).toEqual(["elkaix", "reviewer-1"]);
    expect(res.reporters).toEqual(["reporter-1"]);
    expect(res.prMeta.get(121)).toEqual({ author: "alice", closingIssues: [45] });
    expect(res.issueMeta.get(45)).toEqual({ reporter: "reporter-1", state: "closed" });
  });

  it("posts idempotent post-publish thank-you comments on human PRs and closed issues, skipping bots/open/already-marked", async () => {
    const posted: Array<{ url: string; body: string }> = [];
    const marker = releaseMarker("v2.6.0");
    expect(hasReleaseMarker([{ body: `${marker}\nReleased!` }], "v2.6.0")).toBe(true);
    expect(
      buildReleaseComment({
        tagName: "v2.6.0",
        releaseUrl: "https://github.com/PyModel/antigravity-mcp/releases/tag/v2.6.0",
        packageName: "@pymodel/antigravity-mcp",
        version: "2.6.0",
        recipient: "alice",
        kind: "pr",
      }),
    ).toContain("Thank you @alice for contributing to this release.");

    const fetchFn: typeof fetch = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/releases/tags/v2.6.0")) {
        return jsonResponse({
          tag_name: "v2.6.0",
          html_url: "https://github.com/PyModel/antigravity-mcp/releases/tag/v2.6.0",
          body: "## [2.6.0](https://github.com/PyModel/antigravity-mcp/compare/v2.5.0...v2.6.0)",
        });
      }
      if (method === "GET" && url.includes("/compare/v2.5.0...v2.6.0")) {
        return jsonResponse({
          total_commits: 3,
          commits: [
            {
              sha: "1111111111111111111111111111111111111111",
              author: { login: "alice", type: "User" },
              commit: { message: "feat: ship thing (#201)" },
            },
            {
              sha: "2222222222222222222222222222222222222222",
              author: { login: "bob", type: "User" },
              commit: { message: "fix: already notified (#202)" },
            },
            {
              sha: "3333333333333333333333333333333333333333",
              author: { login: "github-actions[bot]", type: "Bot" },
              commit: { message: "chore(upstream): bot sync (#203)" },
            },
          ],
        });
      }
      if (method === "GET" && url.endsWith("/pulls/201")) {
        return jsonResponse({
          user: { login: "alice", type: "User" },
          body: "Closes #301\nRefs #302\nFixes #302",
        });
      }
      if (method === "GET" && url.endsWith("/pulls/202")) {
        return jsonResponse({ user: { login: "bob", type: "User" }, body: "" });
      }
      if (method === "GET" && url.endsWith("/pulls/203")) {
        return jsonResponse({ user: { login: "github-actions[bot]", type: "Bot" }, body: "" });
      }
      if (method === "GET" && url.includes("/reviews")) return jsonResponse([]);
      if (method === "GET" && url.endsWith("/issues/301")) {
        return jsonResponse({ state: "closed", user: { login: "carol", type: "User" } });
      }
      if (method === "GET" && url.endsWith("/issues/302")) {
        return jsonResponse({ state: "open", user: { login: "dave", type: "User" } });
      }
      if (method === "GET" && url.includes("/issues/201/comments")) return jsonResponse([]);
      if (method === "GET" && url.includes("/issues/202/comments")) {
        return jsonResponse([{ body: `${marker}\nalready posted` }]);
      }
      if (method === "GET" && url.includes("/issues/301/comments")) return jsonResponse([]);
      if (method === "POST" && url.endsWith("/comments")) {
        const body = (JSON.parse(String(init?.body)) as { body: string }).body;
        posted.push({ url, body });
        return jsonResponse({ id: posted.length }, 201);
      }
      return jsonResponse({ message: `unexpected ${method} ${url}` }, 404);
    };

    const res = await notifyReleasedItems({
      repo: "PyModel/antigravity-mcp",
      tagName: "v2.6.0",
      version: "2.6.0",
      client: { token: "t", fetchFn, retryDelayMs: 0 },
    });
    expect(res).toEqual({
      tagName: "v2.6.0",
      notifiedPrs: [201],
      notifiedIssues: [301],
      skipped: [202, 203, 302],
    });
    expect(posted).toHaveLength(2);
    expect(posted[0]?.url).toContain("/issues/201/comments");
    expect(posted[0]?.body).toContain(marker);
    expect(posted[0]?.body).toContain("@alice");
    expect(posted[1]?.url).toContain("/issues/301/comments");
    expect(posted[1]?.body).toContain("@carol");
  });

  it("configures release-please-config.json changelog sections and GitHub App token fallback in workflows", () => {
    const rpConfig = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "release-please-config.json"), "utf8"),
    ) as { "changelog-sections": Array<{ type: string; hidden: boolean }> };
    const visible = new Set(
      rpConfig["changelog-sections"].filter((s) => !s.hidden).map((s) => s.type),
    );
    for (const t of ["feat", "fix", "perf", "revert", "docs", "refactor", "ci"]) {
      expect(visible.has(t), `expected changelog section ${t} to be visible`).toBe(true);
    }

    const releaseWf = readFileSync(path.join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
    const syncWf = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/sync-agy-upstream.yml"),
      "utf8",
    );
    for (const [name, wf] of [
      ["release.yml", releaseWf],
      ["sync-agy-upstream.yml", syncWf],
    ]) {
      expect(wf, `${name} must use SHA-pinned create-github-app-token`).toMatch(
        /actions\/create-github-app-token@[0-9a-f]{40}/,
      );
      const mintSteps = wf.split("- name: Mint release bot token").length - 1;
      expect(mintSteps, `${name} must mint the bot token`).toBeGreaterThan(0);
      expect(wf, `${name} must not mint on the client ID alone`).not.toContain(
        "if: vars.RELEASE_BOT_CLIENT_ID != ''",
      );
      expect(
        wf.split("if: steps.bot_creds.outputs.ready == 'true'").length - 1,
        `${name} must mint only after checking both bot credentials`,
      ).toBe(mintSteps);
      expect(
        wf.split('if [[ -n "$CLIENT_ID" && -n "$PRIVATE_KEY" ]]; then').length - 1,
        `${name} must require both RELEASE_BOT_CLIENT_ID and RELEASE_BOT_PRIVATE_KEY`,
      ).toBe(mintSteps);
      expect(wf, `${name} must fall back to secrets.GITHUB_TOKEN`).toContain(
        "steps.bot_token.outputs.token || secrets.GITHUB_TOKEN",
      );
    }
    expect(releaseWf).toContain("notify-contributors:");
    expect(releaseWf).toContain("scripts/notify-release-prs.mjs");
  });
});
