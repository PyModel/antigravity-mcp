#!/usr/bin/env node
/**
 * Lints every commit in a GitHub pull request with commitlint using the GitHub
 * REST API, eliminating `fetch-depth: 0` full-history clones in CI.
 *
 * Also supports local git range checks via `--from <ref> --to <ref>`.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));

const GITHUB_PR_COMMITS_CAP = 250;
const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504]);

async function fetchWithRetry(fetchFn, url, headers, maxRetries, retryDelayMs) {
  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(15_000) });
      if (res.ok || !TRANSIENT_STATUSES.has(res.status) || attempt === maxRetries) {
        return res;
      }
      await res.body?.cancel().catch(() => {});
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastErr = err;
      if (attempt === maxRetries) throw err;
    }
    if (retryDelayMs > 0) {
      await new Promise((r) => setTimeout(r, retryDelayMs * (attempt + 1)));
    }
  }
  throw lastErr;
}

export async function fetchPrCommits({
  repo,
  prNumber,
  token,
  apiBase = "https://api.github.com",
  fetchFn = fetch,
  expectedCount,
  maxRetries = 2,
  retryDelayMs = 1_000,
}) {
  const commits = [];
  let page = 1;
  let reachedLoopCap = false;
  while (page <= 10) {
    const url = `${apiBase.replace(/\/+$/, "")}/repos/${repo}/pulls/${prNumber}/commits?per_page=100&page=${page}`;
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "antigravity-mcp-ci",
      "X-GitHub-Api-Version": "2022-11-28",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const res = await fetchWithRetry(fetchFn, url, headers, maxRetries, retryDelayMs);
    if (!res.ok) {
      throw new Error(`GitHub PR commits API returned HTTP ${res.status} for ${repo}#${prNumber}`);
    }
    const batch = await res.json();
    if (!Array.isArray(batch)) {
      throw new Error("GitHub PR commits API returned a non-array response");
    }
    for (const item of batch) {
      if (typeof item?.sha === "string" && typeof item?.commit?.message === "string") {
        commits.push({ sha: item.sha.slice(0, 7), message: item.commit.message });
      }
    }
    if (batch.length < 100) break;
    if (page === 10) {
      reachedLoopCap = true;
      break;
    }
    page++;
  }
  // The API truncates only at its cap. A shortfall below the cap means the
  // event's count is stale (the PR was retargeted or pushed after the event),
  // and the list fetched now is the PR's whole current range.
  const atApiCap = commits.length >= GITHUB_PR_COMMITS_CAP;
  const truncatedByCount =
    atApiCap && expectedCount !== undefined && commits.length < expectedCount;
  const hitApiCapWithoutExactCount = atApiCap && expectedCount === undefined;
  if (!atApiCap && expectedCount !== undefined && commits.length !== expectedCount) {
    console.warn(
      `check-pr-commits: the event reported ${expectedCount} commits for ${repo}#${prNumber}; ` +
        `the API lists ${commits.length} now (retargeted or pushed since). Linting the current list.`,
    );
  }
  if (reachedLoopCap || truncatedByCount || hitApiCapWithoutExactCount) {
    const detail =
      expectedCount !== undefined
        ? `retrieved ${commits.length} of ${expectedCount}`
        : `retrieved ${commits.length} commits`;
    throw new Error(
      `GitHub PR commits API hit its ${GITHUB_PR_COMMITS_CAP}-commit limit for ${repo}#${prNumber} (${detail}); ` +
        "cannot verify full PR commit range via REST API. Check out full history and run --from <base> --to <head>.",
    );
  }
  return commits;
}

function assertValidGitRef(ref, label) {
  const trimmed = typeof ref === "string" ? ref.trim() : "";
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error(`invalid git ref for ${label}: "${String(ref ?? "")}"`);
  }
}

export function readLocalGitCommits(fromRef, toRef, cwd = REPO_ROOT) {
  assertValidGitRef(fromRef, "--from");
  assertValidGitRef(toRef, "--to");
  const raw = execFileSync("git", ["log", "--format=%h%x1f%B%x1e", `${fromRef}..${toRef}`], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw
    .split("\x1e")
    .map((rec) => rec.trim())
    .filter(Boolean)
    .map((rec) => {
      const sep = rec.indexOf("\x1f");
      return {
        sha: sep === -1 ? "unknown" : rec.slice(0, sep).trim(),
        message: sep === -1 ? rec : rec.slice(sep + 1).trim(),
      };
    });
}

export function lintCommitMessages(commits, lintFn) {
  const failures = [];
  for (const commit of commits) {
    const res = lintFn(commit.message);
    if (!res.ok) {
      failures.push({
        sha: commit.sha,
        subject: commit.message.split(/\r?\n/)[0],
        output: res.output,
      });
    }
  }
  return failures;
}

/**
 * Resolves `@commitlint/cli`'s JavaScript entry point so it can be launched
 * directly with `process.execPath` instead of `node_modules/.bin/commitlint.cmd`
 * (which fails with EINVAL on Windows under Node 20.12+/24+ without shell).
 */
