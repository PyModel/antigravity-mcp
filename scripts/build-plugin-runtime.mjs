#!/usr/bin/env node
/**
 * Builds the self-contained plugin runtime that release.yml commits to the `stable`
 * branch, so a Claude Code plugin installed from git starts with no npm and no network.
 *
 * Output (default `plugin-runtime/`, gitignored on main):
 *   index.js                  src/index.ts with every dependency bundled (no externals)
 *   THIRD_PARTY_LICENSES.txt  license texts of the bundled packages
 *   manifest.json             { schema, name, version, entry, node, files: { <file>: { sha256, bytes } } }
 *
 * The build is deterministic: the same tree and lockfile give the same bytes on any OS,
 * so the release gate compares manifest hashes across its matrix cells.
 *
 * Usage: node scripts/build-plugin-runtime.mjs [--out-dir <dir>]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";

export const PREBUILT_ENTRY = "index.js";
export const PREBUILT_LICENSES = "THIRD_PARTY_LICENSES.txt";
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
const LICENSE_FILE_RE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function sha256(body) {
  return createHash("sha256").update(body).digest("hex");
}

/** `node_modules/<name>` or `node_modules/@scope/<name>` roots that an input path lives in. */
function packageRootOf(input) {
  const parts = input.split("/");
  const at = parts.lastIndexOf("node_modules");
  if (at === -1) return undefined;
  const scoped = parts[at + 1]?.startsWith("@");
  const end = at + (scoped ? 3 : 2);
  return parts.length > end ? parts.slice(0, end).join("/") : undefined;
}

function licenseText(root, pkgRoot) {
  const dir = path.join(root, pkgRoot);
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const files = readdirSync(dir)
    .filter((f) => LICENSE_FILE_RE.test(f))
    .sort();
  const body = files
    .map((f) => readFileSync(path.join(dir, f), "utf8").replaceAll("\r\n", "\n").trim())
    .join("\n\n");
  const license = typeof pkg.license === "string" ? pkg.license : "see package";
  return `${pkg.name}@${pkg.version} (${license})\n\n${body || "No license file shipped."}`;
}

function thirdPartyLicenses(root, inputs) {
  const roots = [...new Set(inputs.map(packageRootOf).filter(Boolean))].sort();
  const own = readFileSync(path.join(root, "LICENSE"), "utf8").replaceAll("\r\n", "\n").trim();
  const sections = [
    `@pymodel/antigravity-mcp\n\n${own}`,
    ...roots.map((r) => licenseText(root, r)),
  ];
  return `${sections.join(`\n\n${"-".repeat(72)}\n\n`)}\n`;
}

/** Fails unless the bundle's only imports are Node built-ins. */
function assertSelfContained(metafile) {
  for (const output of Object.values(metafile.outputs)) {
    for (const imp of output.imports) {
      if (imp.external && !BUILTINS.has(imp.path)) {
        throw new Error(`plugin runtime imports "${imp.path}", which is not bundled`);
      }
    }
  }
}

// Written first and removed last: a directory holding it is a build of ours that stopped.
const BUILD_MARKER = ".build-in-progress";

/** True when `dir` is `root` or one of its ancestors (`p` is injectable for win32 tests). */
export function isRepoOrAncestor(dir, root, p = path) {
  const rel = p.relative(p.resolve(dir), p.resolve(root));
  // On Windows a path on another drive comes back absolute: not an ancestor.
  return rel === "" || (!rel.startsWith("..") && !p.isAbsolute(rel));
}

/**
 * The build empties `outDir` first, so it must be absent, empty, an earlier bundle (it holds
 * manifest.json) or a stopped build of ours. A mistyped `--out-dir .` or `--out-dir ~` is
 * refused, never deleted.
 */
export function assertReplaceableOutDir(outDir, root) {
  const resolved = path.resolve(outDir);
  if (isRepoOrAncestor(resolved, root)) {
    throw new Error(`--out-dir ${outDir} is the repository or one of its parents`);
  }
  let entries;
  try {
    entries = readdirSync(resolved);
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
  if (entries.length && !entries.includes("manifest.json") && !entries.includes(BUILD_MARKER)) {
    throw new Error(`--out-dir ${outDir} is not empty and holds no earlier plugin runtime`);
  }
}

export async function buildPluginRuntime({
  root = ROOT,
  outDir = path.join(root, "plugin-runtime"),
} = {}) {
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  const { build } = await import("esbuild");
  assertReplaceableOutDir(outDir, root);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, BUILD_MARKER), "");
  try {
    const built = await writeBundle(root, outDir, pkg, build);
    rmSync(path.join(outDir, BUILD_MARKER));
    return built;
  } catch (err) {
    // The directory is ours now: leave nothing half-built behind.
    rmSync(outDir, { recursive: true, force: true });
    throw err;
  }
}

async function writeBundle(root, outDir, pkg, build) {
  const entryFile = path.join(outDir, PREBUILT_ENTRY);
  const result = await build({
    absWorkingDir: root,
    entryPoints: ["src/index.ts"],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile: entryFile,
    metafile: true,
    legalComments: "none",
    logLevel: "warning",
  });
  assertSelfContained(result.metafile);
  writeFileSync(
    path.join(outDir, PREBUILT_LICENSES),
    thirdPartyLicenses(root, Object.keys(result.metafile.inputs)),
  );
  const files = {};
  for (const file of [PREBUILT_ENTRY, PREBUILT_LICENSES]) {
    const body = readFileSync(path.join(outDir, file));
    files[file] = { sha256: sha256(body), bytes: body.length };
  }
  const manifest = {
    schema: 1,
    name: pkg.name,
    version: pkg.version,
    entry: PREBUILT_ENTRY,
    node: pkg.engines?.node ?? ">=20",
    files,
  };
  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(path.join(outDir, "manifest.json"), manifestBody);
  return { manifest, manifestSha256: sha256(manifestBody), outDir };
}

function parseOutDir(argv) {
  const at = argv.indexOf("--out-dir");
  if (at === -1) return undefined;
  const value = argv[at + 1];
  if (!value || value.startsWith("-")) throw new Error("--out-dir needs a directory");
  return path.resolve(value);
}

if (isMain(import.meta.url)) {
  try {
    const outDir = parseOutDir(process.argv.slice(2));
    const {
      manifest,
      manifestSha256,
      outDir: dir,
    } = await buildPluginRuntime(outDir ? { outDir } : {});
    if (!existsSync(path.join(dir, manifest.entry))) throw new Error("bundle entry missing");
    const kib = Math.round(manifest.files[PREBUILT_ENTRY].bytes / 1024);
    console.log(
      `Built ${manifest.name}@${manifest.version} plugin runtime in ${path.relative(process.cwd(), dir) || "."} (${kib} KiB, manifest sha256 ${manifestSha256}).`,
    );
  } catch (err) {
    console.error(`build-plugin-runtime: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
