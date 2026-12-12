import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  installManagedRuntime,
  relayChildExit,
  resolveLaunchPlan,
  verifyPrebuiltRuntime,
} from "../scripts/launch-mcp.mjs";
import {
  assertReplaceableOutDir,
  buildPluginRuntime,
  isRepoOrAncestor,
} from "../scripts/build-plugin-runtime.mjs";
import {
  NAME,
  REPO_ROOT,
  faultCodes,
  isolatedEnv,
  makePlugin,
  readJsonl,
  runLauncher,
  tempDir,
  writeNpmTrap,
  writePrebuilt,
} from "./launcher-fixtures.js";

const VERSION = "9.9.9";
const META = { name: NAME, version: VERSION };

function manifestOf(plugin: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(plugin, "plugin-runtime", "manifest.json"), "utf8"));
}

function rewriteManifest(plugin: string, edit: (m: Record<string, unknown>) => void): void {
  const manifest = manifestOf(plugin);
  edit(manifest);
  writeFileSync(path.join(plugin, "plugin-runtime", "manifest.json"), JSON.stringify(manifest));
}

describe("verifyPrebuiltRuntime", () => {
  it("returns nothing when the plugin has no prebuilt runtime", () => {
    expect(verifyPrebuiltRuntime(tempDir("agy-prebuilt-none-"), META)).toBeUndefined();
  });

  it("accepts a bundle whose manifest names exactly this release and whose hashes match", () => {
    const plugin = tempDir("agy-prebuilt-ok-");
    const dir = writePrebuilt(plugin, { version: VERSION });
    expect(verifyPrebuiltRuntime(plugin, META)).toEqual({ entry: path.join(dir, "index.js") });
  });

  it("rejects a bundle file that does not match its recorded sha256", () => {
    const plugin = tempDir("agy-prebuilt-sha-");
    writePrebuilt(plugin, { version: VERSION, tamper: "//x" });
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_SHA" });
  });

  it("rejects a same-size bundle with different bytes", () => {
    const plugin = tempDir("agy-prebuilt-flip-");
    const dir = writePrebuilt(plugin, { version: VERSION });
    const file = path.join(dir, "index.js");
    const body = readFileSync(file, "utf8");
    writeFileSync(file, body.replace("prebuilt", "prebuilT"));
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_SHA" });
  });

  it("rejects a bundle built for another release or package", () => {
    const plugin = tempDir("agy-prebuilt-ver-");
    writePrebuilt(plugin, { version: "9.9.8" });
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({
      code: "PREBUILT_VERSION",
      error: expect.stringContaining(`${NAME}@9.9.8`),
    });
    const other = tempDir("agy-prebuilt-name-");
    writePrebuilt(other, { version: VERSION, name: "@evil/antigravity-mcp" });
    expect(verifyPrebuiltRuntime(other, META)).toMatchObject({ code: "PREBUILT_VERSION" });
  });

  it("rejects a partial runtime directory and an unreadable manifest", () => {
    const partial = tempDir("agy-prebuilt-partial-");
    mkdirSync(path.join(partial, "plugin-runtime"));
    expect(verifyPrebuiltRuntime(partial, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
    const garbled = tempDir("agy-prebuilt-json-");
    writePrebuilt(garbled, { version: VERSION });
    writeFileSync(path.join(garbled, "plugin-runtime", "manifest.json"), "{not json");
    expect(verifyPrebuiltRuntime(garbled, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
  });

  it("rejects a listed file that is missing", () => {
    const plugin = tempDir("agy-prebuilt-missing-");
    const dir = writePrebuilt(plugin, { version: VERSION });
    rmSync(path.join(dir, "index.js"));
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MISSING" });
  });

  it.each([
    ["../escape.js"],
    ["/etc/passwd"],
    ["C:/Windows/evil.js"],
    ["sub\\..\\evil.js"],
    ["./index.js"],
    ["a//b.js"],
  ])("rejects the unsafe manifest path %s (POSIX and Windows forms)", (file) => {
    const plugin = tempDir("agy-prebuilt-path-");
    writePrebuilt(plugin, { version: VERSION });
    rewriteManifest(plugin, (m) => {
      const files = m.files as Record<string, unknown>;
      files[file] = files["index.js"];
      m.entry = file;
    });
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
  });

  it("rejects an entry that the manifest does not hash, and an unknown schema", () => {
    const plugin = tempDir("agy-prebuilt-entry-");
    writePrebuilt(plugin, { version: VERSION });
    rewriteManifest(plugin, (m) => (m.entry = "other.js"));
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
    rewriteManifest(plugin, (m) => {
      m.entry = "index.js";
      m.schema = 2;
    });
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
  });

  it.each([
    ["name", (m: Record<string, unknown>) => (m.name = { toString: null })],
    ["version", (m: Record<string, unknown>) => (m.version = 2)],
    [
      "sha256",
      (m: Record<string, unknown>) => {
        const files = m.files as Record<string, { sha256: unknown }>;
        files["index.js"].sha256 = { toString: null };
      },
    ],
  ])("returns a fault, never throws, for a non-string manifest %s", (_field, mutate) => {
    const plugin = tempDir("agy-prebuilt-types-");
    writePrebuilt(plugin, { version: VERSION });
    rewriteManifest(plugin, mutate);
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
  });
});

describe("buildPluginRuntime output directory", () => {
  it("refuses to empty the repository, its parents, or an unrelated directory", async () => {
    const other = tempDir("agy-prebuilt-outdir-");
    writeFileSync(path.join(other, "keep.txt"), "user data");
    for (const outDir of [REPO_ROOT, path.dirname(REPO_ROOT), other]) {
      await expect(buildPluginRuntime({ root: REPO_ROOT, outDir })).rejects.toThrow(/--out-dir/);
    }
    expect(readFileSync(path.join(other, "keep.txt"), "utf8")).toBe("user data");
  });

  it("treats another Windows drive as unrelated, and the repo and its parents as protected", () => {
    const root = "C:\\work\\repo";
    expect(isRepoOrAncestor("D:\\temp\\bundle", root, path.win32)).toBe(false);
    expect(isRepoOrAncestor("C:\\work\\repo\\plugin-runtime", root, path.win32)).toBe(false);
    expect(isRepoOrAncestor("C:\\work\\repo", root, path.win32)).toBe(true);
    expect(isRepoOrAncestor("C:\\", root, path.win32)).toBe(true);
  });

  it("removes its own partial output when a build fails, and retries over a stopped build", async () => {
    const root = tempDir("agy-prebuilt-fail-");
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
    const outDir = path.join(tempDir("agy-prebuilt-fail-out-"), "bundle");
    // No src/index.ts: esbuild fails after the directory was taken over.
    await expect(buildPluginRuntime({ root, outDir })).rejects.toThrow();
    expect(existsSync(outDir)).toBe(false);

    mkdirSync(outDir);
    writeFileSync(path.join(outDir, ".build-in-progress"), "");
    writeFileSync(path.join(outDir, "index.js"), "partial");
    expect(() => assertReplaceableOutDir(outDir, root)).not.toThrow();
  });
});

describe("launch order with a prebuilt runtime", () => {
  const prebuiltEntry = "/plugin/plugin-runtime/index.js";
  const forbidden = (what: string) => () => {
    throw new Error(`${what} must not run`);
  };

  it("prefers a built dist/ over the prebuilt runtime", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      hasLocal: () => true,
      findPrebuilt: forbidden("prebuilt lookup"),
    });
    expect(plan).toMatchObject({ kind: "local", source: "dist" });
  });

  it.each(["linux", "darwin", "win32"] as const)(
    "runs a verified prebuilt runtime before the managed runtime or a global binary (%s)",
    (platform) => {
      const plan = resolveLaunchPlan({
        pluginRoot: REPO_ROOT,
        platform,
        hasLocal: () => false,
        findPrebuilt: () => ({ entry: prebuiltEntry }),
        findManaged: forbidden("managed lookup"),
        probeGlobal: forbidden("global probe"),
      });
      expect(plan).toEqual({ kind: "local", source: "prebuilt", entry: prebuiltEntry });
    },
  );

  it("records a rejected prebuilt runtime and falls through to the managed runtime", () => {
    const faults: unknown[][] = [];
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      hasLocal: () => false,
      findPrebuilt: () => ({ error: "plugin-runtime/ rejected: bad hash", code: "PREBUILT_SHA" }),
      findManaged: () => "/managed/index.js",
      probeGlobal: forbidden("global probe"),
      reportFault: (...args: unknown[]) => faults.push(args),
    });
    expect(plan).toEqual({ kind: "local", source: "managed", entry: "/managed/index.js" });
    expect(faults).toHaveLength(1);
    expect(faults[0][0]).toContain("bad hash");
    expect(faults[0][1]).toBe("PREBUILT_SHA");
  });
});