export function resolveCommitlintInvocation(
  repoRoot = REPO_ROOT,
  { execPath = process.execPath, resolveFn } = {},
) {
  const req = createRequire(path.join(repoRoot, "package.json"));
  const pkgPath = resolveFn
    ? resolveFn("@commitlint/cli/package.json")
    : req.resolve("@commitlint/cli/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const relBin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.commitlint;
  if (typeof relBin !== "string" || !relBin) {
    throw new Error(`@commitlint/cli package.json at ${pkgPath} is missing bin.commitlint`);
  }
  return { command: execPath, args: [path.resolve(path.dirname(pkgPath), relBin)] };
}

export function defaultLintCommit(message) {
  try {
    const { command, args } = resolveCommitlintInvocation(REPO_ROOT);
    execFileSync(command, args, {
      cwd: REPO_ROOT,
      input: message,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { ok: true, output: "" };
  } catch (err) {
    const out = [err.stdout, err.stderr].filter(Boolean).join("\n").trim() || err.message;
    return { ok: false, output: out };
  }
}

async function main() {
  const args = process.argv.slice(2);
  let fromRef;
  let toRef;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--from") {
      fromRef = args[++i];
      if (!fromRef || fromRef.startsWith("-")) {
        console.error("check-pr-commits: --from requires a git ref");
        process.exit(2);
      }
    } else if (args[i] === "--to") {
      toRef = args[++i];
      if (!toRef || toRef.startsWith("-")) {
        console.error("check-pr-commits: --to requires a git ref");
        process.exit(2);
      }
    } else {
      console.error(`check-pr-commits: unknown argument "${args[i]}"`);
      process.exit(2);
    }
  }
  if ((fromRef && !toRef) || (!fromRef && toRef)) {
    console.error("check-pr-commits: --from and --to must be provided together");
    process.exit(2);
  }

  let commits;
  if (fromRef && toRef) {
    commits = readLocalGitCommits(fromRef, toRef);
  } else {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    if (!eventPath) {
      console.error("check-pr-commits: GITHUB_EVENT_PATH is unset (use --from/--to locally)");
      process.exit(2);
    }
    const event = JSON.parse(readFileSync(eventPath, "utf8"));
    const prNumber = event?.pull_request?.number;
    const repo = process.env.GITHUB_REPOSITORY || event?.repository?.full_name;
    if (!prNumber || !repo) {
      console.error("check-pr-commits: missing pull_request.number or GITHUB_REPOSITORY");
      process.exit(2);
    }
    commits = await fetchPrCommits({
      repo,
      prNumber,
      token: process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
      apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
      ...(typeof event?.pull_request?.commits === "number"
        ? { expectedCount: event.pull_request.commits }
        : {}),
    });
  }

  if (commits.length === 0) {
    console.error("check-pr-commits: found 0 commits to lint");
    process.exit(1);
  }

  const failures = lintCommitMessages(commits, defaultLintCommit);
  if (failures.length > 0) {
    for (const f of failures) {
      console.error(`commitlint failed on ${f.sha} (${f.subject}):\n${f.output}`);
    }
    process.exit(1);
  }
  console.log(`Commitlint passed (${commits.length} PR commit(s) verified).`);
}

if (isMain(import.meta.url)) {
  await main();
}
