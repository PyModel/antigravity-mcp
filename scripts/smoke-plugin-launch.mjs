#!/usr/bin/env node
/**
 * Fault-injection matrix for the Claude Code plugin launch, over the installed shape:
 * the git-tracked tree (no dist/) started with the command from `.claude-plugin/mcp.json`.
 * The cells live in scripts/plugin-launch-matrix.mjs; the stale-packument cell, on a local
 * Verdaccio, in scripts/plugin-launch-registry.mjs. Every cell must answer MCP
 * `initialize` with the pinned version (or, where every runtime must be refused, fail
 * cleanly) with protocol-only stdout.
 *
 * Usage: node scripts/smoke-plugin-launch.mjs [options]
 *   --skip-unpublished  skip (and list) cells that need npm to serve this version: a
 *                       release PR runs before npm has it. The release gate omits it.
 *   --tree <dir>        test another git checkout.
 *   --tree-rev <rev>    test a revision of this repository (for example v2.10.0), exported
 *                       with `git archive`: exactly its tracked tree.
 *   --bundle-dir <dir>  use this prebuilt runtime instead of building one from this repo.
 *   --only <regex>      run the cells whose id or description matches.
 *   --skip-registry     skip (and list) the Verdaccio stale-packument cell.
 *   --jobs <n>          cells run in parallel (default 4).
 *   --json <file>       write the per-cell results as JSON.
 *   --keep              keep the temporary trees, worlds and per-cell stderr logs.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyPrebuiltRuntime } from "./launch-mcp.mjs";
import { STALE_VERSION, describeCell, matrixCells, runCell } from "./plugin-launch-matrix.mjs";
import {
  VERDACCIO_VERSION,
  onlineNpmEnv,
  runStalePackumentCell,
} from "./plugin-launch-registry.mjs";

const repoRoot = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const EXPORT_MARKER = ".plugin-matrix-export";

function parseArgs(argv) {
  const opts = { jobs: 4 };
  const value = (i) => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${argv[i]} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--skip-unpublished") opts.skipUnpublished = true;
    else if (arg === "--keep") opts.keep = true;
    else if (arg === "--skip-registry") opts.skipRegistry = true;
    else if (arg === "--tree") opts.tree = path.resolve(value(i++));
    else if (arg === "--tree-rev") opts.treeRev = value(i++);
    else if (arg === "--bundle-dir") opts.bundleDir = path.resolve(value(i++));
    else if (arg === "--only") opts.only = new RegExp(value(i++));
    else if (arg === "--json") opts.json = path.resolve(value(i++));
    else if (arg === "--jobs") opts.jobs = Math.max(1, Number.parseInt(value(i++), 10) || 1);
    else throw new Error(`unknown option ${arg}`);
  }
  return opts;
}

function realTool(name) {
  const found = execFileSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  if (!path.isAbsolute(found)) throw new Error(`${name} is not on PATH`);
  return found;
}

/**
 * True when npm serves `spec`, false only when the registry confirms it does not (E404).
 * Any other lookup failure throws, so a registry outage cannot turn cells into skips.
 */
