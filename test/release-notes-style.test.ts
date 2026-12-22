import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  enrichChangelogTopSection,
  enrichPullRequestBody,
  parseVersionFromText,
} from "../scripts/credit-release-contributors.mjs";
import {
  chooseReleaseConfig,
  DEFAULT_CONFIG,
  LARGE_FIX_SET,
  messagesSinceLastRelease,
  MINOR_CONFIG,
} from "../scripts/release-config.mjs";
import { formatThanks, shortenChange, styleReleaseNotes } from "../scripts/release-notes-style.mjs";
import { fixtureGit, lintCommitWithCli } from "./support.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPO = "https://github.com/PyModel/antigravity-mcp";
const issue = (n: number) => `([#${n}](${REPO}/issues/${n}))`;
const pull = (n: number) => `([#${n}](${REPO}/pull/${n}))`;
const sha = (c: string) => c.repeat(40);
const commit = (c: string) => `([${c.repeat(7)}](${REPO}/commit/${sha(c)}))`;
const authors = new Map([
  [sha("a"), ["elkaix"]],
  [sha("b"), ["alice", "elkaix"]],
]);
const maintainers = ["Elkaix"];

describe("one line of the release notes", () => {
  it.each([
    ["a maintainer's change", `${issue(180)} ${commit("a")}`, pull(180)],
    ["a change from outside", `${issue(131)} ${commit("b")}`, `${pull(131)} by @alice`],
    [
      "issue references after the commit",
      `${issue(175)} ${commit("a")}, refs [#148](${REPO}/issues/148) [#149](${REPO}/issues/149)`,
      pull(175),
    ],
    [
      "an issue in the title stays an issue",
      `${issue(148)} ${issue(156)} ${commit("a")}`,
      `${issue(148)} ${pull(156)}`,
    ],
    ["a commit without a pull request", commit("a"), commit("a")],
    [
      "names written before, for a commit nobody looked up",
      `${issue(9)} ${commit("c")} by @elkaix, @bob, closes [#7](${REPO}/issues/7)`,
      `${pull(9)} by @bob`,
    ],
  ])("%s", (_name, tail, expected) => {
    const line = `* **daemon:** keep \`a, by @b\` apart ${tail}`;
    const short = shortenChange(line, authors, maintainers);
    expect(short).toBe(`* **daemon:** keep \`a, by @b\` apart ${expected}`);
  });

  it("does not touch headings, breaking-change notes or lines in the new style", () => {
    for (const line of [
      `## [2.14.0](${REPO}/compare/v2.13.0...v2.14.0) (2026-12-22)`,
      `* adopt SDK v2 ${issue(73)}`,
      `* **daemon:** text ${pull(180)} by @alice`,
    ]) {
      expect(shortenChange(line, authors, maintainers)).toBe(line);
    }
  });
});

describe("the thank-you section", () => {
  it("is one section, and is absent when only maintainers took part", () => {
    expect(
      formatThanks(["elkaix", "alice"], {
        reviewers: ["elkaix"],
        reporters: ["dave", "carol"],
        newContributors: [
          { login: "alice", prNumber: 131 },
          { login: "elkaix", prNumber: 1 },
        ],
        maintainers,
      }),
    ).toBe(
      "### Thanks\n\nThanks to @alice for contributing and @carol and @dave for reporting issues.\n\n" +
        "* @alice made their first contribution in #131",
    );
    expect(formatThanks(["elkaix"], { reviewers: ["elkaix"], maintainers })).toBe("");
  });
});

