import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { NO_SUBMODULE_GIT, SAFE_DIFF, SAFE_GIT, safeContentGit, safeGitEnv } from "./git-safe.js";
import type { GitCommitRef, GitTruthSummary } from "./run-store.js";

const GIT_TIMEOUT_MS = 4_000;
const GIT_MAX_BUFFER = 512 * 1024;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;
/** Git's canonical SHA-1 empty tree object, used to diff an unborn branch's first commit(s) (`S11`). */
const EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_COMMITS = 30;
const MAX_PORCELAIN_LINES = 40;
const MAX_DIFF_STAT_LINES = 24;
const MAX_DIFF_STAT_CHARS = 2_400;

export interface GitBeforeSnapshot {
  root: string;
  branch?: string;
  beforeHead?: string;
}

/** Runs git with `options` that keep the repository's own configuration from starting programs. */
function runGit(
  cwd: string,
  args: string[],
  options: readonly string[] = SAFE_GIT,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...options, ...args],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER,
        env: safeGitEnv(),
      },
      (err, stdout) => {
        if (err) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

async function revParseHead(root: string): Promise<string | undefined> {
  const out = await runGit(root, ["rev-parse", "--verify", "HEAD"]);
  const sha = out?.trim();
  return sha && HEX_SHA_RE.test(sha) ? sha : undefined;
}

async function currentBranch(root: string): Promise<string | undefined> {
  const out = await runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const name = out?.trim();
  return name && name !== "HEAD" ? name : undefined;
}

function boundDiffStat(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trimEnd();
  if (!trimmed) return undefined;
  const lines = trimmed.split(/\r?\n/);
  let out =
    lines.length > MAX_DIFF_STAT_LINES
      ? [
          ...lines.slice(0, MAX_DIFF_STAT_LINES - 1),
          `... (${lines.length - MAX_DIFF_STAT_LINES + 1} more diff-stat line(s))`,
          lines[lines.length - 1]!,
        ].join("\n")
      : trimmed;
  if (out.length > MAX_DIFF_STAT_CHARS) {
    out = `${out.slice(0, MAX_DIFF_STAT_CHARS - 3)}...`;
  }
  return out;
}

/** Captures pre-run git root, branch, and `HEAD` SHA when `cwd` is inside a git repo. */
export async function captureGitBefore(cwd: string): Promise<GitBeforeSnapshot | undefined> {
  const topOut = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
  const root = topOut?.trim();
  if (!root) return undefined;
  const [beforeHead, branch] = await Promise.all([revParseHead(root), currentBranch(root)]);
  return {
    root,
    ...(branch ? { branch } : {}),
    ...(beforeHead ? { beforeHead } : {}),
  };
}

/**
 * Captures post-run git truth (`HEAD` before/after, commits created, `git diff --stat`,
 * and `git status --porcelain=v1`) against a pre-run snapshot (`AG-23`).
 */
export async function captureGitAfter(
  before: GitBeforeSnapshot | undefined,
): Promise<GitTruthSummary | undefined> {
  if (!before) return undefined;
  const { root, beforeHead } = before;
  const content = await safeContentGit(root);
  const read = (args: string[]) =>
    content ? runGit(root, args, content) : Promise.resolve(undefined);
  const [afterHead, branch, porcelainRaw, submodules] = await Promise.all([
    revParseHead(root),
    currentBranch(root),
    read(["status", "--porcelain=v1", NO_SUBMODULE_GIT]),
    lstat(path.join(root, ".gitmodules")).catch(() => undefined),
  ]);

  let commits: GitCommitRef[] | undefined;
  let totalCommits: number | undefined;
  if (afterHead && afterHead !== beforeHead) {
    const range = beforeHead ? `${beforeHead}..${afterHead}` : afterHead;
    const [logRaw, countRaw] = await Promise.all([
      runGit(root, [
        "log",
        "--no-show-signature",
        "--format=%H%x09%s",
        "-n",
        String(MAX_COMMITS),
        range,
        "--",
      ]),
      runGit(root, ["rev-list", "--count", range, "--"]),
    ]);
    if (logRaw) {
      const parsed: GitCommitRef[] = [];
      for (const line of logRaw.split(/\r?\n/)) {
        if (!line) continue;
        const tab = line.indexOf("\t");
        if (tab <= 0) continue;
        const sha = line.slice(0, tab).trim();
        const subject = line.slice(tab + 1).trim();
        if (HEX_SHA_RE.test(sha)) parsed.push({ sha, subject });
      }
      if (parsed.length > 0) {
        commits = parsed;
        const n = countRaw ? Number.parseInt(countRaw.trim(), 10) : Number.NaN;
        totalCommits = Number.isFinite(n) && n >= parsed.length ? n : parsed.length;
      }
    }
  }

  let diffRaw: string | undefined;
  if (beforeHead) {
    diffRaw = await read(["diff", "--stat", ...SAFE_DIFF, beforeHead, "--"]);
  } else if (afterHead) {
    diffRaw = await read(["diff", "--stat", ...SAFE_DIFF, EMPTY_TREE_SHA, "--"]);
  } else {
    diffRaw =
      (await read(["diff", "--stat", ...SAFE_DIFF, "--cached", "--"])) ||
      (await read(["diff", "--stat", ...SAFE_DIFF, "--"]));
  }
  const diffStat = boundDiffStat(diffRaw);

  let porcelain: string[] | undefined;
  let porcelainTruncated = false;
  if (porcelainRaw) {
    const lines = porcelainRaw.split(/\r?\n/).filter((l) => l.length > 0);
    if (lines.length > 0) {
      porcelainTruncated = lines.length > MAX_PORCELAIN_LINES;
      porcelain = lines.slice(0, MAX_PORCELAIN_LINES);
    }
  }

  return {
    root,
    ...((branch ?? before.branch) ? { branch: branch ?? before.branch } : {}),
    ...(beforeHead ? { beforeHead } : {}),
    ...(afterHead ? { afterHead } : {}),
    ...(commits?.length ? { commits, totalCommits } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(porcelain?.length ? { porcelain } : {}),
    ...(porcelainTruncated ? { porcelainTruncated: true } : {}),
    statusAvailable: porcelainRaw !== undefined,
    ...(submodules ? { submodulesUnchecked: true } : {}),
  };
}

/** What a status without dirty paths says about the working tree. */
export function emptyStatusText(git: GitTruthSummary): string {
  if (git.statusAvailable === false) return "status unavailable";
  return git.submodulesUnchecked ? "clean (changes inside submodules not checked)" : "clean";
}
