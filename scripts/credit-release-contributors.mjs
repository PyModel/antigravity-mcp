#!/usr/bin/env node
/**
 * Credits human contributors in Release Please pull requests, release commits,
 * `CHANGELOG.md`, and published GitHub Releases.
 *
 * Adds:
 *   1. Per-commit `@login` attribution next to commit links in release notes.
 *   2. A `### Contributors` thank-you section listing all human contributors
 *      whose commits landed in the release range.
 *   3. A wrapped thank-you paragraph in the release PR commit message body.
 *
 * Runs with Node built-ins only (`fetch`), safe to invoke from `release.yml`
 * without `npm ci`.
 */
import { isMain } from "./is-main.mjs";

const DEFAULT_API_BASE = "https://api.github.com";
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const COMPARE_PAGES_CAP = 3;
const COMMIT_LIST_PAGES_CAP = 20;
const FALLBACK_COMMIT_FETCH_CAP = 50;
const COMMIT_BODY_MAX_LINE = 90;
const NOTES_DELIMITER = "---";
const CONTRIBUTORS_HEADING = "### Contributors";
const THANKS_PREFIX = "Thanks to ";

const BOT_LOGINS = new Set([
  "github-actions",
  "github-actions[bot]",
  "release-please",
  "release-please[bot]",
  "dependabot",
  "dependabot[bot]",
  "renovate",
  "renovate[bot]",
  "coderabbitai",
  "coderabbitai[bot]",
]);

const GITHUB_NOREPLY_RE =
  /^(?:\d+\+)?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)@users\.noreply\.github\.com$/i;
const CO_AUTHOR_RE = /^Co-authored-by:\s*(.+?)\s*<([^>]+)>\s*$/gim;
const COMMIT_LINK_RE = /(\(\[[0-9a-f]{7,40}\]\([^)]+\/commit\/([0-9a-f]{7,40})\)\))/gi;
const COMPARE_URL_RE = /\/compare\/([^\s)]+?)\.\.\.([^\s)]+)/;
const PR_NUM_SUFFIX_RE = /\(#(\d+)\)\s*$/;
const RELEASE_SUBJECT_RE = /^chore(?:\([^)]*\))?:\s*release\b/i;

/** Returns true when a GitHub login belongs to an automated bot account. */
export function isBotLogin(login, type) {
  if (type && String(type).toLowerCase() === "bot") return true;
  if (typeof login !== "string") return true;
  const trimmed = login.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return lower.endsWith("[bot]") || BOT_LOGINS.has(lower);
}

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

/** Case-insensitively deduplicates GitHub logins while preserving first-seen casing. */
export function dedupeLogins(logins, { sort = false } = {}) {
  const seen = new Map();
  for (const raw of logins) {
    if (typeof raw !== "string") continue;
    const login = raw.trim().replace(/^@/, "");
    if (!login || isBotLogin(login)) continue;
    const key = login.toLowerCase();
    if (!seen.has(key)) seen.set(key, login);
  }
  const list = [...seen.values()];
  if (sort) list.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return list;
}

