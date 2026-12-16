import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  installManagedRuntime,
  relayChildExit,
  resolveLaunchPlan,
  verifyPrebuiltRuntime,
  type PrebuiltResult,
} from "../scripts/launch-mcp.mjs";
import { judge } from "../scripts/plugin-launch-matrix.mjs";
import {
  assertReplaceableOutDir,
  buildPluginRuntime,
  isRepoOrAncestor,
} from "../scripts/build-plugin-runtime.mjs";
import {
  NAME,
  REPO_ROOT,
  createGitBundleRepo,
  faultCodes,
  isolatedEnv,
  makePlugin,
  readJsonl,
  runLauncher,
  tempDir,
  writeNpmTrap,
  writePrebuilt,
  writeRelease,
} from "./launcher-fixtures.js";

const VERSION = "9.9.9";
const META = { name: NAME, version: VERSION };

function expectPrebuiltError(
  res: PrebuiltResult | undefined,
  code: string,
): { error: string; code: string } {
  expect(res).toMatchObject({ code });
  expect(res?.entry).toBeUndefined();
  if (!res || !("error" in res) || typeof res.error !== "string") {
    throw new Error(`expected PrebuiltResult error with code ${code}`);
  }
  return res;
}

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
    const res = expectPrebuiltError(verifyPrebuiltRuntime(plugin, META), "PREBUILT_SHA");
    expect(res.error).not.toContain("CRLF");
  });

  it("rejects a CRLF-converted bundle with PREBUILT_SHA and a CRLF diagnostic hint", () => {
    const plugin = tempDir("agy-prebuilt-crlf-");
    const dir = writePrebuilt(plugin, { version: VERSION });
    const file = path.join(dir, "index.js");
    const lf = readFileSync(file, "utf8");
    writeFileSync(file, lf.replaceAll("\n", "\r\n"));
    const crlfOnly = expectPrebuiltError(verifyPrebuiltRuntime(plugin, META), "PREBUILT_SHA");
    expect(crlfOnly.error).toContain("does not match its recorded sha256");
    expect(crlfOnly.error).toContain("CRLF line endings");

    // CRLF plus a real content tamper must not report a CRLF-only hint.
    writeFileSync(file, lf.replace("prebuilt", "prebuilT").replaceAll("\n", "\r\n"));
    const crlfPlusTamper = expectPrebuiltError(verifyPrebuiltRuntime(plugin, META), "PREBUILT_SHA");
    expect(crlfPlusTamper.error).not.toContain("CRLF");
  });

  it("rejects an array files field even when entry names an own Array property", () => {
    const plugin = tempDir("agy-prebuilt-arr-");
    writePrebuilt(plugin, { version: VERSION });
    rewriteManifest(plugin, (m) => {
      m.files = [];
      m.entry = "length";
    });
    expect(verifyPrebuiltRuntime(plugin, META)).toMatchObject({ code: "PREBUILT_MANIFEST" });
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
    for (const rel of ["index.js", "THIRD_PARTY_LICENSES.txt", "manifest.json"]) {
      expect(readFileSync(path.join(plugin, "plugin-runtime", rel)).includes(0x0d)).toBe(false);
    }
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

const BUNDLE_FILES = ["index.js", "THIRD_PARTY_LICENSES.txt", "manifest.json"] as const;

describe("git checkout line-ending preservation (#161)", () => {
  const actualGitAttributes = path.join(REPO_ROOT, ".gitattributes");
  const actualGitIgnore = path.join(REPO_ROOT, ".gitignore");

  it("reproduces PREBUILT_SHA failure without .gitattributes under core.autocrlf=true and core.eol=crlf", () => {
    const root = tempDir("agy-gitattr-red-");
    const externalTextAuto = path.join(root, "text-auto.gitattributes");
    writeFileSync(externalTextAuto, "* text=auto\n");
    const repo = createGitBundleRepo({
      root,
      pkg: META,
      gitignorePath: actualGitIgnore,
    });
    for (const [label, config] of [
      ["autocrlf-true", { "core.autocrlf": "true" }],
      [
        "eol-crlf-with-text-auto",
        { "core.autocrlf": "false", "core.eol": "crlf", "core.attributesfile": externalTextAuto },
      ],
    ] as const) {
      const checkedOut = repo.checkout(label, config);
      for (const file of BUNDLE_FILES) {
        const disk = readFileSync(path.join(checkedOut, "plugin-runtime", file));
        const blob = repo.readBlob(`plugin-runtime/${file}`);
        expect(disk.equals(blob), `${label}: ${file} must differ without .gitattributes`).toBe(
          false,
        );
        expect(disk.includes(0x0d)).toBe(true);
      }
      const res = expectPrebuiltError(verifyPrebuiltRuntime(checkedOut, META), "PREBUILT_SHA");
      expect(res.error).toContain("CRLF line endings");
    }
  });

  it.each([
    ["core.autocrlf=true", { "core.autocrlf": "true" }],
    ["core.autocrlf=input", { "core.autocrlf": "input" }],
    ["core.autocrlf=false", { "core.autocrlf": "false" }],
    ["core.eol=crlf", { "core.autocrlf": "false", "core.eol": "crlf" }],
    ["core.autocrlf=true + core.eol=crlf", { "core.autocrlf": "true", "core.eol": "crlf" }],
  ] as const)(
    "preserves all three bundle files byte-for-byte with actual root .gitattributes (%s)",
    (_label, config) => {
      const root = tempDir("agy-gitattr-green-");
      const repo = createGitBundleRepo({
        root,
        pkg: META,
        gitattributesPath: actualGitAttributes,
        gitignorePath: actualGitIgnore,
      });
      const checkedOut = repo.checkout("co", config);
      for (const file of BUNDLE_FILES) {
        const disk = readFileSync(path.join(checkedOut, "plugin-runtime", file));
        const blob = repo.readBlob(`plugin-runtime/${file}`);
        expect(disk.equals(blob), `${file} must match its Git blob`).toBe(true);
        expect(disk.includes(0x0d)).toBe(false);
      }
      expect(verifyPrebuiltRuntime(checkedOut, META)).toEqual({
        entry: path.join(checkedOut, "plugin-runtime", "index.js"),
      });
    },
  );

  it("overrides an external core.attributesfile setting `* text=auto`", () => {
    const root = tempDir("agy-gitattr-ext-");
    const externalAttrs = path.join(root, "global.gitattributes");
    writeFileSync(externalAttrs, "* text=auto\n");
    const repo = createGitBundleRepo({
      root,
      pkg: META,
      gitattributesPath: actualGitAttributes,
      gitignorePath: actualGitIgnore,
    });
    const checkedOut = repo.checkout("co", {
      "core.autocrlf": "true",
      "core.eol": "crlf",
      "core.attributesfile": externalAttrs,
    });
    for (const file of BUNDLE_FILES) {
      const disk = readFileSync(path.join(checkedOut, "plugin-runtime", file));
      expect(disk.equals(repo.readBlob(`plugin-runtime/${file}`))).toBe(true);
    }
    expect(verifyPrebuiltRuntime(checkedOut, META)).toEqual({
      entry: path.join(checkedOut, "plugin-runtime", "index.js"),
    });
  });

  it.each([
    ["index.js", "prebuilt", "prebuilT"],
    ["THIRD_PARTY_LICENSES.txt", "MIT License", "MIT LicensE"],
  ] as const)(
    "still rejects a same-length 1-byte mutation in %s on a valid checkout with PREBUILT_SHA",
    (targetFile, from, to) => {
      const root = tempDir("agy-gitattr-mutate-");
      const repo = createGitBundleRepo({
        root,
        pkg: META,
        gitattributesPath: actualGitAttributes,
        gitignorePath: actualGitIgnore,
      });
      const checkedOut = repo.checkout("co", { "core.autocrlf": "true", "core.eol": "crlf" });
      const filePath = path.join(checkedOut, "plugin-runtime", targetFile);
      const original = readFileSync(filePath, "utf8");
      const mutated = original.replace(from, to);
      expect(Buffer.byteLength(mutated)).toBe(Buffer.byteLength(original));
      expect(mutated).not.toBe(original);
      writeFileSync(filePath, mutated);
      const res = expectPrebuiltError(verifyPrebuiltRuntime(checkedOut, META), "PREBUILT_SHA");
      expect(res.error).toContain(targetFile);
      expect(res.error).not.toContain("CRLF");
    },
  );

  describe.skipIf(process.platform === "win32")("launcher process on fresh Git checkouts", () => {
    function blockedEnv(root: string, trapDir: string): Record<string, string> {
      return {
        ...isolatedEnv(root, [trapDir]),
        ANTIGRAVITY_MCP_LAUNCHER_TRACE: "1",
        http_proxy: "http://127.0.0.1:9",
        https_proxy: "http://127.0.0.1:9",
      };
    }

    it("starts source=prebuilt with zero npm calls and zero faults on two offline starts", () => {
      const root = tempDir("agy-gitattr-run-");
      const repo = createGitBundleRepo({
        root,
        pkg: META,
        gitattributesPath: actualGitAttributes,
        gitignorePath: actualGitIgnore,
      });
      const checkedOut = repo.checkout("co", { "core.autocrlf": "true", "core.eol": "crlf" });
      const trapDir = path.join(root, "trap");
      const trap = writeNpmTrap(trapDir);
      const env = blockedEnv(root, trapDir);

      for (let attempt = 0; attempt < 2; attempt++) {
        const res = runLauncher(checkedOut, ["--version"], { cwd: root, env });
        expect(res.status).toBe(0);
        expect(res.stdout).toBe(`prebuilt:${VERSION}:--version\n`);
        expect(res.stderr).toContain("source=prebuilt");
        expect(readJsonl(trap)).toEqual([]);
        expect(faultCodes(env.XDG_CACHE_HOME)).toEqual([]);
      }
    });

    it("falls back to warm managed runtime once when checkout is rejected", () => {
      const root = tempDir("agy-gitattr-warm-");
      const repo = createGitBundleRepo({
        root,
        pkg: META,
        gitignorePath: actualGitIgnore,
      });
      const badCheckout = repo.checkout("bad", { "core.autocrlf": "true" });
      const trapDir = path.join(root, "trap");
      const trap = writeNpmTrap(trapDir);
      const env = blockedEnv(root, trapDir);
      writeRelease(path.join(env.XDG_CACHE_HOME, "antigravity-mcp", "runtime", VERSION), VERSION);

      const res = runLauncher(badCheckout, ["--version"], { cwd: root, env });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(`managed:${VERSION}:--version\n`);
      expect(res.stderr).toContain("source=managed");
      expect(readJsonl(trap)).toEqual([]);
      expect(faultCodes(env.XDG_CACHE_HOME)).toEqual(["PREBUILT_SHA"]);
    });

    it("fails cleanly offline on a rejected checkout and recovers with no new faults after a valid checkout", () => {
      const root = tempDir("agy-gitattr-recover-");
      const badRepo = createGitBundleRepo({
        root: path.join(root, "bad-src"),
        pkg: META,
        gitignorePath: actualGitIgnore,
      });
      const badCheckout = badRepo.checkout("bad", { "core.autocrlf": "true" });
      const goodRepo = createGitBundleRepo({
        root: path.join(root, "good-src"),
        pkg: META,
        gitattributesPath: actualGitAttributes,
        gitignorePath: actualGitIgnore,
      });
      const goodCheckout = goodRepo.checkout("good", {
        "core.autocrlf": "true",
        "core.eol": "crlf",
      });

      const trapDir = path.join(root, "trap");
      const trap = writeNpmTrap(trapDir);
      const env = blockedEnv(root, trapDir);

      // Offline failure on the CRLF-converted checkout: diagnostics stay off stdout.
      const failed = runLauncher(badCheckout, ["--version"], { cwd: root, env });
      expect(failed.status).toBe(1);
      expect(failed.stdout).toBe("");
      expect(failed.stderr).toContain("does not match its recorded sha256");
      expect(readJsonl(trap).map((c) => c.tool)).toEqual(["npm"]);
      const faultsFile = path.join(env.XDG_CACHE_HOME, "antigravity-mcp", "faults.jsonl");
      const faultsAfterFail = readJsonl(faultsFile);
      expect(faultsAfterFail.map((f) => f.code)).toEqual(["PREBUILT_SHA", "INSTALL_EXIT_97"]);
      expect(faultsAfterFail[0].count).toBe(1);

      // Recovery after refreshing to a valid checkout: prior fault history stays intact,
      // no new PREBUILT_SHA rejections are added, and zero npm calls occur.
      for (let attempt = 0; attempt < 2; attempt++) {
        const recovered = runLauncher(goodCheckout, ["--version"], { cwd: root, env });
        expect(recovered.status).toBe(0);
        expect(recovered.stdout).toBe(`prebuilt:${VERSION}:--version\n`);
        expect(recovered.stderr).toContain("source=prebuilt");
        expect(readJsonl(trap)).toHaveLength(1);
        const faultsNow = readJsonl(faultsFile);
        expect(faultsNow.map((f) => [f.code, f.count])).toEqual([
          ["PREBUILT_SHA", 1],
          ["INSTALL_EXIT_97", 1],
        ]);
      }
    });

    it("matrix judge ignores server-side faults under noFaults while still flagging launcher faults", () => {
      const root = tempDir("agy-judge-faults-");
      const xdg = path.join(root, "xdg");
      const faultDir = path.join(xdg, "antigravity-mcp");
      mkdirSync(faultDir, { recursive: true });
      const faultsFile = path.join(faultDir, "faults.jsonl");
      const serverFault = JSON.stringify({
        at: Date.now(),
        lastAt: Date.now(),
        count: 1,
        category: "capability_probe_degraded",
        component: "server",
        version: VERSION,
        summary: "startup capability probe degraded (unknown)",
      });
      writeFileSync(faultsFile, `${serverFault}\n`);

      const world = {
        xdg,
        staleGlobal: false,
        logs: { npm: path.join(root, "npm.log"), global: path.join(root, "global.log") },
      };
      const run = {
        version: VERSION,
        exitCode: 0,
        timedOut: false,
        pipeHeld: false,
        stdout: "",
        stderr: "antigravity-mcp plugin launcher: source=prebuilt\n",
      };
      const expectCfg = { serve: true, source: "prebuilt", npm: 0, noFaults: true };
      expect(judge({ pkg: { version: VERSION } }, expectCfg, run, world)).toEqual([]);

      const launcherFault = JSON.stringify({
        at: Date.now(),
        lastAt: Date.now(),
        count: 1,
        category: "launcher_exit",
        component: "launcher",
        version: VERSION,
        code: "PREBUILT_SHA",
        summary: "sha mismatch",
      });
      writeFileSync(faultsFile, `${serverFault}\n${launcherFault}\n`);
      expect(judge({ pkg: { version: VERSION } }, expectCfg, run, world)).toEqual([
        "unexpected launcher fault(s) recorded (PREBUILT_SHA)",
      ]);
    });
  });
});