function isPublished(spec, version, realNpm) {
  const res = spawnSync(realNpm, ["view", spec, "version", "--prefer-online"], {
    // The caller's offline settings belong to the cells under test, not to this lookup.
    env: onlineNpmEnv(process.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
  if (res.status === 0 && res.stdout.trim() === version) return true;
  if (res.status !== 0 && /\bcode E404\b/.test(res.stderr)) return false;
  throw new Error(
    `cannot tell whether npm serves ${spec} (status ${res.status ?? res.signal ?? res.error?.code}): ${res.stderr.trim().slice(-400)}`,
  );
}

/** `git archive` of `rev` into `dest`, with a marker so it is copied whole. */
function exportRevision(rev, dest) {
  mkdirSync(dest, { recursive: true });
  const archive = execFileSync("git", ["archive", rev], { cwd: repoRoot, maxBuffer: 512 << 20 });
  execFileSync("tar", ["-x", "-C", dest], { input: archive });
  writeFileSync(path.join(dest, EXPORT_MARKER), rev);
  return dest;
}

/** Relative paths of the regular files under `root` (no Dirent.parentPath: Node 20.11). */
function listFiles(root, rel = "") {
  return readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => {
    const child = rel ? path.join(rel, e.name) : e.name;
    if (e.isDirectory()) return listFiles(root, child);
    return e.isFile() ? [child] : [];
  });
}

/** Copies the git-tracked tree: what a git-based plugin install receives (no dist/). */
function copyTrackedTree(from, dest) {
  // An export already is exactly the tracked tree.
  const files = existsSync(path.join(from, EXPORT_MARKER))
    ? listFiles(from).filter((rel) => rel !== EXPORT_MARKER)
    : execFileSync("git", ["ls-files", "-z"], { cwd: from, encoding: "utf8" })
        .split("\0")
        .filter(Boolean);
  for (const file of files) {
    const src = path.join(from, file);
    if (!existsSync(src)) continue;
    mkdirSync(path.dirname(path.join(dest, file)), { recursive: true });
    copyFileSync(src, path.join(dest, file));
  }
  for (const generated of ["dist", "plugin-runtime"]) {
    if (existsSync(path.join(dest, generated))) {
      throw new Error(`the tracked tree unexpectedly has ${generated}/`);
    }
  }
}

function pluginCommand(pluginRoot) {
  const config = JSON.parse(
    readFileSync(path.join(pluginRoot, ".claude-plugin", "mcp.json"), "utf8"),
  );
  const server = config.mcpServers?.antigravity;
  if (!server?.command) throw new Error(".claude-plugin/mcp.json has no antigravity server");
  const expand = (s) => s.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginRoot);
  return { command: expand(server.command), args: (server.args ?? []).map(expand) };
}

/** A directory whose plugin-runtime/ bundle serves `version` (read from its package.json). */
function serverDir(dir, name, version, bundleDir) {
  mkdirSync(path.join(dir, "plugin-runtime"), { recursive: true });
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version, type: "module" }));
  copyFileSync(path.join(bundleDir, "index.js"), path.join(dir, "plugin-runtime", "index.js"));
  return dir;
}

async function prepareBundle(opts, temp) {
  if (opts.bundleDir) return opts.bundleDir;
  const { buildPluginRuntime } = await import("./build-plugin-runtime.mjs");
  const { outDir } = await buildPluginRuntime({
    root: repoRoot,
    outDir: path.join(temp, "bundle"),
  });
  return outDir;
}

/**
 * Checks out `stableDir` through Git with Windows CRLF filters (`core.autocrlf=true`,
 * `core.eol=crlf`) so the launch matrix exercises `.gitattributes` on real checkout
 * bytes rather than plain file copies.
 */
function checkoutStableWithCrlfFilters(stableDir, workDir, destDir) {
  const repo = path.join(workDir, "origin");
  const gitHome = path.join(workDir, "git-home");
  mkdirSync(gitHome, { recursive: true });
  cpSync(stableDir, repo, { recursive: true });
  const gitEnv = {
    ...process.env,
    HOME: gitHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "smoke-plugin-launch",
    GIT_AUTHOR_EMAIL: "smoke@example.invalid",
    GIT_COMMITTER_NAME: "smoke-plugin-launch",
    GIT_COMMITTER_EMAIL: "smoke@example.invalid",
  };
  const git = (cwd, args) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: gitEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(repo, ["init", "-q"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "core.eol", "lf"]);
  git(repo, ["add", "-A"]);
  // plugin-runtime/ is gitignored on main; force-add mirrors release.yml promoting it to stable.
  git(repo, ["add", "-f", "plugin-runtime"]);
  git(repo, ["commit", "-q", "-m", "stable snapshot"]);
  git(workDir, ["clone", "-q", "--no-checkout", repo, destDir]);
  git(destDir, ["config", "core.autocrlf", "true"]);
  git(destDir, ["config", "core.eol", "crlf"]);
  git(destDir, ["config", "core.attributesfile", ""]);
  git(destDir, ["checkout", "-q", "HEAD"]);
  rmSync(path.join(destDir, ".git"), { recursive: true, force: true });
}

