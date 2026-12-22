#!/usr/bin/env node
/**
 * Chooses the release-please config for the next release.
 *
 * release-please reads the size of a release from the commit types: `feat` gives a
 * minor version and `fix` a patch. Many fixes change a lot for users, but would still
 * be a patch, so from `LARGE_FIX_SET` fixes on the config that always gives a minor
 * version applies. That config would also turn a major version into a minor one, so a
 * breaking change keeps the normal config. This script knows the usual forms of one; for
 * the others, release.yml looks at the notes that release-please wrote.
 *
 * The action reads the config from the repository and ignores a version strategy given
 * by the workflow, which is why there are two files.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { isMain } from "./is-main.mjs";

export const DEFAULT_CONFIG = "release-please-config.json";
export const MINOR_CONFIG = "release-please-config.minor.json";
/** Patch releases up to v2.10.1 had one or two fixes. */
export const LARGE_FIX_SET = 5;

const SUBJECT_RE = /^(\w+)(?:\([^)]*\))?(!)?: /;
const BREAKING_RE = /^BREAKING[ -]CHANGE(?::| #)/m;

/** @param messages full commit messages since the last release */
export function chooseReleaseConfig(messages) {
  let fixes = 0;
  for (const message of messages) {
    const [, type, breaking] = SUBJECT_RE.exec(message) ?? [];
    if (breaking || BREAKING_RE.test(message)) return DEFAULT_CONFIG;
    if (type?.toLowerCase() === "fix") fixes++;
  }
  return fixes >= LARGE_FIX_SET ? MINOR_CONFIG : DEFAULT_CONFIG;
}

/**
 * The messages of all commits after the tag of the version in the manifest. The merge of
 * a release PR writes the new version before its tag exists. Nothing is newer than that
 * release yet, and release-please must still run to create the tag.
 */
export function messagesSinceLastRelease(root) {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
  const manifest = readFileSync(path.join(root, ".release-please-manifest.json"), "utf8");
  const tag = `v${JSON.parse(manifest)["."]}`;
  if (!git("tag", "--list", tag).trim()) return [];
  return git("log", "--no-merges", "--format=%B%x00", `${tag}..HEAD`)
    .split("\0")
    .map((message) => message.trim())
    .filter(Boolean);
}

if (isMain(import.meta.url)) {
  const messages = messagesSinceLastRelease(process.cwd());
  const config = chooseReleaseConfig(messages);
  console.log(`${messages.length} commits since the last release: ${config}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `config=${config}\n`);
}
