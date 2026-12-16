#!/usr/bin/env node
/**
 * Moves `stable`, the branch Claude Code installs the plugin from, to a release tag plus
 * the prebuilt plugin runtime, so a cold start needs no npm and no network.
 *
 * The new commit has two parents, the current `stable` and the release tag, and its tree
 * is the tag's tree plus `plugin-runtime/` (the bundle, its licenses and its manifest).
 * `stable` therefore only ever fast-forwards (the ref update passes force=false, which
 * GitHub refuses for anything else), every release tag stays an ancestor of `stable`,
 * and `main` never carries generated files. The commit names its release in a
 * `Release-Commit:` trailer, which the next promotion uses to find the release that
 * `stable` currently serves.
 *
 * Usage (from a checkout of the tag, after scripts/build-plugin-runtime.mjs):
 *   GH_TOKEN=... node scripts/promote-stable.mjs --repo <owner/name> --tag <vX.Y.Z> \
 *     [--plugin-root <dir>] [--expect-manifest-sha256 <hex>]
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { sha256 } from "./build-plugin-runtime.mjs";
import { checkGitAttributes } from "./check-guards.mjs";
import { isMain } from "./is-main.mjs";
import { PREBUILT_DIR, PREBUILT_MANIFEST, verifyPrebuiltRuntime } from "./launch-mcp.mjs";

const TRAILER = "Release-Commit";
const TRAILER_RE = new RegExp(`^${TRAILER}: ([0-9a-f]{40})$`, "m");

/**
 * GitHub REST client: `(method, route, body) => data`. A GET answered 404 returns undefined
 * (absence is an answer for a lookup); every other non-2xx throws, so a write never
 * reports success it did not have.
 */
