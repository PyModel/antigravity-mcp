#!/usr/bin/env node
/**
 * Credits human contributors in Release Please pull requests, release commits,
 * `CHANGELOG.md`, and published GitHub Releases.
 *
 * Adds:
 *   1. Per-commit `@login` attribution next to commit links in release notes.
 *   2. A `### New Contributors` callout for first-time contributors.
 *   3. A `### Contributors` thank-you section covering code contributors,
 *      reviewers/maintainers, and linked issue reporters.
 *   4. A wrapped thank-you paragraph in the release PR commit message body.
 *
 * Runs with Node built-ins only (`fetch`), safe to invoke from `release.yml`
 * without `npm ci`.
 */
import { isMain } from "./is-main.mjs";
import {
  collectReviewersAndReporters,
  dedupeLogins,
  DEFAULT_API_BASE,
  encodeRefPath,
  findNewContributors,
  githubRequest,
  isBotLogin,
  parseClosingIssueNumbers,
  parsePrNumberFromSubject,
} from "./release-contributors-github.mjs";

export { dedupeLogins, isBotLogin };

const COMPARE_PAGES_CAP = 3;
const COMMIT_LIST_PAGES_CAP = 20;
const FALLBACK_COMMIT_FETCH_CAP = 50;
const COMMIT_BODY_MAX_LINE = 90;
const NOTES_DELIMITER = "---";
const NEW_CONTRIBUTORS_HEADING = "### New Contributors";
const CONTRIBUTORS_HEADING = "### Contributors";
const THANKS_PREFIX = "Thanks to ";

const GITHUB_NOREPLY_RE =
  /^(?:\d+\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)@users\.noreply\.github\.com$/i;
const CO_AUTHOR_RE = /^Co-authored-by:\s*(.+?)\s*<([^>]+)>\s*$/gim;
const COMMIT_LINK_RE = /(\(\[[0-9a-f]{7,40}\]\([^)]+\/commit\/([0-9a-f]{7,40})\)\))/gi;
const COMPARE_URL_RE = /\/compare\/([^\s)]+?)\.\.\.([^\s)]+)/;
const RELEASE_SUBJECT_RE = /^chore(?:\([^)]*\))?:\s*release\b/i;

/** Extracts verified human GitHub logins from `Co-authored-by:` noreply trailers. */
export function extractCoAuthorLogins(message) {
  if (typeof message !== "string" || !message) return [];
  const logins = [];
  for (const match of message.matchAll(CO_AUTHOR_RE)) {
    const email = match[2]?.trim() ?? "";
    const noreply = GITHUB_NOREPLY_RE.exec(email);
    if (!noreply) continue;
    const login = noreply[1];
    if (!isBotLogin(login)) logins.push(login);
  }
  return dedupeLogins(logins);
}

function formatMentionList(logins) {
  const list = dedupeLogins(logins, { sort: true }).map((u) => `@${u}`);
  if (list.length === 0) return "";
  if (list.length === 1) return list[0];
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(", ")}, and ${list.at(-1)}`;
}

/** Formats the thank-you sentence for one or more contributors. */
export function formatThankYouLine(contributors) {
  const mentions = formatMentionList(contributors);
  if (!mentions) return "";
  return `${THANKS_PREFIX}${mentions} for contributing to this release!`;
}

/** Formats a `### New Contributors` markdown block for first-time contributors. */
export function formatNewContributorsSection(newContributors) {
  if (!Array.isArray(newContributors) || newContributors.length === 0) return "";
  const seen = new Map();
  for (const entry of newContributors) {
    if (!entry?.login || isBotLogin(entry.login)) continue;
    const key = entry.login.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, {
        login: entry.login.trim().replace(/^@/, ""),
        prNumber: typeof entry.prNumber === "number" && entry.prNumber > 0 ? entry.prNumber : null,
      });
    }
  }
  if (seen.size === 0) return "";
  const sorted = [...seen.values()].sort((a, b) =>
    a.login.toLowerCase().localeCompare(b.login.toLowerCase()),
  );
  const bullets = sorted.map((item) =>
    item.prNumber
      ? `* @${item.login} made their first contribution in #${item.prNumber}`
      : `* @${item.login} made their first contribution`,
  );
  return `${NEW_CONTRIBUTORS_HEADING}\n\n${bullets.join("\n")}`;
}