/** The trees the cells start from: tag, stable, stable checked out with CRLF filters, and corrupt bundles. */
function prepareTrees(treeRoot, bundleDir, temp, pkg) {
  const trees = { tag: path.join(temp, "trees", "tag") };
  copyTrackedTree(treeRoot, trees.tag);
  trees.stable = path.join(temp, "trees", "stable");
  cpSync(trees.tag, trees.stable, { recursive: true });
  cpSync(bundleDir, path.join(trees.stable, "plugin-runtime"), { recursive: true });
  const verified = verifyPrebuiltRuntime(trees.stable, pkg);
  const bundleIssue = verified?.entry ? undefined : (verified?.error ?? "no prebuilt runtime");
  trees["stable-autocrlf"] = path.join(temp, "trees", "stable-autocrlf");
  checkoutStableWithCrlfFilters(
    trees.stable,
    path.join(temp, "trees", "autocrlf-git"),
    trees["stable-autocrlf"],
  );
  trees["stable-bad-sha"] = path.join(temp, "trees", "stable-bad-sha");
  cpSync(trees.stable, trees["stable-bad-sha"], { recursive: true });
  appendFileSync(
    path.join(trees["stable-bad-sha"], "plugin-runtime", "index.js"),
    "\n// corrupted\n",
  );
  trees["stable-bad-version"] = path.join(temp, "trees", "stable-bad-version");
  cpSync(trees.stable, trees["stable-bad-version"], { recursive: true });
  const manifestFile = path.join(trees["stable-bad-version"], "plugin-runtime", "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  writeFileSync(manifestFile, JSON.stringify({ ...manifest, version: STALE_VERSION }, null, 2));
  return { trees, bundleIssue };
}

async function runPool(items, jobs, worker) {
  let next = 0;
  const lanes = Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++];
      await worker(item);
    }
  });
  await Promise.all(lanes);
}

