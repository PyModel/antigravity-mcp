import { execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach } from "vitest";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
/**
 * The tree whose `scripts/launch-mcp.mjs` and plugin config the launcher tests exercise.
 * `scripts/replay-launcher-regressions.mjs` points it at an extracted pre-fix revision.
 */
export const SUBJECT_ROOT = path.resolve(process.env.AGY_LAUNCHER_SUBJECT_ROOT ?? REPO_ROOT);
export const SUBJECT_LAUNCHER = path.join(SUBJECT_ROOT, "scripts", "launch-mcp.mjs");
export const NAME = "@pymodel/antigravity-mcp";

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * A temp dir under the real temp path. macOS links /var to /private/var; through the link
 * Node's per-process package.json cache misses, which hid a launcher bug (see R15).
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(realpathSync(tmpdir()), prefix));
  tempDirs.push(dir);
  return dir;
}

/** POSIX single-quoting: safe for any path, spaces and quotes included. */
const shQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * A node script run through a /bin/sh wrapper. A `#!<node>` shebang splits at the first
 * space, so a Node path with a space would never start. The script keeps no extension, as
 * before, so Node loads it the same way.
 */
/** The node script behind a stub written by writeExecutable. */
export function stubScript(file: string): string {
  return path.join(path.dirname(file), ".node-stubs", path.basename(file));
}

export function writeExecutable(file: string, lines: string[]): void {
  const script = stubScript(file);
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, lines.join("\n") + "\n");
  writeFileSync(file, `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(script)} "$@"\n`);
  chmodSync(file, 0o755);
}

/** A plugin root holding the subject launcher and a package.json, without dist/. */
export function makePlugin(root: string, pkg: Record<string, unknown>): string {
  const plugin = path.join(root, "plugin");
  mkdirSync(path.join(plugin, "scripts"), { recursive: true });
  cpSync(SUBJECT_LAUNCHER, path.join(plugin, "scripts", "launch-mcp.mjs"));
  writeFileSync(path.join(plugin, "package.json"), JSON.stringify(pkg));
  return plugin;
}

export interface PrebuiltOptions {
  name?: string;
  version: string;
  /** Source of plugin-runtime/index.js. */
  body?: string;
  /** Text of plugin-runtime/THIRD_PARTY_LICENSES.txt when testing the full 3-file bundle. */
  licenses?: string;
  /** Appended to index.js after hashing, so the recorded sha256 no longer matches. */
  tamper?: string;
}