/** Wraps plain text lines to stay under commitlint's 100-char body-max-line-length rule. */
export function wrapLine(text, maxWidth = COMMIT_BODY_MAX_LINE) {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  const lines = [];
  let current = words[0];
  for (let i = 1; i < words.length; i++) {
    const candidate = `${current} ${words[i]}`;
    if (candidate.length <= maxWidth) {
      current = candidate;
    } else {
      lines.push(current);
      current = words[i];
    }
  }
  lines.push(current);
  return lines.join("\n");
}

/** Extracts the `prevTag` from a release-please compare link (`.../compare/v1.0.0...v1.1.0`). */
export function parseCompareBaseTag(text) {
  if (typeof text !== "string") return null;
  const match = COMPARE_URL_RE.exec(text);
  return match ? match[1] : null;
}

/** Extracts all commit SHAs linked in release notes. */
export function extractReferencedCommitShas(text) {
  if (typeof text !== "string") return [];
  const shas = new Set();
  for (const match of text.matchAll(COMMIT_LINK_RE)) {
    shas.add(match[2].toLowerCase());
  }
  return [...shas];
}

function lookupCommitAuthors(commitAuthorsBySha, sha) {
  const lower = sha.toLowerCase();
  return commitAuthorsBySha.get(lower) ?? commitAuthorsBySha.get(lower.slice(0, 7)) ?? [];
}

function buildContributorsSection(contributors, extras = {}) {
  const lines = [];
  const mainLine = formatThankYouLine(contributors);
  if (mainLine) lines.push(mainLine);

  const reviewerMentions = formatMentionList(extras.reviewers ?? []);
  if (reviewerMentions) {
    lines.push(
      `Special thanks to ${reviewerMentions} for reviewing and merging PRs in this release.`,
    );
  }
  const reporterMentions = formatMentionList(extras.reporters ?? []);
  if (reporterMentions) {
    lines.push(
      `Special thanks to ${reporterMentions} for reporting issues addressed in this release.`,
    );
  }
  if (lines.length === 0) return "";
  return `${CONTRIBUTORS_HEADING}\n\n${lines.join("\n")}`;
}

/**
 * Adds per-commit `by @user` mentions, optional `### New Contributors`, and a
 * `### Contributors` thank-you section. Strictly idempotent across repeated runs.
 */