export function githubApi({ token, baseUrl = "https://api.github.com", fetchImpl = fetch }) {
  return async (method, route, body) => {
    const res = await fetchImpl(`${baseUrl}${route}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && method === "GET") return undefined;
    const data = await res.json().catch(() => ({}));
    if (!res.ok)
      throw new Error(`${method} ${route} failed (${res.status}): ${data.message ?? ""}`);
    return data;
  };
}

/** The bundle files to commit, verified exactly as the launcher verifies them. */
export function readVerifiedBundle(pluginRoot, meta) {
  const verified = verifyPrebuiltRuntime(pluginRoot, meta);
  if (!verified?.entry) {
    throw new Error(verified?.error ?? `${PREBUILT_DIR}/ is missing; build it first`);
  }
  const dir = path.join(pluginRoot, PREBUILT_DIR);
  const manifestBody = readFileSync(path.join(dir, PREBUILT_MANIFEST));
  const manifest = JSON.parse(manifestBody.toString("utf8"));
  const files = [...Object.keys(manifest.files), PREBUILT_MANIFEST].map((file) => ({
    path: `${PREBUILT_DIR}/${file}`,
    body: readFileSync(path.join(dir, ...file.split("/"))),
  }));
  return { files, manifestSha256: sha256(manifestBody) };
}

export async function promoteStable({
  api,
  repo,
  tag,
  pluginRoot,
  expectManifestSha256,
  log = console.log,
}) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`invalid release tag "${tag}"`);
  const pkg = JSON.parse(readFileSync(path.join(pluginRoot, "package.json"), "utf8"));
  if (`v${pkg.version}` !== tag)
    throw new Error(`${tag} does not match package.json ${pkg.version}`);
  const bundle = readVerifiedBundle(pluginRoot, { name: pkg.name, version: pkg.version });
  const gitAttrErrors = checkGitAttributes(pluginRoot);
  if (gitAttrErrors.length > 0) {
    throw new Error(gitAttrErrors.join("; "));
  }
  if (expectManifestSha256 && bundle.manifestSha256 !== expectManifestSha256) {
    throw new Error(
      `the plugin runtime manifest hashes to ${bundle.manifestSha256}, not the gated ${expectManifestSha256}`,
    );
  }
  const r = `/repos/${repo}`;
  const tagSha = (await api("GET", `${r}/commits/${tag}`))?.sha;
  if (!tagSha) throw new Error(`${tag} does not exist in ${repo}`);
  const tagTree = (await api("GET", `${r}/git/commits/${tagSha}`)).tree.sha;
  const topLevel = (await api("GET", `${r}/git/trees/${tagTree}`)).tree;
  if (topLevel.some((entry) => entry.path === PREBUILT_DIR)) {
    throw new Error(
      `${tag} already tracks ${PREBUILT_DIR}/; main must stay free of generated files`,
    );
  }
  if (!topLevel.some((entry) => entry.path === ".gitattributes")) {
    throw new Error(
      `${tag} does not track .gitattributes; ${PREBUILT_DIR}/ must be protected with -text`,
    );
  }

  const stableSha = (await api("GET", `${r}/git/ref/heads/stable`))?.object?.sha;
  if (stableSha) {
    const contains = (await api("GET", `${r}/compare/${tagSha}...${stableSha}`)).status;
    if (contains === "identical" || contains === "ahead") {
      log(`stable already contains ${tag}; leaving it.`);
      return { action: "unchanged", stable: stableSha };
    }
    const stableCommit = await api("GET", `${r}/git/commits/${stableSha}`);
    const served = TRAILER_RE.exec(stableCommit.message ?? "")?.[1] ?? stableSha;
    const order = (await api("GET", `${r}/compare/${served}...${tagSha}`)).status;
    if (order === "behind" || order === "identical") {
      log(`stable serves a release at or after ${tag}; leaving it.`);
      return { action: "unchanged", stable: stableSha };
    }
    if (order !== "ahead") {
      throw new Error(
        `${tag} does not descend from the release stable serves (${served}): ${order}`,
      );
    }
  }

  const tree = [];
  for (const file of bundle.files) {
    const blob = await api("POST", `${r}/git/blobs`, {
      content: file.body.toString("base64"),
      encoding: "base64",
    });
    tree.push({ path: file.path, mode: "100644", type: "blob", sha: blob.sha });
  }
  const newTree = (await api("POST", `${r}/git/trees`, { base_tree: tagTree, tree })).sha;
  const message = [
    `chore(stable): release ${tag} with the prebuilt plugin runtime`,
    "",
    `${TRAILER}: ${tagSha}`,
    `Plugin-Runtime-Manifest-SHA256: ${bundle.manifestSha256}`,
    "",
  ].join("\n");
  const parents = stableSha ? [stableSha, tagSha] : [tagSha];
  const commit = (await api("POST", `${r}/git/commits`, { message, tree: newTree, parents })).sha;

  // Before moving the ref: the commit adds exactly plugin-runtime/ to the tag ...
  const diff = await api("GET", `${r}/compare/${tagSha}...${commit}`);
  const unexpected = (diff.files ?? []).filter(
    (f) => f.status !== "added" || !f.filename.startsWith(`${PREBUILT_DIR}/`),
  );
  if (diff.status !== "ahead" || unexpected.length || diff.files?.length !== bundle.files.length) {
    throw new Error(`the stable commit changes more than ${PREBUILT_DIR}/ (${diff.status})`);
  }
  if (!stableSha) {
    await api("POST", `${r}/git/refs`, { ref: "refs/heads/stable", sha: commit });
    log(`Created stable at ${tag} plus ${PREBUILT_DIR}/ (${commit}).`);
    return { action: "created", stable: commit };
  }
  // ... and is a fast-forward of stable. force=false makes GitHub refuse anything else.
  const ff = (await api("GET", `${r}/compare/${stableSha}...${commit}`)).status;
  if (ff !== "ahead") throw new Error(`the stable commit is not a fast-forward (${ff})`);
  await api("PATCH", `${r}/git/refs/heads/stable`, { sha: commit, force: false });
  log(`Advanced stable to ${tag} plus ${PREBUILT_DIR}/ (${commit}).`);
  return { action: "advanced", stable: commit };
}

function parseArgs(argv) {
  const opts = { pluginRoot: process.cwd() };
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (value === undefined) throw new Error(`${flag} needs a value`);
    if (flag === "--repo") opts.repo = value;
    else if (flag === "--tag") opts.tag = value;
    else if (flag === "--plugin-root") opts.pluginRoot = path.resolve(value);
    else if (flag === "--expect-manifest-sha256") opts.expectManifestSha256 = value;
    else throw new Error(`unknown option ${flag}`);
  }
  if (!opts.repo || !opts.tag) throw new Error("--repo and --tag are required");
  return opts;
}

if (isMain(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (!token) throw new Error("GH_TOKEN is not set");
    const api = githubApi({ token, baseUrl: process.env.GITHUB_API_URL || undefined });
    await promoteStable({ api, ...opts });
  } catch (err) {
    console.error(`::error::promote-stable: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