/** Writes plugin-runtime/{index.js,manifest.json} (and optional licenses) like build-plugin-runtime.mjs. */
export function writePrebuilt(plugin: string, opts: PrebuiltOptions): string {
  const dir = path.join(plugin, "plugin-runtime");
  mkdirSync(dir, { recursive: true });
  const body =
    opts.body ??
    `console.log("prebuilt:${opts.version}:" + process.argv.slice(2).join(","));\nsetTimeout(() => {}, 50);\n`;
  const files: Record<string, { sha256: string; bytes: number }> = {
    "index.js": {
      sha256: createHash("sha256").update(body).digest("hex"),
      bytes: Buffer.byteLength(body),
    },
  };
  writeFileSync(path.join(dir, "index.js"), body + (opts.tamper ?? ""));
  if (opts.licenses !== undefined) {
    files["THIRD_PARTY_LICENSES.txt"] = {
      sha256: createHash("sha256").update(opts.licenses).digest("hex"),
      bytes: Buffer.byteLength(opts.licenses),
    };
    writeFileSync(path.join(dir, "THIRD_PARTY_LICENSES.txt"), opts.licenses);
  }
  const manifest = {
    schema: 1,
    name: opts.name ?? NAME,
    version: opts.version,
    entry: "index.js",
    node: ">=20",
    files,
  };
  writeFileSync(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

export interface GitBundleFixtureOptions {
  root: string;
  pkg: { name: string; version: string };
  launcherPath?: string;
  gitattributesPath?: string;
  gitignorePath?: string;
  body?: string;
  licenses?: string;
}

/**
 * Temporary Git repository holding a tracked, LF-built 3-file `plugin-runtime/` bundle
 * (force-added only in this fixture) so tests exercise real Git checkout EOL filters.
 */
export function createGitBundleRepo(opts: GitBundleFixtureOptions) {
  const origin = path.join(opts.root, "origin-repo");
  const gitHome = path.join(opts.root, "git-home");
  mkdirSync(path.join(origin, "scripts"), { recursive: true });
  mkdirSync(gitHome, { recursive: true });
  const emptyGlobalConfig = path.join(gitHome, "gitconfig-empty");
  writeFileSync(emptyGlobalConfig, "");
  cpSync(opts.launcherPath ?? SUBJECT_LAUNCHER, path.join(origin, "scripts", "launch-mcp.mjs"));
  writeFileSync(path.join(origin, "package.json"), `${JSON.stringify(opts.pkg, null, 2)}\n`);
  if (opts.gitignorePath && existsSync(opts.gitignorePath)) {
    cpSync(opts.gitignorePath, path.join(origin, ".gitignore"));
  }
  if (opts.gitattributesPath && existsSync(opts.gitattributesPath)) {
    cpSync(opts.gitattributesPath, path.join(origin, ".gitattributes"));
  }
  writePrebuilt(origin, {
    name: opts.pkg.name,
    version: opts.pkg.version,
    body: opts.body,
    licenses:
      opts.licenses ??
      "@pymodel/antigravity-mcp\n\nMIT License\nLine 2 of license\nLine 3 of license\n",
  });

  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: gitHome,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: emptyGlobalConfig,
    GIT_AUTHOR_NAME: "launcher-test",
    GIT_AUTHOR_EMAIL: "launcher-test@example.invalid",
    GIT_COMMITTER_NAME: "launcher-test",
    GIT_COMMITTER_EMAIL: "launcher-test@example.invalid",
  };
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: gitEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

  git(origin, ["init", "-q"]);
  git(origin, ["config", "core.autocrlf", "false"]);
  git(origin, ["config", "core.eol", "lf"]);
  git(origin, ["add", "-A"]);
  git(origin, ["add", "-f", "plugin-runtime"]);
  git(origin, ["commit", "-q", "-m", "fixture bundle"]);

  return {
    origin,
    readBlob: (relPath: string): Buffer => git(origin, ["cat-file", "blob", `HEAD:${relPath}`]),
    checkout: (name: string, config: Record<string, string>): string => {
      const dest = path.join(opts.root, name);
      git(opts.root, ["clone", "-q", "--no-checkout", origin, dest]);
      const fullConfig = { "core.attributesfile": "", ...config };
      for (const [k, v] of Object.entries(fullConfig)) {
        git(dest, ["config", k, v]);
      }
      git(dest, ["checkout", "-q", "HEAD"]);
      return dest;
    },
  };
}

/** npm and npx stand-ins that log their argv and fail, as npm does with no registry. */
export function writeNpmTrap(binDir: string): string {
  const log = path.join(binDir, "trap.jsonl");
  for (const tool of ["npm", "npx"]) {
    writeExecutable(path.join(binDir, tool), [
      'const { appendFileSync } = require("node:fs");',
      `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: ${JSON.stringify(tool)}, args: process.argv.slice(2), preferOffline: process.env.npm_config_prefer_offline ?? null }) + "\\n");`,
      `console.error("${tool} must not run here");`,
      "process.exit(97);",
    ]);
  }
  return log;
}

export function readJsonl(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

/** The isolated environment every launcher process runs in: no user caches or npmrc. */
export function isolatedEnv(root: string, binDirs: string[] = []): Record<string, string> {
  const userconfig = path.join(root, "npmrc");
  if (!existsSync(userconfig)) writeFileSync(userconfig, "");
  // Only `node`: the Node bin directory may also hold a real global antigravity-mcp and npm.
  const nodeBin = path.join(root, "node-bin");
  if (!existsSync(nodeBin)) {
    mkdirSync(nodeBin);
    symlinkSync(process.execPath, path.join(nodeBin, "node"));
  }
  return {
    HOME: root,
    PATH: [...binDirs, nodeBin, "/usr/bin", "/bin"].join(path.delimiter),
    XDG_CACHE_HOME: path.join(root, "xdg"),
    npm_config_cache: path.join(root, "npm-cache"),
    npm_config_userconfig: userconfig,
  };
}

export function runLauncher(
  plugin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeout?: number },
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [path.join(plugin, "scripts", "launch-mcp.mjs"), ...args], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    timeout: opts.timeout ?? 30_000,
  });
}

export function faultCodes(xdg: string): string[] {
  return readJsonl(path.join(xdg, "antigravity-mcp", "faults.jsonl"))
    .filter((f) => f.component === "launcher")
    .map((f) => String(f.code ?? "UNKNOWN"));
}

/** JS source of a fake release of `name@version` under `<root>/node_modules`. */
const WRITE_RELEASE_SRC = `(root, version, name) => {
  const pkg = path.join(root, "node_modules", ...name.split("/"));
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(path.join(pkg, "dist", "index.js"),
    'console.log("managed:' + version + ':" + process.argv.slice(2).join(","));\\n');
  const server = path.join(root, "node_modules", "@modelcontextprotocol", "server");
  mkdirSync(server, { recursive: true });
  writeFileSync(path.join(server, "package.json"), JSON.stringify({
    name: "@modelcontextprotocol/server",
    exports: { "./stdio": { import: "./stdio.mjs", require: "./stdio.cjs" } },
  }));
  writeFileSync(path.join(server, "stdio.mjs"), "export {};\\n");
  writeFileSync(path.join(server, "stdio.cjs"), "module.exports = {};\\n");
}`;

