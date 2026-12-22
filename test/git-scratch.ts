// A scratch repository, and what both change trackers say about a run in it.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, vi } from "vitest";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import {
  captureFileManifest,
  diffFileManifests,
  type ManifestOptions,
} from "../src/write-tracker.js";
import { NULL_DEVICE } from "./support.js";

const dirs: string[] = [];

/** Call once per test file. */
export function useGitScratch(): void {
  // Every test starts many git processes, which is slow on a loaded machine.
  vi.setConfig({ testTimeout: 30_000 });
  beforeEach(() => {
    // The trackers ask git too: a hooks path of the host's own must not join in.
    vi.stubEnv("GIT_CONFIG_GLOBAL", NULL_DEVICE);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
}

export const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe" }).trim();

export function scratch(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-gitctl-")));
  dirs.push(dir);
  return dir;
}

export function repo(base = scratch()): string {
  const dir = path.join(base, "repo");
  mkdirSync(path.join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "src", "a.txt"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "first");
  mkdirSync(path.join(dir, ".git", "hooks"), { recursive: true });
  return dir;
}

/** Adds a new repository to `dir` as the submodule `name`. */
export function addSubmodule(dir: string, name: string): void {
  git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", repo(scratch()), name);
  git(dir, "commit", "-q", "-m", `submodule ${name}`);
}

export function plantHook(dotGit: string, name = "pre-commit"): void {
  mkdirSync(path.join(dotGit, "hooks"), { recursive: true });
  writeFileSync(path.join(dotGit, "hooks", name), "#!/bin/sh\necho planted\n");
  chmodSync(path.join(dotGit, "hooks", name), 0o755);
}

/** What each tracker says about `act`, for a run in `cwd`. */
export async function watch(cwd: string, act: () => void, opts: ManifestOptions = {}) {
  const [before, tree] = await Promise.all([captureFileManifest([cwd], opts), snapshotTree(cwd)]);
  act();
  const [after, treeAfter] = await Promise.all([
    captureFileManifest([cwd], { ...opts, previous: before }),
    snapshotTree(cwd),
  ]);
  const summary = await diffFileManifests(before, after, { cwd });
  return {
    summary,
    changed: summary.changedFiles.map((f) => `${f.status} ${f.path}`),
    treeChanged: treeChanged(tree, treeAfter),
  };
}
