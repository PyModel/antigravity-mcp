import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeExecutable } from "./launcher-fixtures.js";
import {
  installManagedRuntime,
  managedRuntimeEntry,
  pruneManagedRuntimes,
  runtimeCacheRoot,
} from "../scripts/launch-mcp.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const NAME = "@pymodel/antigravity-mcp";
const VERSION = "9.9.9";
const META = { name: NAME, version: VERSION };

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Writes a runnable fake release of `name@version` under `<root>/node_modules`. */
function writeRelease(root: string, version: string, name = NAME): void {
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
    JSON.stringify({ name: "@modelcontextprotocol/server", exports: { "./stdio": "./stdio.js" } }),
  );
  writeFileSync(path.join(server, "stdio.js"), "export {};\n");
}

/**
 * A fake `npm` that records its argv, prints install chatter on stdout (which must never
 * reach the MCP stdout), and installs the release named in the stage's package.json.
 */
function writeFakeNpm(binDir: string): string {
  const capture = path.join(binDir, "npm-calls.jsonl");
  // Plain JS mirror of writeRelease: a transformed TS function cannot be serialized.
  const writeReleaseSrc = `(root, version, name) => {
    const pkg = path.join(root, "node_modules", ...name.split("/"));
    mkdirSync(path.join(pkg, "dist"), { recursive: true });
    writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name, version }));
    writeFileSync(path.join(pkg, "dist", "index.js"),
      'console.log("managed:' + version + ':" + process.argv.slice(2).join(","));\\n');
    const server = path.join(root, "node_modules", "@modelcontextprotocol", "server");
    mkdirSync(server, { recursive: true });
    writeFileSync(path.join(server, "package.json"),
      JSON.stringify({ name: "@modelcontextprotocol/server", exports: { "./stdio": "./stdio.js" } }));
    writeFileSync(path.join(server, "stdio.js"), "export {};\\n");
  }`;
  writeExecutable(path.join(binDir, "npm"), [
    'const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");',
    'const path = require("node:path");',
    "const args = process.argv.slice(2);",
    `appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, cwd: process.cwd(), preferOffline: process.env.npm_config_prefer_offline ?? null }) + "\\n");`,
    'console.log("added 5 packages in 1s");',
    "if (process.env.FAKE_NPM_EXIT) process.exit(Number(process.env.FAKE_NPM_EXIT));",
    'const prefix = args[args.indexOf("--prefix") + 1];',
    'const deps = JSON.parse(readFileSync(path.join(prefix, "package.json"), "utf8")).dependencies;',
    "const [name, version] = Object.entries(deps)[0];",
    `const writeRelease = ${writeReleaseSrc};`,
    "writeRelease(prefix, process.env.FAKE_NPM_VERSION || version, name);",
  ]);
  return capture;
}