/** TS twin of WRITE_RELEASE_SRC (a transformed TS function cannot be serialized). */
export function writeRelease(root: string, version: string, name = NAME): void {
  const pkg = path.join(root, "node_modules", ...name.split("/"));
  mkdirSync(path.join(pkg, "dist"), { recursive: true });
  writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
  writeFileSync(
    path.join(pkg, "dist", "index.js"),
    `console.log("managed:${version}:" + process.argv.slice(2).join(","));\n`,
  );
  const server = path.join(root, "node_modules", "@modelcontextprotocol", "server");
  mkdirSync(server, { recursive: true });
  writeFileSync(
    path.join(server, "package.json"),
    JSON.stringify({
      name: "@modelcontextprotocol/server",
      exports: { "./stdio": { import: "./stdio.mjs", require: "./stdio.cjs" } },
    }),
  );
  writeFileSync(path.join(server, "stdio.mjs"), "export {};\n");
  writeFileSync(path.join(server, "stdio.cjs"), "module.exports = {};\n");
}

/**
 * Fake npm and npx that log their argv.
 *
 * npm resolves `offline` and `prefer-offline` the way npm does (CLI flag, then env, then
 * the userconfig file). Either one fails the install, modelling a machine whose npm cache
 * predates the release: offline refuses the registry (ENOTCACHED), and prefer-offline
 * trusts the stale packument (ETARGET), even beside --prefer-online. Otherwise it prints
 * install chatter on stdout and installs the release pinned in the stage's package.json.
 *
 * npx models what the 2.10.0 launcher hit: run from a checkout of the requested package,
 * it runs the `antigravity-mcp` on PATH; anywhere else it fails like npm without a registry.
 */
export function writeFakeNpm(binDir: string): string {
  const log = path.join(binDir, "npm-calls.jsonl");
  const common = [
    'const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");',
    'const path = require("node:path");',
    'const { spawnSync } = require("node:child_process");',
    "const args = process.argv.slice(2);",
  ];
  writeExecutable(path.join(binDir, "npm"), [
    ...common,
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: "npm", args, cwd: process.cwd() }) + "\\n");`,
    "const flag = (n) => { for (const a of args) { if (a === `--${n}` || a === `--${n}=true`) return true; if (a === `--${n}=false` || a === `--no-${n}`) return false; } return undefined; };",
    'const fromEnv = (n) => { const v = process.env[`npm_config_${n.replaceAll("-", "_")}`]; return v === undefined ? undefined : v === "true"; };',
    'const fromFile = (n) => { try { const line = readFileSync(process.env.npm_config_userconfig, "utf8").split(String.fromCharCode(10)).map((l) => l.replaceAll(" ", "")).find((l) => l.startsWith(n + "=")); return line ? line.endsWith("=true") : undefined; } catch { return undefined; } };',
    "const setting = (n) => flag(n) ?? fromEnv(n) ?? fromFile(n) ?? false;",
    'if (setting("offline")) { console.error("npm error code ENOTCACHED"); process.exit(1); }',
    'if (setting("prefer-offline")) { console.error("npm error code ETARGET (cached packument predates this release)"); process.exit(1); }',
    'console.log("added 5 packages in 1s");',
    'const prefix = args[args.indexOf("--prefix") + 1];',
    'const [name, version] = Object.entries(JSON.parse(readFileSync(path.join(prefix, "package.json"), "utf8")).dependencies)[0];',
    `(${WRITE_RELEASE_SRC})(prefix, version, name);`,
  ]);
  writeExecutable(path.join(binDir, "npx"), [
    ...common,
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ tool: "npx", args, cwd: process.cwd(), preferOffline: process.env.npm_config_prefer_offline ?? null }) + "\\n");`,
    'const spec = args.find((a) => !a.startsWith("-")) ?? "";',
    'const wanted = spec.slice(0, spec.lastIndexOf("@"));',
    'let local = ""; try { local = JSON.parse(readFileSync("package.json", "utf8")).name; } catch {}',
    "if (local && local === wanted) {",
    '  const r = spawnSync("antigravity-mcp", args.slice(args.indexOf(spec) + 1), { stdio: "inherit" });',
    "  process.exit(r.status ?? 1);",
    "}",
    'console.error("npx: no registry"); process.exit(97);',
  ]);
  return log;
}