describe("the notes of a release", () => {
  const raw = [
    `## [2.14.0](${REPO}/compare/v2.13.0...v2.14.0) (2026-12-22)`,
    "",
    "",
    "### Bug Fixes",
    "",
    `* **daemon:** one ${issue(180)} ${commit("a")}`,
    `* **bridge:** two ${issue(131)} ${commit("b")}`,
  ].join("\n");
  const styled = [
    `## [2.14.0](${REPO}/compare/v2.13.0...v2.14.0) (2026-12-22)`,
    "",
    "### Bug Fixes",
    "",
    `* **daemon:** one ${pull(180)}`,
    `* **bridge:** two ${pull(131)} by @alice`,
    "",
    "### Thanks",
    "",
    "Thanks to @alice for contributing.",
  ].join("\n");
  const style = (notes: string) => styleReleaseNotes(notes, authors, ["alice"], { maintainers });

  it("get the style once, also from notes with the old credit sections", () => {
    expect(style(raw)).toBe(styled);
    expect(style(styled)).toBe(styled);
    const old = `${raw}\n\n### New Contributors\n\n* @x made it\n\n### Contributors\n\nThanks to @elkaix!`;
    expect(style(old)).toBe(styled);
  });

  it("stay readable for release-please in the pull request", () => {
    const body = `Intro.\n---\n\n\n${raw}\n\n---\nFooter.`;
    const next = enrichPullRequestBody(body, authors, ["alice"], { maintainers });
    // release-please takes what is between the first and the last `---` line as the notes
    // of the GitHub release, and reads the version from their first heading.
    const lines = next.split("\n");
    const notes = lines.slice(lines.indexOf("---") + 1, lines.lastIndexOf("---")).join("\n");
    expect(notes.trim()).toBe(styled);
    expect(/^#{2,} \[?(\d+\.\d+\.\d+[^\]]*)\]?/.exec(notes.trim())?.[1]).toBe("2.14.0");
    expect(next.startsWith("Intro.\n\n---\n")).toBe(true);
    expect(enrichPullRequestBody(next, authors, ["alice"], { maintainers })).toBe(next);
  });

  it("leave the changelog of older releases alone", () => {
    const older = `## [2.13.0](${REPO}/compare/v2.12.0...v2.13.0) (2026-12-16)\n\n\n### Features\n\n* x ${issue(1)} ${commit("a")} by @elkaix\n`;
    const next = enrichChangelogTopSection(
      `# Changelog\n\n${raw}\n\n${older}`,
      "2.14.0",
      authors,
      ["alice"],
      { maintainers },
    );
    expect(next).toBe(`# Changelog\n\n${styled}\n\n${older}`);
  });
});

describe("the size of the next release", () => {
  const temps: string[] = [];
  afterEach(() => {
    for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const fixes = (n: number) => Array.from({ length: n }, (_, i) => `fix(area${i}): x (#${i})`);

  it("is a minor version from five fixes on", () => {
    const others = ["feat: a", "docs: b", "test: c", "chore(release): v2.13.0", "fixup! d"];
    expect(chooseReleaseConfig([...fixes(LARGE_FIX_SET - 1), ...others])).toBe(DEFAULT_CONFIG);
    expect(chooseReleaseConfig([...fixes(LARGE_FIX_SET), ...others])).toBe(MINOR_CONFIG);
  });

  it.each([
    "feat!: drop Node 20",
    "fix(api)!: rename a field",
    "fix: rename a field\n\nBREAKING CHANGE: the old name is gone",
    "fix: rename a field\n\nBREAKING-CHANGE:\nthe old name is gone",
  ])("stays with the normal rules after %j", (message) => {
    expect(chooseReleaseConfig([...fixes(LARGE_FIX_SET), message])).toBe(DEFAULT_CONFIG);
  });

  it("does not take prose about breaking changes for one", () => {
    const prose = "docs: versions\n\nBREAKING CHANGE still gives a major version.";
    expect(chooseReleaseConfig([...fixes(LARGE_FIX_SET), prose])).toBe(MINOR_CONFIG);
  });

  it("counts from the released version, and nothing before its tag exists", () => {
    const root = mkdtempSync(path.join(tmpdir(), "agy-release-size-"));
    temps.push(root);
    const release = (version: string) =>
      writeFileSync(path.join(root, ".release-please-manifest.json"), `{".": "${version}"}`);
    fixtureGit(root, ["init", "-q"]);
    fixtureGit(root, ["config", "user.name", "Test"]);
    fixtureGit(root, ["config", "user.email", "test@example.test"]);
    release("1.2.3");
    fixtureGit(root, ["add", "."]);
    fixtureGit(root, ["commit", "-qm", "fix: old"]);
    fixtureGit(root, ["tag", "v1.2.3"]);
    fixtureGit(root, ["commit", "-q", "--allow-empty", "-m", "fix: new\n\nBody."]);
    expect(messagesSinceLastRelease(root)).toEqual(["fix: new\n\nBody."]);
    release("1.3.0");
    expect(messagesSinceLastRelease(root)).toEqual([]);
  });

  it("uses two configs that differ only in the version rule", () => {
    const read = (name: string) =>
      JSON.parse(readFileSync(path.join(ROOT, name), "utf8")) as Record<string, unknown>;
    const { versioning, ...minor } = read(MINOR_CONFIG);
    expect(versioning).toBe("always-bump-minor");
    expect(minor).toEqual(read(DEFAULT_CONFIG));
    // Without it, a repeated run reports no pull request, and the steps after it do nothing.
    expect(minor["always-update"]).toBe(true);
  });

  it("is chosen in the release workflow, with the whole history", () => {
    const wf = readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf8");
    const job = wf.slice(wf.indexOf("\n  version:"), wf.indexOf("\n  publish:"));
    expect(job).toContain("fetch-depth: 0");
    expect(job).toContain("run: node scripts/release-config.mjs");
    expect(job).toContain("config-file: ${{ steps.size.outputs.config }}");
    // The second run needs the same version of the action, and the heading of the changelog.
    const pins = [...job.matchAll(/release-please-action@(\S+)/g)].map((m) => m[1]);
    expect(pins).toEqual([pins[0], pins[0]]);
    expect(job.match(/skip-github-release: true/g)).toHaveLength(1);
    const heading = /contains\(steps\.release\.outputs\.pr, '(.+)'\)/.exec(job)?.[1];
    expect(readFileSync(path.join(ROOT, "CHANGELOG.md"), "utf8")).toContain(`\n${heading}\n`);
    const printed = execFileSync(process.execPath, ["scripts/release-config.mjs"], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: "" },
    });
    expect(printed).toMatch(
      /commits since the last release: release-please-config(\.minor)?\.json/,
    );
  });
});

it("the release title passes commitlint, and the bot reads the version from it", async () => {
  const pattern = (
    JSON.parse(readFileSync(path.join(ROOT, DEFAULT_CONFIG), "utf8")) as Record<string, string>
  )["pull-request-title-pattern"]!;
  const title = pattern.replace("${version}", "2.14.0");
  expect(title).toBe("chore(release): v2.14.0");
  expect(parseVersionFromText(title)).toBe("2.14.0");
  expect(parseVersionFromText("chore(main): release 2.13.0")).toBe("2.13.0");
  await expect(lintCommitWithCli(title, ROOT)).resolves.toBeUndefined();
}, 20_000);