export function enrichReleaseNotes(notes, commitAuthorsBySha, contributors, extras = {}) {
  const normalized = String(notes ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!normalized) return normalized;

  const annotatedLines = normalized.split("\n").map((line) => {
    if (!/^\s*[*-]\s/.test(line)) return line;
    return line.replace(COMMIT_LINK_RE, (fullMatch, _group, sha, offset, whole) => {
      const after = whole.slice(offset + fullMatch.length);
      if (/^\s+by\s+@/i.test(after)) return fullMatch;
      const authors = dedupeLogins(lookupCommitAuthors(commitAuthorsBySha, sha));
      if (authors.length === 0) return fullMatch;
      return `${fullMatch} by ${authors.map((u) => `@${u}`).join(", ")}`;
    });
  });

  let body = annotatedLines.join("\n").trimEnd();
  // Strip any previously generated sections so updates stay idempotent and ordered.
  body = body
    .replace(/\n*### New Contributors\n[\s\S]*?(?=\n##|\n### |\s*$)/, "")
    .replace(/\n*### Contributors\n[\s\S]*?(?=\n##|\n### |\s*$)/, "")
    .trimEnd();

  const newSection = formatNewContributorsSection(extras.newContributors ?? []);
  const contribSection = buildContributorsSection(contributors, extras);
  const appended = [newSection, contribSection].filter(Boolean);
  if (appended.length > 0) {
    body = `${body}\n\n${appended.join("\n\n")}`;
  }
  return body.trim();
}

/** Enriches the notes block inside a release-please PR body while preserving `---` delimiters. */
export function enrichPullRequestBody(prBody, commitAuthorsBySha, contributors, extras = {}) {
  const raw = String(prBody ?? "").replace(/\r\n/g, "\n");
  const lines = raw.trim().split("\n");
  const first = lines.indexOf(NOTES_DELIMITER);
  if (first === -1) return raw;
  const last = lines.lastIndexOf(NOTES_DELIMITER);
  if (last === first) return raw;

  const header = lines.slice(0, first).join("\n").trim();
  const content = lines.slice(first + 1, last).join("\n");
  const footer = lines
    .slice(last + 1)
    .join("\n")
    .trim();
  const enriched = enrichReleaseNotes(content, commitAuthorsBySha, contributors, extras);
  return `${header}\n${NOTES_DELIMITER}\n\n\n${enriched}\n\n${NOTES_DELIMITER}\n${footer}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Enriches only the matching top version section in `CHANGELOG.md`, leaving older entries intact. */
export function enrichChangelogTopSection(
  changelog,
  version,
  commitAuthorsBySha,
  contributors,
  extras = {},
) {
  const text = String(changelog ?? "").replace(/\r\n/g, "\n");
  if (!text || !version) return text;
  const headingRe = new RegExp(`^#{2,3}\\s+\\[?${escapeRegExp(version)}\\]?(?:\\(|\\s|$)`, "m");
  const startMatch = headingRe.exec(text);
  if (!startMatch) return text;

  const startIdx = startMatch.index;
  const afterStart = text.slice(startIdx + startMatch[0].length);
  const nextMatch = /\n#{2,3}\s+\[?\d+\.\d+\.\d+/.exec(afterStart);
  const endIdx = nextMatch ? startIdx + startMatch[0].length + nextMatch.index : text.length;

  const section = text.slice(startIdx, endIdx);
  const enriched = enrichReleaseNotes(section, commitAuthorsBySha, contributors, extras);
  const prefix = text.slice(0, startIdx);
  const suffix = text.slice(endIdx);
  return `${prefix}${enriched}${suffix ? `\n${suffix.replace(/^\n*/, "\n")}` : "\n"}`;
}

/** Appends or refreshes a commitlint-safe wrapped thank-you paragraph in a release commit message. */
export function buildReleaseCommitMessage(currentMessage, contributors, extras = {}) {
  const normalized = String(currentMessage ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!normalized) return normalized;
  const allCredited = dedupeLogins(
    [...contributors, ...(extras.reviewers ?? []), ...(extras.reporters ?? [])],
    { sort: true },
  );
  const thankYou = formatThankYouLine(allCredited);
  if (!thankYou) return normalized;

  const [subject, ...rest] = normalized.split("\n");
  const existingBody = rest.join("\n").trim();
  const cleanedParagraphs = existingBody
    ? existingBody
        .split(/\n{2,}/)
        .map((p) => p.trim())
        .filter((p) => p && !p.startsWith(THANKS_PREFIX))
    : [];
  cleanedParagraphs.push(wrapLine(thankYou, COMMIT_BODY_MAX_LINE));
  return `${subject}\n\n${cleanedParagraphs.join("\n\n")}`;
}

/** Extracts version string (e.g. `2.4.2`) from a release-please heading or PR title. */
export function parseVersionFromText(text) {
  if (typeof text !== "string") return null;
  const heading = /^#{2,3}\s+\[?(\d+\.\d+\.\d+(?:-[^\s\]]+)?)\]?/m.exec(text);
  if (heading) return heading[1];
  const title = /\brelease\s+v?(\d+\.\d+\.\d+(?:-[^\s)]+)?)/i.exec(text);
  return title ? title[1] : null;
}

/** Collects per-commit authors, first-time contributors, reviewers, and issue reporters via GitHub API. */
export async function collectContributors({
  repo,
  baseTag,
  headRef,
  referencedShas = [],
  client,
  maxComparePages = COMPARE_PAGES_CAP,
  maxCommitListPages = COMMIT_LIST_PAGES_CAP,
  includeExtras = true,
  includeNewContributors = true,
}) {
  const commitMap = new Map();
  const prCache = new Map();
  const prNumbers = [];
  const earliestPrByAuthor = new Map();
  const commitClosingIssues = [];

  const getCachedPr = async (prNumber) => {
    if (prCache.has(prNumber)) return prCache.get(prNumber);
    try {
      const pr = await githubRequest(client, "GET", `/repos/${repo}/pulls/${prNumber}`);
      prCache.set(prNumber, pr);
      return pr;
    } catch (err) {
      if (err && typeof err === "object" && (err.status === 404 || err.status === 410)) {
        prCache.set(prNumber, null);
        return null;
      }
      throw err;
    }
  };

  const recordCommit = async (commitObj) => {
    const sha = typeof commitObj?.sha === "string" ? commitObj.sha.toLowerCase() : "";
    if (!sha || commitMap.has(sha)) return;
    const message = String(commitObj?.commit?.message ?? "");
    const subject = message.split(/\r?\n/, 1)[0] ?? "";
    const isReleaseCommit = RELEASE_SUBJECT_RE.test(subject);
    const prNumber = isReleaseCommit ? null : parsePrNumberFromSubject(subject);
    if (prNumber) prNumbers.push(prNumber);
    if (!isReleaseCommit) {
      for (const issueNum of parseClosingIssueNumbers(message, repo)) {
        commitClosingIssues.push(issueNum);
      }
    }

    const logins = [];
    if (commitObj?.author?.login && !isBotLogin(commitObj.author.login, commitObj.author.type)) {
      logins.push(commitObj.author.login);
    } else if (prNumber) {
      const pr = await getCachedPr(prNumber);
      if (pr?.user?.login && !isBotLogin(pr.user.login, pr.user.type)) {
        logins.push(pr.user.login);
      }
    }
    for (const coAuthor of extractCoAuthorLogins(message)) {
      logins.push(coAuthor);
    }

    const deduped = dedupeLogins(logins);
    if (prNumber && !isReleaseCommit) {
      for (const login of deduped) {
        const key = login.toLowerCase();
        const prev = earliestPrByAuthor.get(key);
        if (prev === undefined || prNumber < prev) earliestPrByAuthor.set(key, prNumber);
      }
    }
    commitMap.set(sha, { logins: deduped, isReleaseCommit });
  };

  if (baseTag && headRef) {
    let totalCommits = null;
    let baseCommitSha = null;
    let comparedCount = 0;
    let compareTruncated = false;

    for (let page = 1; page <= maxComparePages; page++) {
      const data = await githubRequest(
        client,
        "GET",
        `/repos/${repo}/compare/${encodeRefPath(baseTag)}...${encodeRefPath(headRef)}?per_page=100&page=${page}`,
      );
      if (page === 1) {
        if (typeof data?.total_commits === "number") totalCommits = data.total_commits;
        const mergeBase = data?.merge_base_commit?.sha ?? data?.base_commit?.sha;
        if (typeof mergeBase === "string" && mergeBase) baseCommitSha = mergeBase.toLowerCase();
      }
      const commits = Array.isArray(data?.commits) ? data.commits : [];
      comparedCount += commits.length;
      for (const c of commits) await recordCommit(c);
      if (commits.length < 100) break;
      if (page === maxComparePages) compareTruncated = true;
    }

    if (totalCommits !== null && comparedCount < totalCommits) {
      compareTruncated = true;
    }

    if (compareTruncated) {
      if (!baseCommitSha) {
        throw new Error(
          `Compare range ${baseTag}...${headRef} was truncated (${comparedCount}/${totalCommits ?? "unknown"} commits) and merge-base SHA is unavailable`,
        );
      }
      let reachedBase = false;
      for (let page = 1; page <= maxCommitListPages; page++) {
        const batch = await githubRequest(
          client,
          "GET",
          `/repos/${repo}/commits?sha=${encodeURIComponent(headRef)}&per_page=100&page=${page}`,
        );
        if (!Array.isArray(batch) || batch.length === 0) break;
        for (const c of batch) {
          const sha = typeof c?.sha === "string" ? c.sha.toLowerCase() : "";
          if (sha === baseCommitSha) {
            reachedBase = true;
            break;
          }
          await recordCommit(c);
        }
        if (reachedBase || batch.length < 100) break;
      }
      if (!reachedBase) {
        throw new Error(
          `Contributor range ${baseTag}...${headRef} exceeded ${maxCommitListPages} commit-list pages without reaching base commit ${baseCommitSha.slice(0, 7)}`,
        );
      }
    }
  }

  let fallbackFetches = 0;
  for (const rawSha of referencedShas) {
    const sha = rawSha.toLowerCase();
    if (commitMap.has(sha) || [...commitMap.keys()].some((k) => k.startsWith(sha))) continue;
    if (fallbackFetches >= FALLBACK_COMMIT_FETCH_CAP) break;
    fallbackFetches++;
    try {
      const commitObj = await githubRequest(
        client,
        "GET",
        `/repos/${repo}/commits/${encodeURIComponent(sha)}`,
      );
      await recordCommit(commitObj);
    } catch {
      // Ignore unresolvable SHA references.
    }
  }

  const commitAuthorsBySha = new Map();
  const allContributors = [];
  for (const [sha, info] of commitMap.entries()) {
    if (info.logins.length === 0) continue;
    commitAuthorsBySha.set(sha, info.logins);
    commitAuthorsBySha.set(sha.slice(0, 7), info.logins);
    if (!info.isReleaseCommit) {
      allContributors.push(...info.logins);
    }
  }

  const contributors = dedupeLogins(allContributors, { sort: true });
  let newContributors = [];
  let reviewers = [];
  let reporters = [];
  let prMeta = new Map();
  let issueMeta = new Map();

  if (includeExtras) {
    const [firstTimers, extraCredits] = await Promise.all([
      includeNewContributors
        ? findNewContributors({ repo, baseTag, contributors, earliestPrByAuthor, client })
        : Promise.resolve([]),
      collectReviewersAndReporters({
        repo,
        prNumbers,
        commitClosingIssues,
        codeContributors: contributors,
        prCache,
        client,
      }),
    ]);
    newContributors = firstTimers;
    reviewers = extraCredits.reviewers;
    reporters = extraCredits.reporters;
    prMeta = extraCredits.prMeta;
    issueMeta = extraCredits.issueMeta;
  }

  return {
    commitAuthorsBySha,
    contributors,
    newContributors,
    reviewers,
    reporters,
    prNumbers: [...new Set(prNumbers)].sort((a, b) => a - b),
    prMeta,
    issueMeta,
  };
}

/** Updates the Release PR body, `CHANGELOG.md`, and single release commit message on the PR branch. */
export async function creditReleasePullRequest({ repo, prNumber, client }) {
  const pr = await githubRequest(client, "GET", `/repos/${repo}/pulls/${prNumber}`);
  const headBranch = pr?.head?.ref;
  const baseBranch = pr?.base?.ref || "main";
  const currentBody = String(pr?.body ?? "");
  const version = parseVersionFromText(currentBody) ?? parseVersionFromText(pr?.title ?? "");
  const baseTag = parseCompareBaseTag(currentBody);
  const referencedShas = extractReferencedCommitShas(currentBody);

  const { commitAuthorsBySha, contributors, newContributors, reviewers, reporters } =
    await collectContributors({
      repo,
      baseTag,
      headRef: baseBranch,
      referencedShas,
      client,
    });
  const extras = { newContributors, reviewers, reporters };

  if (
    contributors.length === 0 &&
    reviewers.length === 0 &&
    reporters.length === 0 &&
    commitAuthorsBySha.size === 0
  ) {
    return {
      prUpdated: false,
      commitUpdated: false,
      contributors: [],
      newContributors: [],
      reviewers: [],
      reporters: [],
    };
  }

  let prUpdated = false;
  const nextBody = enrichPullRequestBody(currentBody, commitAuthorsBySha, contributors, extras);
  if (nextBody !== currentBody) {
    await githubRequest(client, "PATCH", `/repos/${repo}/pulls/${prNumber}`, { body: nextBody });
    prUpdated = true;
  }

  let commitUpdated = false;
  if (headBranch) {
    const refData = await githubRequest(
      client,
      "GET",
      `/repos/${repo}/git/ref/heads/${encodeRefPath(headBranch)}`,
    );
    const headSha = refData?.object?.sha;
    if (headSha) {
      const commitData = await githubRequest(
        client,
        "GET",
        `/repos/${repo}/git/commits/${headSha}`,
      );
      const currentMessage = String(commitData?.message ?? "");
      const nextMessage = buildReleaseCommitMessage(currentMessage, contributors, extras);

      let currentChangelog = null;
      let nextChangelog = null;
      try {
        const fileData = await githubRequest(
          client,
          "GET",
          `/repos/${repo}/contents/CHANGELOG.md?ref=${encodeURIComponent(headSha)}`,
        );
        if (typeof fileData?.content === "string") {
          currentChangelog = Buffer.from(fileData.content, "base64").toString("utf8");
          nextChangelog = enrichChangelogTopSection(
            currentChangelog,
            version,
            commitAuthorsBySha,
            contributors,
            extras,
          );
        }
      } catch (err) {
        if (!(err && typeof err === "object" && err.status === 404)) throw err;
        // CHANGELOG.md may not exist yet on an initial release.
      }

      const changelogChanged =
        currentChangelog !== null && nextChangelog !== null && nextChangelog !== currentChangelog;
      const messageChanged = nextMessage !== currentMessage;

      if (changelogChanged || messageChanged) {
        let nextTreeSha = commitData.tree.sha;
        if (changelogChanged) {
          const blob = await githubRequest(client, "POST", `/repos/${repo}/git/blobs`, {
            content: nextChangelog,
            encoding: "utf-8",
          });
          const tree = await githubRequest(client, "POST", `/repos/${repo}/git/trees`, {
            base_tree: commitData.tree.sha,
            tree: [{ path: "CHANGELOG.md", mode: "100644", type: "blob", sha: blob.sha }],
          });
          nextTreeSha = tree.sha;
        }
        const parents = Array.isArray(commitData.parents)
          ? commitData.parents.map((p) => p.sha)
          : [];
        const newCommit = await githubRequest(client, "POST", `/repos/${repo}/git/commits`, {
          message: nextMessage,
          tree: nextTreeSha,
          parents,
        });
        await githubRequest(
          client,
          "PATCH",
          `/repos/${repo}/git/refs/heads/${encodeRefPath(headBranch)}`,
          { sha: newCommit.sha, force: true },
        );
        commitUpdated = true;
      }
    }
  }

  return { prUpdated, commitUpdated, contributors, newContributors, reviewers, reporters };
}

/** Ensures a published GitHub Release body contains per-commit mentions, `New Contributors`, and `Contributors`. */
export async function creditPublishedRelease({ repo, releaseId, tagName, client }) {
  const apiPath = releaseId
    ? `/repos/${repo}/releases/${releaseId}`
    : `/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}`;
  const release = await githubRequest(client, "GET", apiPath);
  const resolvedTag = tagName || release?.tag_name;
  const currentBody = String(release?.body ?? "");
  let baseTag = parseCompareBaseTag(currentBody);
  if (!baseTag && resolvedTag) {
    const recent = await githubRequest(client, "GET", `/repos/${repo}/releases?per_page=10`);
    if (Array.isArray(recent)) {
      const idx = recent.findIndex((r) => r.tag_name === resolvedTag);
      const prev = idx >= 0 ? recent[idx + 1] : recent.find((r) => r.tag_name !== resolvedTag);
      baseTag = prev?.tag_name ?? null;
    }
  }

  const { commitAuthorsBySha, contributors, newContributors, reviewers, reporters } =
    await collectContributors({
      repo,
      baseTag,
      headRef: resolvedTag,
      referencedShas: extractReferencedCommitShas(currentBody),
      client,
    });
  const extras = { newContributors, reviewers, reporters };

  if (
    contributors.length === 0 &&
    reviewers.length === 0 &&
    reporters.length === 0 &&
    commitAuthorsBySha.size === 0
  ) {
    return {
      releaseUpdated: false,
      contributors: [],
      newContributors: [],
      reviewers: [],
      reporters: [],
    };
  }

  const nextBody = enrichReleaseNotes(currentBody, commitAuthorsBySha, contributors, extras);
  if (nextBody === currentBody.replace(/\r\n/g, "\n").trim()) {
    return { releaseUpdated: false, contributors, newContributors, reviewers, reporters };
  }

  await githubRequest(client, "PATCH", `/repos/${repo}/releases/${release.id}`, { body: nextBody });
  return { releaseUpdated: true, contributors, newContributors, reviewers, reporters };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const apiBase = process.env.GITHUB_API_URL || DEFAULT_API_BASE;
  if (!repo || !token) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
  }
  const client = { apiBase, token };

  if (process.env.PRS_CREATED === "true" && process.env.PR_JSON) {
    const prObj = JSON.parse(process.env.PR_JSON);
    if (typeof prObj?.number === "number" && prObj.number > 0) {
      const res = await creditReleasePullRequest({ repo, prNumber: prObj.number, client });
      console.log(
        `Credited release PR #${prObj.number}: prUpdated=${res.prUpdated} commitUpdated=${res.commitUpdated} ` +
          `contributors=${res.contributors.join(",") || "none"} ` +
          `new=${res.newContributors.map((c) => c.login).join(",") || "none"} ` +
          `reviewers=${res.reviewers.join(",") || "none"} ` +
          `reporters=${res.reporters.join(",") || "none"}`,
      );
    }
  }

  if (process.env.RELEASE_CREATED === "true") {
    const releaseId = process.env.RELEASE_ID ? Number(process.env.RELEASE_ID) : undefined;
    const tagName = process.env.TAG_NAME || undefined;
    if (releaseId || tagName) {
      const res = await creditPublishedRelease({ repo, releaseId, tagName, client });
      console.log(
        `Credited GitHub Release ${tagName ?? releaseId}: releaseUpdated=${res.releaseUpdated} ` +
          `contributors=${res.contributors.join(",") || "none"} ` +
          `new=${res.newContributors.map((c) => c.login).join(",") || "none"}`,
      );
    }
  }
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(`credit-release-contributors failed: ${err.message}`);
    process.exit(1);
  });
}