/** Formats the thank-you sentence for one or more contributors. */
export function formatThankYouLine(contributors) {
  const list = dedupeLogins(contributors, { sort: true }).map((u) => `@${u}`);
  if (list.length === 0) return "";
  if (list.length === 1) {
    return `${THANKS_PREFIX}${list[0]} for contributing to this release!`;
  }
  if (list.length === 2) {
    return `${THANKS_PREFIX}${list[0]} and ${list[1]} for contributing to this release!`;
  }
  const head = list.slice(0, -1).join(", ");
  const last = list.at(-1);
  return `${THANKS_PREFIX}${head}, and ${last} for contributing to this release!`;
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

/**
 * Adds per-commit `by @user` mentions and a `### Contributors` thank-you section
 * to a release-notes block. Strictly idempotent across repeated runs.
 */
export function enrichReleaseNotes(notes, commitAuthorsBySha, contributors) {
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
  const thankYou = formatThankYouLine(contributors);
  if (!thankYou) return body;

  const section = `${CONTRIBUTORS_HEADING}\n\n${thankYou}`;
  const existingRe = /\n*### Contributors\n[\s\S]*?(?=\n##|\n### |\s*$)/;
  if (existingRe.test(body)) {
    body = body.replace(existingRe, `\n\n${section}`);
  } else {
    body = `${body}\n\n${section}`;
  }
  return body.trim();
}

/** Enriches the notes block inside a release-please PR body while preserving `---` delimiters. */
export function enrichPullRequestBody(prBody, commitAuthorsBySha, contributors) {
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
  const enriched = enrichReleaseNotes(content, commitAuthorsBySha, contributors);
  return `${header}\n${NOTES_DELIMITER}\n\n\n${enriched}\n\n${NOTES_DELIMITER}\n${footer}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function encodeRefPath(ref) {
  return String(ref)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Enriches only the matching top version section in `CHANGELOG.md`, leaving older entries intact. */
export function enrichChangelogTopSection(changelog, version, commitAuthorsBySha, contributors) {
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
  const enriched = enrichReleaseNotes(section, commitAuthorsBySha, contributors);
  const prefix = text.slice(0, startIdx);
  const suffix = text.slice(endIdx);
  return `${prefix}${enriched}${suffix ? `\n${suffix.replace(/^\n*/, "\n")}` : "\n"}`;
}

/** Appends or refreshes a commitlint-safe wrapped thank-you paragraph in a release commit message. */
export function buildReleaseCommitMessage(currentMessage, contributors) {
  const normalized = String(currentMessage ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!normalized) return normalized;
  const thankYou = formatThankYouLine(contributors);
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

async function githubRequest(
  { apiBase = DEFAULT_API_BASE, token, fetchFn = fetch, retryDelayMs = 1_000 },
  method,
  apiPath,
  body,
) {
  const url = `${apiBase.replace(/\/+$/, "")}${apiPath}`;
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "antigravity-mcp-release-contributors",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
  };

  let lastErr;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const res = await fetchFn(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) {
        if (res.status === 204) return null;
        return await res.json();
      }
      if (!TRANSIENT_STATUSES.has(res.status) || attempt === 2) {
        const detail = await res.text().catch(() => "");
        throw Object.assign(
          new Error(
            `GitHub API ${method} ${apiPath} failed (HTTP ${res.status}): ${detail.slice(0, 200)}`,
          ),
          { retryable: false, status: res.status },
        );
      }
      await res.body?.cancel().catch(() => {});
      lastErr = Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    } catch (err) {
      if (err && typeof err === "object" && err.retryable === false) throw err;
      lastErr = err;
      if (attempt === 2) throw err;
    }
    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** Collects per-commit authors and the release-wide human contributor list via GitHub API. */
export async function collectContributors({
  repo,
  baseTag,
  headRef,
  referencedShas = [],
  client,
  maxComparePages = COMPARE_PAGES_CAP,
  maxCommitListPages = COMMIT_LIST_PAGES_CAP,
}) {
  const commitMap = new Map();
  const prAuthorCache = new Map();

  const resolvePrAuthor = async (prNumber) => {
    if (prAuthorCache.has(prNumber)) return prAuthorCache.get(prNumber);
    try {
      const pr = await githubRequest(client, "GET", `/repos/${repo}/pulls/${prNumber}`);
      const login =
        pr?.user?.login && !isBotLogin(pr.user.login, pr.user.type) ? pr.user.login : null;
      prAuthorCache.set(prNumber, login);
      return login;
    } catch {
      prAuthorCache.set(prNumber, null);
      return null;
    }
  };

  const recordCommit = async (commitObj) => {
    const sha = typeof commitObj?.sha === "string" ? commitObj.sha.toLowerCase() : "";
    if (!sha || commitMap.has(sha)) return;
    const message = String(commitObj?.commit?.message ?? "");
    const subject = message.split(/\r?\n/, 1)[0] ?? "";
    const isReleaseCommit = RELEASE_SUBJECT_RE.test(subject);

    const logins = [];
    if (commitObj?.author?.login && !isBotLogin(commitObj.author.login, commitObj.author.type)) {
      logins.push(commitObj.author.login);
    } else if (!isReleaseCommit) {
      const prMatch = PR_NUM_SUFFIX_RE.exec(subject);
      if (prMatch) {
        const prLogin = await resolvePrAuthor(Number(prMatch[1]));
        if (prLogin) logins.push(prLogin);
      }
    }
    for (const coAuthor of extractCoAuthorLogins(message)) {
      logins.push(coAuthor);
    }

    const deduped = dedupeLogins(logins);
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

  return {
    commitAuthorsBySha,
    contributors: dedupeLogins(allContributors, { sort: true }),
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

  const { commitAuthorsBySha, contributors } = await collectContributors({
    repo,
    baseTag,
    headRef: baseBranch,
    referencedShas,
    client,
  });

  if (contributors.length === 0 && commitAuthorsBySha.size === 0) {
    return { prUpdated: false, commitUpdated: false, contributors: [] };
  }

  let prUpdated = false;
  const nextBody = enrichPullRequestBody(currentBody, commitAuthorsBySha, contributors);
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
      const nextMessage = buildReleaseCommitMessage(currentMessage, contributors);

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

  return { prUpdated, commitUpdated, contributors };
}

/** Ensures a published GitHub Release body contains per-commit mentions and `### Contributors`. */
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

  const { commitAuthorsBySha, contributors } = await collectContributors({
    repo,
    baseTag,
    headRef: resolvedTag,
    referencedShas: extractReferencedCommitShas(currentBody),
    client,
  });

  if (contributors.length === 0 && commitAuthorsBySha.size === 0) {
    return { releaseUpdated: false, contributors: [] };
  }

  const nextBody = enrichReleaseNotes(currentBody, commitAuthorsBySha, contributors);
  if (nextBody === currentBody.replace(/\r\n/g, "\n").trim()) {
    return { releaseUpdated: false, contributors };
  }

  await githubRequest(client, "PATCH", `/repos/${repo}/releases/${release.id}`, { body: nextBody });
  return { releaseUpdated: true, contributors };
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
        `Credited release PR #${prObj.number}: prUpdated=${res.prUpdated} commitUpdated=${res.commitUpdated} contributors=${res.contributors.join(",") || "none"}`,
      );
    }
  }

  if (process.env.RELEASE_CREATED === "true") {
    const releaseId = process.env.RELEASE_ID ? Number(process.env.RELEASE_ID) : undefined;
    const tagName = process.env.TAG_NAME || undefined;
    if (releaseId || tagName) {
      const res = await creditPublishedRelease({ repo, releaseId, tagName, client });
      console.log(
        `Credited GitHub Release ${tagName ?? releaseId}: releaseUpdated=${res.releaseUpdated} contributors=${res.contributors.join(",") || "none"}`,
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
