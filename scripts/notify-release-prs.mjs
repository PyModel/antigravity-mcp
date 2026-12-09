#!/usr/bin/env node
/**
 * Posts one idempotent thank-you comment on each human-authored PR and linked
 * closed issue included in a published release, once npm serves the version.
 */
import {
  collectContributors,
  extractReferencedCommitShas,
  parseCompareBaseTag,
} from "./credit-release-contributors.mjs";
import { isMain } from "./is-main.mjs";
import {
  DEFAULT_API_BASE,
  githubRequest,
  isBotLogin,
  listIssueComments,
} from "./release-contributors-github.mjs";

/** Hidden HTML marker used to prevent duplicate release comments across retries. */
export function releaseMarker(tagName) {
  return `<!-- release-bot:released tag=${tagName} -->`;
}

/** Returns true when any existing comment already carries the marker for `tagName`. */
export function hasReleaseMarker(comments, tagName) {
  const marker = releaseMarker(tagName);
  return Array.isArray(comments) && comments.some((c) => String(c?.body ?? "").includes(marker));
}

/** Formats the thank-you release notification comment for a PR or closed issue. */
export function buildReleaseComment({
  tagName,
  releaseUrl,
  packageName,
  version,
  recipient,
  kind,
}) {
  const tagLabel = releaseUrl ? `[\`${tagName}\`](${releaseUrl})` : `\`${tagName}\``;
  const pkgSuffix = packageName && version ? ` (\`${packageName}@${version}\`)` : "";
  const lead =
    kind === "issue"
      ? `Addressed and released in ${tagLabel}${pkgSuffix}!`
      : `Released in ${tagLabel}${pkgSuffix}!`;
  const thanks =
    recipient && !isBotLogin(recipient)
      ? kind === "issue"
        ? `Thank you @${recipient} for reporting this issue.`
        : `Thank you @${recipient} for contributing to this release.`
      : "Thank you for contributing to this release.";
  return `${releaseMarker(tagName)}\n${lead}\n\n${thanks}`;
}

/** Notifies every human-authored PR and linked closed issue included in `tagName`. */
export async function notifyReleasedItems({
  repo,
  tagName,
  version,
  packageName = "@pymodel/antigravity-mcp",
  client,
}) {
  const release = await githubRequest(
    client,
    "GET",
    `/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}`,
  );
  const releaseUrl =
    typeof release?.html_url === "string" && release.html_url
      ? release.html_url
      : `https://github.com/${repo}/releases/tag/${encodeURIComponent(tagName)}`;
  const body = String(release?.body ?? "");
  let baseTag = parseCompareBaseTag(body);
  if (!baseTag) {
    const recent = await githubRequest(client, "GET", `/repos/${repo}/releases?per_page=10`);
    if (Array.isArray(recent)) {
      const idx = recent.findIndex((r) => r.tag_name === tagName);
      const prev = idx >= 0 ? recent[idx + 1] : recent.find((r) => r.tag_name !== tagName);
      baseTag = prev?.tag_name ?? null;
    }
  }

  const { prMeta, issueMeta } = await collectContributors({
    repo,
    baseTag,
    headRef: tagName,
    referencedShas: extractReferencedCommitShas(body),
    client,
    includeNewContributors: false,
  });

  const notifiedPrs = [];
  const notifiedIssues = [];
  const skipped = [];

  for (const [prNumber, meta] of prMeta.entries()) {
    if (!meta?.author || isBotLogin(meta.author)) {
      skipped.push(prNumber);
      continue;
    }
    const { comments, truncated } = await listIssueComments(repo, prNumber, client);
    if (hasReleaseMarker(comments, tagName) || truncated) {
      skipped.push(prNumber);
      continue;
    }
    const commentBody = buildReleaseComment({
      tagName,
      releaseUrl,
      packageName,
      version,
      recipient: meta.author,
      kind: "pr",
    });
    await githubRequest(client, "POST", `/repos/${repo}/issues/${prNumber}/comments`, {
      body: commentBody,
    });
    notifiedPrs.push(prNumber);
  }

  for (const [issueNumber, meta] of issueMeta.entries()) {
    if (!meta?.reporter || isBotLogin(meta.reporter) || meta.state !== "closed") {
      skipped.push(issueNumber);
      continue;
    }
    const { comments, truncated } = await listIssueComments(repo, issueNumber, client);
    if (hasReleaseMarker(comments, tagName) || truncated) {
      skipped.push(issueNumber);
      continue;
    }
    const commentBody = buildReleaseComment({
      tagName,
      releaseUrl,
      packageName,
      version,
      recipient: meta.reporter,
      kind: "issue",
    });
    await githubRequest(client, "POST", `/repos/${repo}/issues/${issueNumber}/comments`, {
      body: commentBody,
    });
    notifiedIssues.push(issueNumber);
  }

  return { tagName, notifiedPrs, notifiedIssues, skipped };
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const apiBase = process.env.GITHUB_API_URL || DEFAULT_API_BASE;
  const tagName = process.env.TAG;
  const version = process.env.VERSION || (tagName ? tagName.replace(/^v/, "") : "");
  const packageName = process.env.PACKAGE || "@pymodel/antigravity-mcp";
  if (!repo || !token || !tagName) {
    throw new Error("GITHUB_REPOSITORY, GITHUB_TOKEN, and TAG are required");
  }
  const res = await notifyReleasedItems({
    repo,
    tagName,
    version,
    packageName,
    client: { apiBase, token },
  });
  console.log(
    `Release ${res.tagName} notifications: prs=${res.notifiedPrs.join(",") || "none"} ` +
      `issues=${res.notifiedIssues.join(",") || "none"} skipped=${res.skipped.join(",") || "none"}`,
  );
}

if (isMain(import.meta.url)) {
  main().catch((err) => {
    console.error(`notify-release-prs failed: ${err.message}`);
    process.exit(1);
  });
}