describe.skipIf(process.platform === "win32")(
  "plugin launcher process with a prebuilt runtime",
  () => {
    function fixture() {
      const root = tempDir("agy-prebuilt-launch-");
      const plugin = makePlugin(root, META);
      const trapDir = path.join(root, "trap");
      const trap = writeNpmTrap(trapDir);
      const env: Record<string, string> = {
        ...isolatedEnv(root, [trapDir]),
        ANTIGRAVITY_MCP_LAUNCHER_TRACE: "1",
      };
      return { root, plugin, trap, env };
    }

    it("starts the prebuilt runtime with no npm and reports the source when traced", () => {
      const { root, plugin, trap, env } = fixture();
      writePrebuilt(plugin, { version: VERSION });
      const res = runLauncher(plugin, ["--version"], { cwd: root, env });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`prebuilt:${VERSION}:--version\n`);
      expect(res.stderr).toContain("source=prebuilt");
      expect(readJsonl(trap)).toEqual([]);
    });

    it("never runs a tampered bundle, records why, and tries the next runtime", () => {
      const { root, plugin, trap, env } = fixture();
      writePrebuilt(plugin, { version: VERSION, tamper: '\nconsole.log("TAMPERED");' });
      const res = runLauncher(plugin, [], { cwd: root, env });
      expect(res.status).toBe(1);
      expect(res.stdout).toBe("");
      expect(res.stderr).toContain("does not match its recorded sha256");
      expect(readJsonl(trap).map((c) => c.tool)).toEqual(["npm"]);
      expect(faultCodes(env.XDG_CACHE_HOME)).toEqual(["PREBUILT_SHA", "INSTALL_EXIT_97"]);
    });
  },
);

