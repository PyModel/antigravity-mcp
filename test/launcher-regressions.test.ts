/**
 * One regression case per launcher bug fixed in the history of scripts/launch-mcp.mjs
 * (and its plugin config). Each case runs against SUBJECT_ROOT, which defaults to this
 * checkout; scripts/replay-launcher-regressions.mjs points it at each fix's parent
 * revision and requires the case to fail there and pass here.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  NAME,
  SUBJECT_LAUNCHER,
  SUBJECT_ROOT,
  createGitBundleRepo,
  faultCodes,
  isolatedEnv,
  makePlugin,
  readJsonl,
  runLauncher,
  tempDir,
  stubScript,
  writeExecutable,
  writeFakeNpm,
  writeNpmTrap,
  writePrebuilt,
  writeRelease,
} from "./launcher-fixtures.js";

const VERSION = "9.9.9";
const posix = process.platform !== "win32";

async function subject(): Promise<Record<string, unknown>> {
  return (await import(pathToFileURL(SUBJECT_LAUNCHER).href)) as Record<string, unknown>;
}

/** A plugin (no dist/) with npm/npx traps, an isolated cache, and a bin dir for a global. */
function world(pkg: Record<string, unknown> = { name: NAME, version: VERSION }) {
  const root = tempDir("agy-regress-");
  const plugin = makePlugin(root, pkg);
  const binDir = path.join(root, "bin");
  const trapDir = path.join(root, "trap");
  const trap = writeNpmTrap(trapDir);
  mkdirSync(binDir, { recursive: true });
  const env = isolatedEnv(root, [binDir, trapDir]);
  return { root, plugin, binDir, trap, env };
}

/** A world whose npm installs releases (see writeFakeNpm) instead of trapping. */
function npmWorld() {
  const root = tempDir("agy-regress-npm-");
  const plugin = makePlugin(root, { name: NAME, version: VERSION });
  const binDir = path.join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const calls = writeFakeNpm(binDir);
  const env = isolatedEnv(root, [binDir]);
  return { root, plugin, binDir, calls, env };
}

/** A global antigravity-mcp of `version` that logs signals once it is running. */
function writeSignalGlobal(binDir: string, version: string): void {
  writeExecutable(path.join(binDir, "antigravity-mcp"), [
    `if (process.argv.includes("--version")) { console.log(${JSON.stringify(version)}); process.exit(0); }`,
    'for (const s of ["SIGINT", "SIGHUP"]) process.on(s, () => console.log("GOT_" + s));',
    'process.on("SIGTERM", () => { console.log("GOT_SIGTERM"); process.exit(0); });',
    'console.log("READY");',
    "setInterval(() => {}, 1000);",
    "setTimeout(() => process.exit(1), 60_000);",
  ]);
}

/** Starts the launcher in its own process group and sends `signals` once the server runs. */
async function signalRun(signals: NodeJS.Signals[]) {
  const w = world();
  writeSignalGlobal(w.binDir, VERSION);
  const child = spawn(process.execPath, [path.join(w.plugin, "scripts", "launch-mcp.mjs")], {
    cwd: w.root,
    env: w.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  let out = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString("utf8")));
  const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));
  const waitFor = async (text: string, ms = 5_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline && !out.includes(text))
      await new Promise((r) => setTimeout(r, 25));
    return out.includes(text);
  };
  try {
    expect(await waitFor("READY")).toBe(true);
    for (const signal of signals) {
      child.kill(signal);
      expect(await waitFor(`GOT_${signal}`), `${signal} reached the server`).toBe(true);
    }
    return await Promise.race([
      exited,
      new Promise<"running">((r) => setTimeout(() => r("running"), 5_000)),
    ]);
  } finally {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The process group already exited.
    }
  }
}