function readCalls(
  capture: string,
): { args: string[]; cwd: string; preferOffline: string | null }[] {
  if (!existsSync(capture)) return [];
  return readFileSync(capture, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function fixture() {
  const root = tempDir("agy-runtime-");
  const binDir = path.join(root, "bin");
  mkdirSync(binDir);
  const capture = writeFakeNpm(binDir);
  const env = {
    PATH: `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    XDG_CACHE_HOME: path.join(root, "cache"),
  };
  return { root, binDir, capture, env, runtimeRoot: runtimeCacheRoot(env) };
}

describe("managed runtime entry", () => {
  it("accepts only a complete install of exactly the pinned name and version", () => {
    const dir = tempDir("agy-runtime-entry-");
    expect(managedRuntimeEntry(dir, META)).toBeUndefined();
    writeRelease(dir, "9.9.8");
    expect(managedRuntimeEntry(dir, META)).toBeUndefined();
    writeRelease(dir, VERSION);
    const entry = managedRuntimeEntry(dir, META);
    expect(entry).toBe(
      path.join(dir, "node_modules", "@pymodel", "antigravity-mcp", "dist", "index.js"),
    );
    rmSync(path.join(dir, "node_modules", "@modelcontextprotocol"), { recursive: true });
    expect(managedRuntimeEntry(dir, META)).toBeUndefined();
  });

  it("rejects an install missing any declared runtime dependency", () => {
    const dir = tempDir("agy-runtime-deps-");
    writeRelease(dir, VERSION);
    const pkgJson = path.join(dir, "node_modules", "@pymodel", "antigravity-mcp", "package.json");
    writeFileSync(
      pkgJson,
      JSON.stringify({
        name: NAME,
        version: VERSION,
        dependencies: { "@modelcontextprotocol/server": "^2.4.0", zod: "^4.6.7" },
      }),
    );
    // zod is external to the bundle: without it the import fails before MCP starts.
    expect(managedRuntimeEntry(dir, META)).toBeUndefined();
    mkdirSync(path.join(dir, "node_modules", "zod"));
    writeFileSync(path.join(dir, "node_modules", "zod", "package.json"), '{"name":"zod"}');
    expect(managedRuntimeEntry(dir, META)).toBeDefined();
  });

  it("rejects an install whose dependency metadata was emptied", () => {
    const dir = tempDir("agy-runtime-dep-empty-");
    writeRelease(dir, VERSION);
    // Exists on disk, but Node fails the import with ERR_INVALID_PACKAGE_CONFIG.
    writeFileSync(
      path.join(dir, "node_modules", "@modelcontextprotocol", "server", "package.json"),
      "",
    );
    expect(managedRuntimeEntry(dir, META)).toBeUndefined();
  });
});

describe.skipIf(process.platform === "win32")("installManagedRuntime", () => {
  it("installs the pinned release online, with scripts off, into the runtime cache", () => {
    const { capture, env, runtimeRoot } = fixture();
    const result = installManagedRuntime(META, {
      env: { ...env, npm_config_prefer_offline: "true" },
    });
    expect(result).toEqual({
      entry: path.join(
        runtimeRoot,
        VERSION,
        "node_modules",
        "@pymodel",
        "antigravity-mcp",
        "dist",
        "index.js",
      ),
    });
    const [call, ...rest] = readCalls(capture);
    expect(rest).toHaveLength(0);
    // CLI flags outrank an inherited prefer-offline or offline (env or .npmrc). The first
    // made npm trust a packument cached before a release (ETARGET); the second refuses
    // the registry outright (ENOTCACHED).
    expect(call.args).toEqual(
      expect.arrayContaining([
        "install",
        "--prefer-online",
        "--prefer-offline=false",
        "--offline=false",
        "--ignore-scripts",
        "--omit=dev",
      ]),
    );
    // npm ran in the stage it installed to; the stage sits in the runtime root. The
    // stage is renamed away by now, and macOS may report cwd through /private.
    const prefix = call.args[call.args.indexOf("--prefix") + 1];
    expect(path.basename(call.cwd)).toBe(path.basename(prefix));
    expect(path.dirname(prefix)).toBe(runtimeRoot);
    expect(realpathSync(path.dirname(call.cwd))).toBe(realpathSync(runtimeRoot));
    expect(readdirSync(runtimeRoot)).toEqual([VERSION]);
  });

  it("reports a failed install and leaves no partial runtime behind", () => {
    const { env, runtimeRoot } = fixture();
    const result = installManagedRuntime(META, { env: { ...env, FAKE_NPM_EXIT: "1" } });
    expect(result).toMatchObject({
      code: "EXIT_1",
      error: expect.stringContaining("failed (exit 1)"),
    });
    expect(readdirSync(runtimeRoot)).toEqual([]);
  });

  it("rejects an install whose package does not match the pinned version", () => {
    const { env, runtimeRoot } = fixture();
    const result = installManagedRuntime(META, { env: { ...env, FAKE_NPM_VERSION: "2.0.0" } });
    expect(result).toMatchObject({ code: "INCOMPLETE" });
    expect(readdirSync(runtimeRoot)).toEqual([]);
  });

  it("uses a complete install that a concurrent launcher moved into place first", () => {
    const { env, runtimeRoot } = fixture();
    const winner = path.join(runtimeRoot, VERSION);
    writeRelease(winner, VERSION);
    writeFileSync(path.join(winner, "occupied"), "");
    const result = installManagedRuntime(META, { env });
    expect(result).toEqual({ entry: managedRuntimeEntry(winner, META) });
    expect(readdirSync(runtimeRoot)).toEqual([VERSION]);
  });

  it("takes over a stale replacement lock left by a killed launcher", () => {
    const { env, runtimeRoot } = fixture();
    const broken = path.join(runtimeRoot, VERSION);
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, "partial"), "");
    const lock = path.join(runtimeRoot, `.lock-${VERSION}`);
    mkdirSync(lock);
    const old = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(lock, old, old);
    const result = installManagedRuntime(META, { env });
    expect(result).toEqual({ entry: managedRuntimeEntry(broken, META) });
    expect(result.entry).toBeDefined();
    expect(readdirSync(runtimeRoot)).toEqual([VERSION]);
  });

  it("replaces a broken runtime directory instead of failing every later start", () => {
    const { capture, env, runtimeRoot } = fixture();
    const broken = path.join(runtimeRoot, VERSION);
    writeRelease(broken, VERSION);
    rmSync(path.join(broken, "node_modules", "@modelcontextprotocol"), { recursive: true });
    const result = installManagedRuntime(META, { env });
    expect(result).toEqual({ entry: managedRuntimeEntry(broken, META) });
    expect(result.entry).toBeDefined();
    expect(readCalls(capture)).toHaveLength(1);
    expect(readdirSync(runtimeRoot)).toEqual([VERSION]);
  });

  it("reports npm that cannot start", () => {
    const { root } = fixture();
    const result = installManagedRuntime(META, {
      env: { PATH: path.join(root, "empty"), XDG_CACHE_HOME: path.join(root, "cache") },
    });
    expect(result).toMatchObject({ code: "ENOENT" });
  });
});

describe("installManagedRuntime on Windows", () => {
  it("runs npm through its .cmd shim and keeps stdout off the MCP channel", () => {
    const cache = tempDir("agy-runtime-win-");
    const calls: { command: string; args: readonly string[]; options: Record<string, unknown> }[] =
      [];
    const result = installManagedRuntime(META, {
      env: { XDG_CACHE_HOME: cache, SystemRoot: "C:\\Windows" },
      platform: "win32",
      run: (command, args, options) => {
        calls.push({ command, args, options });
        return { status: 1, signal: null };
      },
    });
    expect(result).toMatchObject({ code: "EXIT_1" });
    expect(calls).toHaveLength(1);
    const [{ command, args, options }] = calls;
    // npm-cli.js beside node.exe when present, otherwise cmd.exe running npm.cmd.
    expect(command === process.execPath || command === "C:\\Windows\\System32\\cmd.exe").toBe(true);
    expect(args.join(" ")).toMatch(/npm(?:\.cmd|-cli\.js).* install --prefix /);
    expect(options.stdio).toEqual(["ignore", 2, 2]);
    expect(readdirSync(runtimeCacheRoot({ XDG_CACHE_HOME: cache }))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "pruneManagedRuntimes permission errors",
  () => {
    it("does not throw when an old runtime cannot be removed", () => {
      const root = tempDir("agy-runtime-prune-perm-");
      const now = Date.now();
      for (const [name, ageMs] of [
        ["1.0.0", 9_000],
        ["1.1.0", 3_000],
        ["1.2.0", 2_000],
      ] as const) {
        mkdirSync(path.join(root, name, "locked", "inner"), { recursive: true });
        const t = (now - ageMs) / 1000;
        utimesSync(path.join(root, name), t, t);
      }
      const locked = path.join(root, "1.0.0", "locked");
      chmodSync(locked, 0o000);
      try {
        expect(() => pruneManagedRuntimes(root, "2.0.0", now)).not.toThrow();
      } finally {
        chmodSync(locked, 0o755);
      }
      expect(readdirSync(root).sort()).toEqual(["1.0.0", "1.1.0", "1.2.0"]);
    });
  },
);

describe("pruneManagedRuntimes", () => {
  it("keeps the current release and the two newest others, and drops abandoned stages", () => {
    const root = tempDir("agy-runtime-prune-");
    const now = Date.now();
    const make = (name: string, ageMs: number) => {
      mkdirSync(path.join(root, name));
      const t = (now - ageMs) / 1000;
      utimesSync(path.join(root, name), t, t);
    };
    make("1.0.0", 5_000);
    make("1.1.0", 4_000);
    make("1.2.0", 3_000);
    make("1.3.0", 2_000);
    make("2.0.0", 9_000);
    make(".stage-2.0.0-old", 2 * 60 * 60_000);
    make(".stage-2.0.0-live", 1_000);
    make("not-a-version", 9_000);
    pruneManagedRuntimes(root, "2.0.0", now);
    expect(readdirSync(root).sort()).toEqual(
      [".stage-2.0.0-live", "1.2.0", "1.3.0", "2.0.0", "not-a-version"].sort(),
    );
  });
});

describe.skipIf(process.platform === "win32")("plugin launcher with a managed runtime", () => {
  function launchFixture() {
    const fx = fixture();
    const plugin = path.join(fx.root, "plugin");
    mkdirSync(path.join(plugin, "scripts"), { recursive: true });
    cpSync(
      path.join(REPO_ROOT, "scripts", "launch-mcp.mjs"),
      path.join(plugin, "scripts", "launch-mcp.mjs"),
    );
    writeFileSync(path.join(plugin, "package.json"), JSON.stringify(META));
    // A stale global binary, and a working directory that is a checkout of this package:
    // npx resolved the spec against that checkout and ran the stale global binary.
    writeFileSync(
      path.join(fx.binDir, "antigravity-mcp"),
      `#!${process.execPath}\nconsole.log("stale-global:2.0.0");\n`,
    );
    chmodSync(path.join(fx.binDir, "antigravity-mcp"), 0o755);
    const checkout = path.join(fx.root, "checkout");
    mkdirSync(checkout);
    writeFileSync(path.join(checkout, "package.json"), JSON.stringify(META));
    const launch = (args: string[], extraEnv: Record<string, string> = {}) =>
      spawnSync(process.execPath, [path.join(plugin, "scripts", "launch-mcp.mjs"), ...args], {
        cwd: checkout,
        env: { ...fx.env, ...extraEnv },
        encoding: "utf8",
        timeout: 30_000,
      });
    return { ...fx, launch };
  }

  it("installs once, keeps npm output off stdout, then starts without npm", () => {
    const { capture, launch } = launchFixture();
    const first = launch(["--version"]);
    expect(first.status).toBe(0);
    expect(first.stdout).toBe(`managed:${VERSION}:--version\n`);
    expect(first.stderr).toContain("added 5 packages");
    expect(readCalls(capture)).toHaveLength(1);

    // npm now fails, as it does offline: the cached runtime must not need it.
    const second = launch(["--version"], { FAKE_NPM_EXIT: "1" });
    expect(second.status).toBe(0);
    expect(second.stdout).toBe(`managed:${VERSION}:--version\n`);
    expect(readCalls(capture)).toHaveLength(1);
  }, 35_000);

  it("exits 1 with a restore hint and a fault record when the install fails", () => {
    const { env, launch, runtimeRoot } = launchFixture();
    const res = launch([], { FAKE_NPM_EXIT: "1" });
    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(
      `installing ${NAME}@${VERSION} into the launcher runtime cache failed`,
    );
    expect(res.stderr).toContain(`npm install -g ${NAME}@${VERSION}`);
    expect(readdirSync(runtimeRoot)).toEqual([]);
    const faults = readFileSync(
      path.join(env.XDG_CACHE_HOME, "antigravity-mcp", "faults.jsonl"),
      "utf8",
    );
    expect(JSON.parse(faults.trim())).toMatchObject({
      category: "launcher_exit",
      code: "INSTALL_EXIT_1",
      version: VERSION,
    });
  }, 35_000);
});
