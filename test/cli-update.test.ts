import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_REGISTRY, PACKAGE_NAME } from "../src/update.js";
import {
  deriveGlobalPrefix,
  parseUpdateArgs,
  resolveExecInvocation,
  runUpdateCli,
  type RunCommand,
} from "../src/cli-update.js";
import { jsonResponse, makeAttestationsJson, makeStagedLockfile } from "./update-fixtures.js";

const temps: string[] = [];
function tempDir(prefix = "agy-upd-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("runUpdateCli", () => {
  it("rejects unknown flags with exit code 2", () => {
    expect(() => parseUpdateArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  it("aborts BEFORE global install when pre-install provenance verification fails", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      commands.push([...args]);
      if (args[0] === "install" && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson({ repo: "https://github.com/attacker/hijack" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };
    const errors: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: (l) => errors.push(l),
      now,
    });
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("provenance repository mismatch");
    // Crucially: `npm install -g` was NEVER invoked.
    expect(commands.some((a) => a.includes("-g"))).toBe(false);
  });

  it("verifies signatures + SLSA provenance in staging, installs globally --offline from the audited cache, and syncs skills", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: Array<{ cmd: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }> =
      [];
    const runCmd: RunCommand = async (cmd, args, opts) => {
      commands.push({ cmd, args: [...args], cwd: opts.cwd, env: opts.env });
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      if (args[0] === "prefix") return { stdout: "/usr/local\n", stderr: "" };
      return { stdout: "installed antigravity-mcp", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };
    const lines: string[] = [];
    const code = await runUpdateCli(["--sync-skills"], {
      currentVersion: "1.1.0",
      env: {
        XDG_CACHE_HOME: cacheRoot,
        "npm_config_@modelcontextprotocol:registry": "https://evil.example.com",
      },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: (l) => lines.push(l),
      stderr: () => {},
      now,
    });
    expect(code).toBe(0);
    const stageCmd = commands[0]!;
    const auditCmd = commands[1]!;
    expect(commands[2]!.args).toEqual(["prefix", "-g"]);
    const globalCmd = commands[3]!;
    const stageCachePath = stageCmd.args[stageCmd.args.indexOf("--cache") + 1];
    const userRc = stageCmd.args[stageCmd.args.indexOf("--userconfig") + 1];
    const globalRc = stageCmd.args[stageCmd.args.indexOf("--globalconfig") + 1];
    expect(stageCmd.args).toContain("--ignore-scripts");
    expect(stageCmd.args).toContain("--location=project");
    expect(stageCmd.args).toContain("--package-lock");
    expect(stageCachePath).toBeTruthy();
    expect(userRc).toBeTruthy();
    expect(globalRc).toBeTruthy();
    expect(userRc).not.toBe(globalRc);
    expect(stageCmd.env?.["npm_config_@modelcontextprotocol:registry"]).toBeUndefined();
    expect(globalCmd.cwd).toBe(stageCmd.cwd);
    expect(auditCmd.args).toEqual([
      "audit",
      "signatures",
      "--json",
      "--include-attestations",
      "--userconfig",
      userRc,
      "--globalconfig",
      globalRc,
      "--registry",
      DEFAULT_REGISTRY,
    ]);
    expect(globalCmd.args).toEqual([
      "install",
      "-g",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--offline",
      "--userconfig",
      userRc,
      "--globalconfig",
      globalRc,
      "--prefix",
      "/usr/local",
      "--registry",
      DEFAULT_REGISTRY,
      "--cache",
      stageCachePath,
      `${PACKAGE_NAME}@1.2.0`,
    ]);
    expect(commands.some((c) => c.args[0]?.endsWith("install-skills.mjs"))).toBe(true);
    expect(lines.join("\n")).toContain("Verified npm signatures and SLSA provenance");
  });

  it("consumes Sigstore-verified audit attestations directly when npm >=11.12 emits verified[] and aborts if target is absent", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const attParsed = JSON.parse(makeAttestationsJson()) as { attestations: unknown[] };
    let fetchedAttestationsEndpoint = 0;
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        fetchedAttestationsEndpoint++;
        return new Response(makeAttestationsJson(), { status: 200 });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const runWithVerified: RunCommand = async (_cmd, args, opts) => {
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return {
          stdout: JSON.stringify({
            invalid: [],
            missing: [],
            verified: [
              {
                name: PACKAGE_NAME,
                version: "1.2.0",
                attestationBundles: attParsed.attestations,
              },
            ],
          }),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const okCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: runWithVerified,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(okCode).toBe(0);
    expect(fetchedAttestationsEndpoint).toBe(0);

    // If npm emitted verified[] without an entry for @pymodel/antigravity-mcp, abort before -g.
    const cmdsMissingTarget: string[][] = [];
    const errsMissingTarget: string[] = [];
    const runMissingTarget: RunCommand = async (_cmd, args, opts) => {
      cmdsMissingTarget.push([...args]);
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") {
        return { stdout: JSON.stringify({ invalid: [], missing: [], verified: [] }), stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const failCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: runMissingTarget,
      stdout: () => {},
      stderr: (l) => errsMissingTarget.push(l),
      now,
    });
    expect(failCode).toBe(1);
    expect(errsMissingTarget.join("\n")).toContain("Sigstore-verified attestations");
    expect(cmdsMissingTarget.some((a) => a.includes("-g") && a[0] === "install")).toBe(false);
  });

  it("parses JSON stdout when real npm audit signatures exits non-zero and reports partial --sync-skills failure cleanly", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), { status: 200 });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    // Real npm exits 1 with invalid/missing JSON on stdout; surface structured diagnostic.
    const auditErrs: string[] = [];
    const auditCmds: string[][] = [];
    const auditFailCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        auditCmds.push([...args]);
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") {
          const err = Object.assign(new Error("Command failed: npm audit signatures"), {
            stdout: '{"invalid":[{"name":"bad-pkg"}],"missing":[]}',
          });
          throw err;
        }
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: (l) => auditErrs.push(l),
      now,
    });
    expect(auditFailCode).toBe(1);
    expect(auditErrs.join("\n")).toContain(
      "Aborted before global install: npm audit signatures found 1 invalid signature(s)",
    );
    expect(auditCmds.some((a) => a[0] === "install" && a.includes("-g"))).toBe(false);

    // When global install succeeds and --sync-skills fails, stdout confirms upgrade and stderr names skill sync.
    const syncOut: string[] = [];
    const syncErr: string[] = [];
    const syncFailCode = await runUpdateCli(["--sync-skills"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
        if (args[0]?.endsWith("install-skills.mjs")) {
          throw new Error("No agent skills directory found on this machine.");
        }
        return { stdout: "", stderr: "" };
      },
      stdout: (l) => syncOut.push(l),
      stderr: (l) => syncErr.push(l),
      now,
    });
    expect(syncFailCode).toBe(1);
    expect(syncOut.join("\n")).toContain(`Updated ${PACKAGE_NAME} to 1.2.0`);
    expect(syncErr.join("\n")).toContain("Skill sync failed after updating");
    expect(syncErr.join("\n")).toContain("antigravity-mcp-install-skills --dir");
  });

  it("fails closed on a custom registry unless --no-verify is explicitly passed", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args) => {
      commands.push([...args]);
      return { stdout: "", stderr: "" };
    };
    const fetchFn: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "1.2.0" })
        : jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });

    const errs: string[] = [];
    const blocked = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot, npm_config_registry: "https://mirror.example.com" },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: (l) => errs.push(l),
      now,
    });
    expect(blocked).toBe(1);
    expect(errs.join("\n")).toContain("--no-verify");
    expect(commands).toHaveLength(0);

    const allowed = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot, npm_config_registry: "https://mirror.example.com" },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(allowed).toBe(0);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("-g");
    expect(commands[0]).toContain("--ignore-scripts");
  });

  it("refuses breaking major upgrades unless --major is passed and refuses mutating non-global installs", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchMajor: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "2.0.0" })
        : jsonResponse({ time: { "2.0.0": new Date(now - 48 * 3_600_000).toISOString() } });
    const errs: string[] = [];
    const majorBlocked = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchMajor,
      stdout: () => {},
      stderr: (l) => errs.push(l),
      now,
    });
    expect(majorBlocked).toBe(0);
    expect(errs.join("\n")).toContain("--major");

    const npxErrs: string[] = [];
    const npxRefused = await runUpdateCli(["--major"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "npx",
      fetchFn: fetchMajor,
      stdout: () => {},
      stderr: (l) => npxErrs.push(l),
      now,
    });
    expect(npxRefused).toBe(1);
    expect(npxErrs.join("\n")).toContain('Cannot self-update a "npx" installation');
  });

  it("advises combined --now --major flags when a release is both inside cooldown and a major upgrade", async () => {
    const cacheRoot = tempDir();
    const now = Date.parse("2026-12-08T12:00:00Z");
    const recent = new Date(now - 2 * 3_600_000).toISOString();
    const fetchRecentMajor: typeof fetch = async (input) =>
      String(input).endsWith("/latest")
        ? jsonResponse({ version: "2.0.0" })
        : jsonResponse({ time: { "2.0.0": recent } });

    const out1: string[] = [];
    const err1: string[] = [];
    const code1 = await runUpdateCli([], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchRecentMajor,
      stdout: (l) => out1.push(l),
      stderr: (l) => err1.push(l),
      now,
    });
    expect(code1).toBe(0);
    expect(out1.join("\n")).toContain("antigravity-mcp update --now --major");
    expect(err1.join("\n")).toContain("antigravity-mcp update --now --major");

    // Passing only --now on a recent major must preserve --now in the major-refusal hint.
    const err2: string[] = [];
    const code2 = await runUpdateCli(["--now"], {
      currentVersion: "1.1.0",
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn: fetchRecentMajor,
      stdout: () => {},
      stderr: (l) => err2.push(l),
      now,
    });
    expect(code2).toBe(0);
    expect(err2.join("\n")).toContain("antigravity-mcp update --now --major");
  });

  it("targets the invoked installation's global prefix even when active npm prefix differs", async () => {
    const cacheRoot = tempDir();
    const fakeNvmPrefix = path.join(tempDir(), "nvm-v22");
    const invokedPkgRoot = path.join(
      fakeNvmPrefix,
      ...(process.platform === "win32" ? [] : ["lib"]),
      "node_modules",
      "@pymodel",
      "antigravity-mcp",
    );
    mkdirSync(invokedPkgRoot, { recursive: true });
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const commands: string[][] = [];
    const runCmd: RunCommand = async (_cmd, args, opts) => {
      commands.push([...args]);
      if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
        writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
      }
      if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
      if (args[0] === "prefix") return { stdout: "/opt/homebrew\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };

    const verifiedOut: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd,
      stdout: (l) => verifiedOut.push(l),
      stderr: () => {},
      now,
    });
    expect(code).toBe(0);
    const globalInstall = commands.find((a) => a[0] === "install" && a.includes("-g"));
    expect(globalInstall).toBeTruthy();
    expect(globalInstall![globalInstall!.indexOf("--prefix") + 1]).toBe(fakeNvmPrefix);

    // Same guarantee on the --no-verify path.
    const noVerifyCmds: string[][] = [];
    const noVerifyCode = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args) => {
        noVerifyCmds.push([...args]);
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(noVerifyCode).toBe(0);
    const noVerifyInstall = noVerifyCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(noVerifyInstall).toBeTruthy();
    expect(noVerifyInstall![noVerifyInstall!.indexOf("--prefix") + 1]).toBe(fakeNvmPrefix);
  });

  it("preserves Windows UNC prefixes and rejects malformed UNC paths in deriveGlobalPrefix", () => {
    expect(
      deriveGlobalPrefix(
        "\\\\fileserver\\tools\\npm\\node_modules\\@pymodel\\antigravity-mcp",
        "win32",
      ),
    ).toBe("\\\\fileserver\\tools\\npm");
    const shareRoot = deriveGlobalPrefix(
      "\\\\fileserver\\share\\node_modules\\@pymodel\\antigravity-mcp",
      "win32",
    );
    expect(shareRoot).toBe("\\\\fileserver\\share\\");
    expect(path.win32.join(shareRoot!, "node_modules")).toBe("\\\\fileserver\\share\\node_modules");
    // Missing share component is malformed and must fall back to npm prefix -g.
    expect(
      deriveGlobalPrefix("\\\\fileserver\\node_modules\\@pymodel\\antigravity-mcp", "win32"),
    ).toBeUndefined();
    expect(
      deriveGlobalPrefix(
        "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@pymodel\\antigravity-mcp",
        "win32",
      ),
    ).toBe("C:\\Users\\alice\\AppData\\Roaming\\npm");
    // Drive-root prefixes must remain absolute (C:\), never drive-relative (C:.).
    expect(deriveGlobalPrefix("C:\\node_modules\\@pymodel\\antigravity-mcp", "win32")).toBe("C:\\");
    expect(deriveGlobalPrefix("d:/node_modules/@pymodel/antigravity-mcp", "win32")).toBe("d:\\");
    expect(
      deriveGlobalPrefix("relative\\node_modules\\@pymodel\\antigravity-mcp", "win32"),
    ).toBeUndefined();
    expect(
      deriveGlobalPrefix("relative/lib/node_modules/@pymodel/antigravity-mcp", "linux"),
    ).toBeUndefined();
  });

  it("preserves literal backslashes in POSIX prefixes across both verified and --no-verify update paths", async () => {
    expect(
      deriveGlobalPrefix("/tmp/Node\\Tools/lib/node_modules/@pymodel/antigravity-mcp", "linux"),
    ).toBe("/tmp/Node\\Tools");
    expect(
      deriveGlobalPrefix("/tmp/Node\\Tools/node_modules/@pymodel/antigravity-mcp", "darwin"),
    ).toBe("/tmp/Node\\Tools");

    if (process.platform === "win32") return;
    const cacheRoot = tempDir();
    const backslashPrefix = path.join(tempDir(), "Node\\Tools");
    const invokedPkgRoot = path.join(
      backslashPrefix,
      "lib",
      "node_modules",
      "@pymodel",
      "antigravity-mcp",
    );
    mkdirSync(invokedPkgRoot, { recursive: true });
    const now = Date.parse("2026-12-08T12:00:00Z");
    const fetchFn: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/latest")) return jsonResponse({ version: "1.2.0" });
      if (url.includes("/-/npm/v1/attestations/")) {
        return new Response(makeAttestationsJson(), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return jsonResponse({ time: { "1.2.0": new Date(now - 48 * 3_600_000).toISOString() } });
    };

    const verifiedCmds: string[][] = [];
    const verifiedCode = await runUpdateCli([], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args, opts) => {
        verifiedCmds.push([...args]);
        if (args[0] === "install" && !args.includes("-g") && opts.cwd) {
          writeFileSync(path.join(opts.cwd, "package-lock.json"), makeStagedLockfile("1.2.0"));
        }
        if (args[0] === "audit") return { stdout: '{"invalid":[],"missing":[]}', stderr: "" };
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(verifiedCode).toBe(0);
    const verifiedGlobal = verifiedCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(verifiedGlobal![verifiedGlobal!.indexOf("--prefix") + 1]).toBe(backslashPrefix);

    const noVerifyCmds: string[][] = [];
    const noVerifyCode = await runUpdateCli(["--no-verify"], {
      currentVersion: "1.1.0",
      packageRoot: invokedPkgRoot,
      env: { XDG_CACHE_HOME: cacheRoot },
      installKind: "global",
      fetchFn,
      runCmd: async (_cmd, args) => {
        noVerifyCmds.push([...args]);
        return { stdout: "", stderr: "" };
      },
      stdout: () => {},
      stderr: () => {},
      now,
    });
    expect(noVerifyCode).toBe(0);
    const noVerifyGlobal = noVerifyCmds.find((a) => a[0] === "install" && a.includes("-g"));
    expect(noVerifyGlobal![noVerifyGlobal!.indexOf("--prefix") + 1]).toBe(backslashPrefix);
  });

  it("resolves Windows npm.cmd via npm-cli.js or hardened cmd.exe without EINVAL", () => {
    expect(resolveExecInvocation("npm", ["prefix", "-g"], { platform: "linux" })).toEqual({
      file: "npm",
      args: ["prefix", "-g"],
    });

    expect(
      resolveExecInvocation("npm.cmd", ["prefix", "-g"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      }),
    ).toEqual({
      file: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "prefix", "-g"],
    });

    expect(
      resolveExecInvocation(
        "npm.cmd",
        ["install", "-g", "--prefix", "C:\\Program Files\\nodejs\\"],
        {
          platform: "win32",
          execPath: "C:\\nvm\\node.exe",
          env: { SystemRoot: "D:\\Windows" },
          exists: () => false,
        },
      ),
    ).toEqual({
      file: "D:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/v:off",
        "/s",
        "/c",
        '""npm.cmd" install -g --prefix "C:\\Program Files\\nodejs\\\\""',
      ],
      windowsVerbatimArguments: true,
    });

    expect(() =>
      resolveExecInvocation("npm.cmd", ['a"&calc'], {
        platform: "win32",
        exists: () => false,
      }),
    ).toThrow(/cannot be safely passed/);
    expect(() =>
      resolveExecInvocation("npm.cmd", ["%COMSPEC%"], {
        platform: "win32",
        exists: () => false,
      }),
    ).toThrow(/cannot be safely passed/);
  });
});