describe.skipIf(!posix)("launcher regressions (process level)", () => {
  it("R01 refuses a global antigravity-mcp of another version when package.json has no version", () => {
    const w = world({ name: NAME });
    writeExecutable(path.join(w.binDir, "antigravity-mcp"), [
      'if (process.argv.includes("--version")) { console.log("0.0.1"); process.exit(0); }',
      'console.log("STALE-GLOBAL-RAN");',
    ]);
    const res = runLauncher(w.plugin, [], { cwd: w.root, env: w.env });
    expect(res.stdout).not.toContain("STALE-GLOBAL-RAN");
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/invalid package\.json/);
  });

  it("R02 bounds the version probe of a global binary that ignores SIGTERM", () => {
    const w = world();
    writeExecutable(path.join(w.binDir, "antigravity-mcp"), [
      'process.on("SIGTERM", () => {});',
      "setTimeout(() => {}, 120_000);",
    ]);
    const started = Date.now();
    const res = runLauncher(w.plugin, [], { cwd: w.root, env: w.env, timeout: 45_000 });
    // 5 s probe, then the trapped install fails at once; a SIGTERM-only probe waits 120 s.
    expect(res.signal).toBeNull();
    expect(res.status).toBe(1);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it("R03 forwards SIGTERM to the running server after an earlier SIGINT", async () => {
    expect(await signalRun(["SIGINT", "SIGTERM"])).toBe(0);
  }, 30_000);

  it("R04 forwards SIGHUP to the running server", async () => {
    expect(await signalRun(["SIGHUP"])).toBe("running");
  }, 30_000);

  it("R08 reports a failed server exit with a restore hint and a fault record", () => {
    const w = world();
    writeExecutable(path.join(w.binDir, "antigravity-mcp"), [
      `if (process.argv.includes("--version")) { console.log("${VERSION}"); process.exit(0); }`,
      "process.exit(3);",
    ]);
    const res = runLauncher(w.plugin, [], { cwd: w.root, env: w.env });
    expect(res.status).toBe(3);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain(`npm install -g ${NAME}@${VERSION}`);
    expect(faultCodes(w.env.XDG_CACHE_HOME)).toContain("EXIT_3");
  });

  it("R09 starts a stable install whose version npm does not serve, with no npm at all", () => {
    const w = world();
    writePrebuilt(w.plugin, { version: VERSION });
    const res = runLauncher(w.plugin, ["--version"], { cwd: w.root, env: w.env });
    expect(res.stdout).toBe(`prebuilt:${VERSION}:--version\n`);
    expect(res.status).toBe(0);
    expect(readJsonl(w.trap)).toEqual([]);
  });

  it("R10 never runs npx and never forces prefer-offline on the first start", () => {
    const w = npmWorld();
    const res = runLauncher(w.plugin, ["--version"], { cwd: w.root, env: w.env });
    const calls = readJsonl(w.calls);
    expect(calls.map((c) => c.tool)).toEqual(["npm"]);
    expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
    expect(res.stderr).toContain("added 5 packages");
  });

  it("R11 serves the pinned release from a checkout of this package with a stale global on PATH", () => {
    const w = npmWorld();
    writeExecutable(path.join(w.binDir, "antigravity-mcp"), [
      'if (process.argv.includes("--version")) { console.log("0.0.1"); process.exit(0); }',
      'console.log("stale-global:0.0.1");',
    ]);
    const checkout = path.join(w.root, "checkout");
    mkdirSync(checkout);
    writeFileSync(
      path.join(checkout, "package.json"),
      JSON.stringify({ name: NAME, version: VERSION }),
    );
    const res = runLauncher(w.plugin, [], { cwd: checkout, env: w.env });
    expect(res.stdout).toBe(`managed:${VERSION}:\n`);
  });

  it.each([
    ["env", { npm_config_prefer_offline: "true" }, ""],
    [".npmrc", {}, "prefer-offline=true\n"],
  ])(
    "R12 overrides an inherited prefer-offline (%s) on the first install",
    (_how, extra, npmrc) => {
      const w = npmWorld();
      writeFileSync(w.env.npm_config_userconfig, npmrc);
      const res = runLauncher(w.plugin, ["--version"], {
        cwd: w.root,
        env: { ...w.env, ...extra },
      });
      expect(res.stderr).not.toContain("ETARGET");
      expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
    },
  );

  it.each([
    ["env", { npm_config_offline: "true" }, ""],
    [".npmrc", {}, "offline=true\n"],
  ])("R13 overrides an inherited offline (%s) on the first install", (_how, extra, npmrc) => {
    const w = npmWorld();
    writeFileSync(w.env.npm_config_userconfig, npmrc);
    const res = runLauncher(w.plugin, ["--version"], { cwd: w.root, env: { ...w.env, ...extra } });
    expect(res.stderr).not.toContain("ENOTCACHED");
    expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
  });

  it("R15 replaces a partly deleted runtime directory and serves on that same start", () => {
    const w = npmWorld();
    const broken = path.join(w.env.XDG_CACHE_HOME, "antigravity-mcp", "runtime", VERSION);
    writeRelease(broken, VERSION);
    rmSync(path.join(broken, "node_modules", "@modelcontextprotocol"), { recursive: true });
    // The entry imports the dependency, as the real server does.
    const entry = path.join(
      broken,
      "node_modules",
      "@pymodel",
      "antigravity-mcp",
      "dist",
      "index.js",
    );
    writeFileSync(entry, 'import "@modelcontextprotocol/server/stdio";\nconsole.log("broken");\n');
    const res = runLauncher(w.plugin, ["--version"], { cwd: w.root, env: w.env });
    expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
    expect(res.status).toBe(0);
    expect(readJsonl(w.calls)).toHaveLength(1);
  });

  it("R16 imports a runtime that replaced a broken one in the same process", () => {
    const w = npmWorld();
    // Release whose entry imports its dependency, as the real server does.
    const fakeNpm = stubScript(path.join(w.binDir, "npm"));
    writeFileSync(
      fakeNpm,
      readFileSync(fakeNpm, "utf8").replace(
        'console.log("added 5 packages in 1s");',
        'console.log("added 5 packages in 1s"); process.on("exit", () => { const e = path.join(prefix, "node_modules", ...name.split("/"), "dist", "index.js"); writeFileSync(e, \'import "@modelcontextprotocol/server/stdio";\\nconsole.log("imported");\\n\'); });',
      ),
    );
    const broken = path.join(w.env.XDG_CACHE_HOME, "antigravity-mcp", "runtime", VERSION);
    writeRelease(broken, VERSION);
    rmSync(path.join(broken, "node_modules", "@modelcontextprotocol"), { recursive: true });
    const res = runLauncher(w.plugin, [], { cwd: w.root, env: w.env });
    expect(res.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
    expect(res.stdout).toBe("imported\n");
  });

  it("R17 never runs a bundle whose sha256 does not match, records why, and falls through", () => {
    const w = world();
    writePrebuilt(w.plugin, { version: VERSION, tamper: '\nconsole.log("TAMPERED");' });
    writeRelease(path.join(w.env.XDG_CACHE_HOME, "antigravity-mcp", "runtime", VERSION), VERSION);
    const res = runLauncher(w.plugin, ["--version"], { cwd: w.root, env: w.env });
    expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
    expect(faultCodes(w.env.XDG_CACHE_HOME)).toEqual(["PREBUILT_SHA"]);
    expect(readJsonl(w.trap)).toEqual([]);
  });
});

describe("launcher regressions (unit level, injected platform)", () => {
  it("R05 runs Windows .cmd shims through node or a hardened cmd.exe (Node 20.12+/24 EINVAL)", async () => {
    const resolve = (await subject()).resolveSpawnInvocation as (
      command: string,
      args: string[],
      opts: Record<string, unknown>,
    ) => { command: string; args: string[]; windowsVerbatimArguments?: boolean };
    expect(typeof resolve).toBe("function");
    const node = "C:\\Program Files\\nodejs\\node.exe";
    expect(
      resolve("npx.cmd", ["-y", "x@1.0.0"], {
        platform: "win32",
        execPath: node,
        exists: (p: string) => p.endsWith("npx-cli.js"),
      }),
    ).toEqual({
      command: node,
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js", "-y", "x@1.0.0"],
    });
    expect(
      resolve("antigravity-mcp.cmd", ["--version"], {
        platform: "win32",
        env: { SystemRoot: "D:\\Win" },
        exists: () => false,
      }),
    ).toEqual({
      command: "D:\\Win\\System32\\cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", '""antigravity-mcp.cmd" --version"'],
      windowsVerbatimArguments: true,
    });
    expect(() =>
      resolve("antigravity-mcp.cmd", ["%PATH%"], { platform: "win32", exists: () => false }),
    ).toThrow();
  });

  it("R06 exits 1 when the server's signal cannot be re-raised (Windows ENOSYS)", async () => {
    const relay = (await subject()).relayChildExit as (
      result: { code: number | null; signal: string | null },
      deps: Record<string, unknown>,
    ) => void;
    expect(typeof relay).toBe("function");
    const exit = vi.fn();
    relay(
      { code: null, signal: "SIGHUP" },
      {
        exit,
        reraise: () => {
          throw Object.assign(new Error("ENOSYS"), { code: "ENOSYS" });
        },
      },
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("R07 stops the whole Windows process tree with System32 taskkill, once", async () => {
    const forward = (await subject()).forwardSignalToChild as (
      child: Record<string, unknown>,
      signal: string,
      deps: Record<string, unknown>,
    ) => void;
    expect(typeof forward).toBe("function");
    const kill = vi.fn(() => true);
    const child = { pid: 4242, exitCode: null, signalCode: null, kill };
    const taskkill = vi.fn(() => 0);
    const deps = { platform: "win32", env: { SystemRoot: "C:\\Windows" }, runTaskkill: taskkill };
    forward(child, "SIGINT", deps);
    forward(child, "SIGTERM", deps);
    expect(taskkill).toHaveBeenCalledTimes(1);
    expect(taskkill).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", [
      "/PID",
      "4242",
      "/T",
      "/F",
    ]);
    expect(kill).not.toHaveBeenCalled();
  });

  it("R14 keeps ${CLAUDE_PLUGIN_ROOT} out of the project MCP config", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(SUBJECT_ROOT, ".claude-plugin", "plugin.json"), "utf8"),
    );
    // With no mcpServers entry, Claude Code reads the plugin's root .mcp.json.
    const pluginMcp = path.join(SUBJECT_ROOT, String(manifest.mcpServers ?? ".mcp.json"));
    const server = JSON.parse(readFileSync(pluginMcp, "utf8")).mcpServers.antigravity;
    expect(server.args).toContain("${CLAUDE_PLUGIN_ROOT}/scripts/launch-mcp.mjs");
    // Claude Code also loads a root .mcp.json as this repository's project config, where
    // the variable stays literal and the server cannot start (MODULE_NOT_FOUND).
    const rootMcp = path.join(SUBJECT_ROOT, ".mcp.json");
    expect(path.resolve(pluginMcp)).not.toBe(path.resolve(rootMcp));
    if (existsSync(rootMcp))
      expect(readFileSync(rootMcp, "utf8")).not.toContain("${CLAUDE_PLUGIN_ROOT}");
  });

  it("R18 keeps plugin-runtime/ byte-exact on Windows CRLF checkouts via root .gitattributes", async () => {
    const root = tempDir("agy-regress-r18-");
    const subjectAttrs = path.join(SUBJECT_ROOT, ".gitattributes");
    const subjectIgnore = path.join(SUBJECT_ROOT, ".gitignore");
    const repo = createGitBundleRepo({
      root,
      pkg: { name: NAME, version: VERSION },
      launcherPath: SUBJECT_LAUNCHER,
      gitattributesPath: existsSync(subjectAttrs) ? subjectAttrs : undefined,
      gitignorePath: existsSync(subjectIgnore) ? subjectIgnore : undefined,
    });
    const checkedOut = repo.checkout("co", { "core.autocrlf": "true", "core.eol": "crlf" });
    for (const file of ["index.js", "THIRD_PARTY_LICENSES.txt", "manifest.json"]) {
      const disk = readFileSync(path.join(checkedOut, "plugin-runtime", file));
      const blob = repo.readBlob(`plugin-runtime/${file}`);
      expect(disk.equals(blob), `${file} must match its Git blob under core.autocrlf=true`).toBe(
        true,
      );
    }
    const verify = (await subject()).verifyPrebuiltRuntime as (
      pluginRoot: string,
      meta: { name: string; version: string },
    ) => { entry?: string; code?: string } | undefined;
    expect(verify(checkedOut, { name: NAME, version: VERSION })).toEqual({
      entry: path.join(checkedOut, "plugin-runtime", "index.js"),
    });
    if (posix) {
      const trapDir = path.join(root, "trap");
      const trap = writeNpmTrap(trapDir);
      const env: Record<string, string> = {
        ...isolatedEnv(root, [trapDir]),
        ANTIGRAVITY_MCP_LAUNCHER_TRACE: "1",
        http_proxy: "http://127.0.0.1:9",
        https_proxy: "http://127.0.0.1:9",
      };
      for (let i = 0; i < 2; i++) {
        const res = runLauncher(checkedOut, ["--version"], { cwd: root, env });
        expect(res.status).toBe(0);
        expect(res.stdout).toBe(`prebuilt:${VERSION}:--version\n`);
        expect(res.stderr).toContain("source=prebuilt");
        expect(readJsonl(trap)).toEqual([]);
        expect(faultCodes(env.XDG_CACHE_HOME)).toEqual([]);
      }
    }
  });
});
