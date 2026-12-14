/**
 * Shared GitHub REST API and contributor-discovery helpers for the release bot
 * (`scripts/credit-release-contributors.mjs` and `scripts/notify-release-prs.mjs`).
 */
export const DEFAULT_API_BASE = "https://api.github.com";

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);
const MAX_REVIEW_PAGES = 5;
const MAX_COMMENT_PAGES = 10;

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

const PR_NUM_SUFFIX_RE = /\(#(\d+)\)\s*$/;
const CLOSING_KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s*(?:https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#|#)(\d+)\b/gi;
const REVIEW_CREDIT_STATES = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

/** Encodes each path segment of a git ref while preserving `/` separators. */
export function encodeRefPath(ref) {
  return String(ref)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** Returns true when a GitHub login belongs to an automated bot account. */
export function isBotLogin(login, type) {
  if (type && String(type).toLowerCase() === "bot") return true;
  if (typeof login !== "string") return true;
  const trimmed = login.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  return lower.endsWith("[bot]") || BOT_LOGINS.has(lower);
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

/** Extracts trailing `(#123)` pull-request number from a squash-merged commit subject. */
export function parsePrNumberFromSubject(subject) {
  if (typeof subject !== "string") return null;
  const match = PR_NUM_SUFFIX_RE.exec(subject.trim());
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

/** Extracts same-repo issue numbers referenced with GitHub closing keywords (`Closes #N`, `Fixes #N`, `Resolves #N`). */
export function parseClosingIssueNumbers(text, repo) {
  if (typeof text !== "string" || !text) return [];
  const expectedRepo = typeof repo === "string" && repo ? repo.toLowerCase() : null;
  const nums = new Set();
  for (const match of text.matchAll(CLOSING_KEYWORD_RE)) {
    const matchedRepo = (match[1] || match[2] || "").toLowerCase();
    if (matchedRepo && expectedRepo && matchedRepo !== expectedRepo) continue;
    const num = Number(match[3]);
    if (Number.isSafeInteger(num) && num > 0) nums.add(num);
  }
  return [...nums].sort((a, b) => a - b);
}

/** Calls the GitHub REST API with bounded retries on transient 429/5xx responses. */
export async function githubRequest(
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
        // 204 and some 201s (rerun-failed-jobs) answer with no body.
        const text = await res.text();
        return text.trim() ? JSON.parse(text) : null;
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

/** Lists comments on an issue or PR (up to 1,000 comments) with truncation reporting for idempotent checks. */
export async function listIssueComments(repo, issueNumber, client, maxPages = MAX_COMMENT_PAGES) {
  const comments = [];
  let truncated = false;
  for (let page = 1; page <= maxPages; page++) {
    const batch = await githubRequest(
      client,
      "GET",
      `/repos/${repo}/issues/${issueNumber}/comments?per_page=100&page=${page}`,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    comments.push(...batch);
    if (batch.length < 100) break;
    if (page === maxPages) truncated = true;
  }
  return { comments, truncated };
}

/** Identifies human contributors who had zero commits at or before `baseTag`. */
export async function findNewContributors({
  repo,
  baseTag,
  contributors,
  earliestPrByAuthor = new Map(),
  client,
}) {
  if (!baseTag || !Array.isArray(contributors) || contributors.length === 0) return [];
  const results = [];
  for (const login of dedupeLogins(contributors, { sort: true })) {
    try {
      const prior = await githubRequest(
        client,
        "GET",
        `/repos/${repo}/commits?sha=${encodeRefPath(baseTag)}&author=${encodeURIComponent(login)}&per_page=1`,
      );
      if (Array.isArray(prior) && prior.length === 0) {
        results.push({
          login,
          prNumber: earliestPrByAuthor.get(login.toLowerCase()) ?? null,
        });
      }
    } catch (err) {
      // Skip only if baseTag is missing/unqueryable (404/422); propagate transient/auth failures.
      if (err && typeof err === "object" && (err.status === 404 || err.status === 422)) continue;
      throw err;
    }
  }
  return results;
}

/** Collects human PR reviewers, mergers, and linked closing-issue reporters for a release. */
export async function collectReviewersAndReporters({
  repo,
  prNumbers = [],
  commitClosingIssues = [],
  codeContributors = [],
  prCache = new Map(),
  client,
}) {
  const uniquePrs = [...new Set(prNumbers)].sort((a, b) => a - b);
  const prSet = new Set(uniquePrs);
  const codeSet = new Set(dedupeLogins(codeContributors).map((u) => u.toLowerCase()));
  const rawReviewers = [];
  const closingIssueNums = new Set(commitClosingIssues.filter((n) => !prSet.has(n)));
  const prMeta = new Map();

  for (const prNumber of uniquePrs) {
    let pr = prCache.get(prNumber);
    if (pr === undefined) {
      try {
        pr = await githubRequest(client, "GET", `/repos/${repo}/pulls/${prNumber}`);
      } catch (err) {
        if (err && typeof err === "object" && (err.status === 404 || err.status === 410)) {
          prCache.set(prNumber, null);
          continue;
        }
        throw err;
      }
      prCache.set(prNumber, pr);
    }
    if (!pr) continue;

    const prAuthor =
      pr?.user?.login && !isBotLogin(pr.user.login, pr.user.type) ? pr.user.login : null;
    const prAuthorKey = prAuthor?.toLowerCase() ?? null;
    const prClosing = parseClosingIssueNumbers(String(pr?.body ?? ""), repo).filter(
      (n) => !prSet.has(n),
    );
    for (const issueNum of prClosing) closingIssueNums.add(issueNum);
    prMeta.set(prNumber, { author: prAuthor, closingIssues: prClosing });

    if (
      pr?.merged_by?.login &&
      !isBotLogin(pr.merged_by.login, pr.merged_by.type) &&
      pr.merged_by.login.toLowerCase() !== prAuthorKey
    ) {
      rawReviewers.push(pr.merged_by.login);
    }

    for (let page = 1; page <= MAX_REVIEW_PAGES; page++) {
      let reviews;
      try {
        reviews = await githubRequest(
          client,
          "GET",
          `/repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
        );
      } catch (err) {
        if (err && typeof err === "object" && (err.status === 404 || err.status === 410)) break;
        throw err;
      }
      if (!Array.isArray(reviews) || reviews.length === 0) break;
      for (const review of reviews) {
        if (!REVIEW_CREDIT_STATES.has(String(review?.state ?? "").toUpperCase())) continue;
        const login = review?.user?.login;
        if (!login || isBotLogin(login, review?.user?.type)) continue;
        if (login.toLowerCase() === prAuthorKey) continue;
        rawReviewers.push(login);
      }
      if (reviews.length < 100) break;
    }
  }

  const allReviewers = dedupeLogins(rawReviewers, { sort: true });
  const reviewers = allReviewers.filter((u) => !codeSet.has(u.toLowerCase()));
  const reviewerSet = new Set(allReviewers.map((u) => u.toLowerCase()));

  const rawReporters = [];
  const issueMeta = new Map();
  for (const issueNum of [...closingIssueNums].sort((a, b) => a - b)) {
    let issue;
    try {
      issue = await githubRequest(client, "GET", `/repos/${repo}/issues/${issueNum}`);
    } catch (err) {
      if (err && typeof err === "object" && (err.status === 404 || err.status === 410)) continue;
      throw err;
    }
    if (!issue || issue.pull_request) continue;
    const reporter =
      issue?.user?.login && !isBotLogin(issue.user.login, issue.user.type)
        ? issue.user.login
        : null;
    const state = typeof issue?.state === "string" ? issue.state.toLowerCase() : "unknown";
    issueMeta.set(issueNum, { reporter, state });
    if (reporter) rawReporters.push(reporter);
  }

  const allReporters = dedupeLogins(rawReporters, { sort: true });
  const reporters = allReporters.filter(
    (u) => !codeSet.has(u.toLowerCase()) && !reviewerSet.has(u.toLowerCase()),
  );

  return { reviewers, reporters, allReviewers, allReporters, prMeta, issueMeta };
}