function report(results) {
  for (const r of results) {
    const head = `${r.status.padEnd(4)} ${r.id.padEnd(18)} ${r.description}`;
    console.log(r.ms !== undefined ? `${head} (${r.ms} ms)` : head);
    for (const line of r.reasons) console.log(`       - ${line}`);
  }
  const count = (s) => results.filter((r) => r.status === s).length;
  console.log(
    `\nPlugin launch matrix: ${count("PASS")} passed, ${count("FAIL")} failed, ${count("SKIP")} skipped (${results.length} cells, node ${process.version}, ${process.platform}).`,
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (process.platform === "win32") {
    // The cells use POSIX shell stubs for npm, npx and the global binary. The Windows
    // launcher paths (.cmd shims, taskkill) are unit-tested with injected runners.
    console.log(
      "Plugin launch matrix not run: it needs a POSIX shell (see test/plugin-launcher*.test.ts).",
    );
    return 0;
  }
  const realTools = { npm: realTool("npm"), npx: realTool("npx") };
  const temp = mkdtempSync(path.join(tmpdir(), "agy-plugin-matrix-"));
  const treeRoot = opts.treeRev
    ? exportRevision(opts.treeRev, path.join(temp, "export"))
    : (opts.tree ?? repoRoot);
  const raw = JSON.parse(readFileSync(path.join(treeRoot, "package.json"), "utf8"));
  const pkg = { name: raw.name, version: raw.version };
  const results = [];
  try {
    const bundleDir = await prepareBundle(opts, temp);
    const { trees, bundleIssue } = prepareTrees(treeRoot, bundleDir, temp, pkg);
    const ctx = {
      repoRoot,
      pkg,
      trees,
      realTools,
      pluginCommand,
      bundleFile: path.join(bundleDir, "index.js"),
      matchServer: serverDir(path.join(temp, "match-server"), pkg.name, pkg.version, bundleDir),
      staleServer: serverDir(path.join(temp, "stale-server"), pkg.name, STALE_VERSION, bundleDir),
    };
    const cells = matrixCells().filter(
      (c) => !opts.only || opts.only.test(c.id) || opts.only.test(describeCell(c)),
    );
    const needsPublished = cells.some((c) => c.needs.includes("published"));
    const served =
      needsPublished && isPublished(`${pkg.name}@${pkg.version}`, pkg.version, realTools.npm);
    console.log(`Plugin launch matrix for ${pkg.name}@${pkg.version} from ${treeRoot}`);
    console.log(
      `npm serves ${pkg.version}: ${needsPublished ? served : "not needed"}; prebuilt runtime: ${bundleIssue ?? "verified"}\n`,
    );
    const byId = new Map();
    await runPool(cells, opts.jobs, async (cell) => {
      const description = describeCell(cell);
      // A gate that cannot run the stable shape has not proven it: fail, never skip.
      if (cell.tree.startsWith("stable") && bundleIssue) {
        byId.set(cell.id, {
          id: cell.id,
          description,
          status: "FAIL",
          reasons: [`no usable bundle: ${bundleIssue}`],
        });
        return;
      }
      if (cell.needs.includes("published") && !served) {
        const reason = `npm does not serve ${pkg.name}@${pkg.version}`;
        byId.set(
          cell.id,
          opts.skipUnpublished
            ? { id: cell.id, description, status: "SKIP", reasons: [reason] }
            : { id: cell.id, description, status: "FAIL", reasons: [reason] },
        );
        return;
      }
      const started = Date.now();
      let reasons;
      try {
        reasons = await runCell(ctx, cell, path.join(temp, "cells", cell.id));
      } catch (err) {
        reasons = [`cell setup failed: ${err instanceof Error ? err.message : String(err)}`];
      }
      byId.set(cell.id, {
        id: cell.id,
        description,
        status: reasons.length ? "FAIL" : "PASS",
        reasons,
        ms: Date.now() - started,
      });
    });
    results.push(...cells.map((c) => byId.get(c.id)));
    const registryDescription = `tag cwd=neutral global=none npm=env-prefer-offline cache=stale-packument net=open (verdaccio@${VERDACCIO_VERSION})`;
    if (opts.only && !opts.only.test("registry-stale-packument")) {
      // Filtered out.
    } else if (opts.skipRegistry) {
      results.push({
        id: "registry-stale-packument",
        description: registryDescription,
        status: "SKIP",
        reasons: ["--skip-registry"],
      });
    } else {
      const started = Date.now();
      let reasons;
      try {
        reasons = await runStalePackumentCell(ctx, path.join(temp, "cells", "registry"));
      } catch (err) {
        reasons = [`registry setup failed: ${err instanceof Error ? err.message : String(err)}`];
      }
      results.push({
        id: "registry-stale-packument",
        description: registryDescription,
        status: reasons.length ? "FAIL" : "PASS",
        reasons,
        ms: Date.now() - started,
      });
    }
  } finally {
    if (opts.keep) console.log(`Kept ${temp}`);
    else rmSync(temp, { recursive: true, force: true });
  }
  report(results);
  if (opts.json)
    writeFileSync(
      opts.json,
      `${JSON.stringify({ pkg, node: process.version, platform: process.platform, results }, null, 2)}\n`,
    );
  return results.some((r) => r.status === "FAIL") ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`smoke-plugin-launch: ${err instanceof Error ? err.stack : String(err)}`);
    process.exit(1);
  },
);