describe("the real prebuilt runtime", () => {
  it("bundles every dependency, verifies, and answers --version with no node_modules", async () => {
    const root = tempDir("agy-prebuilt-real-");
    const plugin = path.join(root, "plugin");
    mkdirSync(plugin);
    copyFileSync(path.join(REPO_ROOT, "package.json"), path.join(plugin, "package.json"));
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const { manifest } = await buildPluginRuntime({
      root: REPO_ROOT,
      outDir: path.join(plugin, "plugin-runtime"),
    });
    expect(manifest).toMatchObject({ schema: 1, name: pkg.name, version: pkg.version });
    const verified = verifyPrebuiltRuntime(plugin, { name: pkg.name, version: pkg.version });
    expect(verified).toEqual({ entry: path.join(plugin, "plugin-runtime", "index.js") });
    const res = spawnSync(
      process.execPath,
      [path.join(plugin, "plugin-runtime", "index.js"), "--version"],
      {
        cwd: root,
        env: { PATH: path.dirname(process.execPath), HOME: root },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(res.stderr).toBe("");
    expect(res.stdout.trim()).toBe(pkg.version);
  }, 60_000);
});

describe("launcher faults", () => {
  it.skipIf(process.platform === "win32")(
    "keeps a rejected-bundle fault when the server later rewrites the fault log",
    async () => {
      const { FileFaultLog } = await import("../src/fault-log.js");
      const root = tempDir("agy-prebuilt-faults-");
      const plugin = makePlugin(root, META);
      const trapDir = path.join(root, "trap");
      writeNpmTrap(trapDir);
      const env = isolatedEnv(root, [trapDir]);
      writePrebuilt(plugin, { version: VERSION, tamper: "//x" });
      runLauncher(plugin, [], { cwd: root, env });
      const file = path.join(env.XDG_CACHE_HOME, "antigravity-mcp", "faults.jsonl");
      new FileFaultLog(file).record({
        category: "degraded_probe",
        component: "server",
        version: VERSION,
        summary: "probe failed",
      });
      expect(readJsonl(file).map((f) => [f.category, f.code ?? null])).toEqual([
        ["launcher_exit", "PREBUILT_SHA"],
        ["launcher_exit", "INSTALL_EXIT_97"],
        ["degraded_probe", null],
      ]);
    },
  );
});

describe("relayChildExit", () => {
  it("exits 1 when the platform cannot re-raise the child's signal (Windows ENOSYS)", () => {
    const exit = vi.fn();
    relayChildExit(
      { code: null, signal: "SIGHUP" },
      {
        exit,
        reraise: () => {
          throw Object.assign(new Error("kill ENOSYS"), { code: "ENOSYS" });
        },
      },
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("re-raises a signal it can deliver and reports a non-zero exit before exiting with it", () => {
    const exit = vi.fn();
    const reraise = vi.fn();
    relayChildExit({ code: null, signal: "SIGTERM" }, { exit, reraise });
    expect(reraise).toHaveBeenCalledWith("SIGTERM");
    expect(exit).not.toHaveBeenCalled();
    const onFailure = vi.fn();
    relayChildExit({ code: 3, signal: null }, { exit, reraise, onFailure });
    expect(onFailure).toHaveBeenCalledWith(3);
    expect(exit).toHaveBeenLastCalledWith(3);
    relayChildExit({ code: 0, signal: null }, { exit, reraise, onFailure });
    expect(onFailure).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenLastCalledWith(0);
  });
});

describe("installManagedRuntime on Windows (injected runner)", () => {
  it("overrides inherited offline settings when it routes npm through its .cmd shim", () => {
    const cache = tempDir("agy-prebuilt-win-");
    const calls: { args: readonly string[]; options: Record<string, unknown> }[] = [];
    installManagedRuntime(META, {
      env: {
        XDG_CACHE_HOME: cache,
        SystemRoot: "C:\\Windows",
        npm_config_offline: "true",
        npm_config_prefer_offline: "true",
      },
      platform: "win32",
      run: (_command, args, options) => {
        calls.push({ args, options });
        return { status: 1, signal: null };
      },
    });
    expect(calls).toHaveLength(1);
    const line = calls[0].args.join(" ");
    for (const flag of [
      "--prefer-online",
      "--prefer-offline=false",
      "--offline=false",
      "--ignore-scripts",
    ]) {
      expect(line).toContain(flag);
    }
    expect(calls[0].options.stdio).toEqual(["ignore", 2, 2]);
  });
});
