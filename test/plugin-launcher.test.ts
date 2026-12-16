import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  probeGlobalBinaryVersion,
  readPluginPackageMeta,
  resolveLaunchPlan,
  resolveSpawnInvocation,
} from "../scripts/launch-mcp.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const PKG = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
  name: string;
  version: string;
};

describe("native plugin launcher", () => {
  it("reads package metadata from the plugin root", () => {
    expect(readPluginPackageMeta(REPO_ROOT)).toEqual({ name: PKG.name, version: PKG.version });
  });

  it("prefers local dist/index.js when built runtime dependencies resolve", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: ["--version"],
      hasLocal: () => true,
      probeGlobal: () => {
        throw new Error("should not probe global when local runtime exists");
      },
    });
    expect(plan).toEqual({
      kind: "local",
      source: "dist",
      entry: path.join(REPO_ROOT, "dist", "index.js"),
    });
  });

  it("uses a matching global binary when local dist is absent", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: ["--version"],
      platform: "darwin",
      hasLocal: () => false,
      findPrebuilt: () => undefined,
      findManaged: () => undefined,
      probeGlobal: () => PKG.version,
    });
    expect(plan).toEqual({
      kind: "spawn",
      source: "global",
      command: "antigravity-mcp",
      args: ["--version"],
    });
  });

  it("ignores a stale global binary and installs the pinned version into the managed runtime", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: [],
      platform: "linux",
      hasLocal: () => false,
      findPrebuilt: () => undefined,
      findManaged: () => undefined,
      probeGlobal: () => "1.1.0",
    });
    expect(plan).toEqual({ kind: "install", meta: { name: PKG.name, version: PKG.version } });
  });

  it("runs an existing managed runtime without probing the global binary", () => {
    const entry = path.join(tmpdir(), "runtime", PKG.version, "dist", "index.js");
    const seen: unknown[] = [];
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      hasLocal: () => false,
      findPrebuilt: () => undefined,
      findManaged: (meta: unknown) => {
        seen.push(meta);
        return entry;
      },
      probeGlobal: () => {
        throw new Error("should not probe global when the managed runtime exists");
      },
    });
    expect(plan).toEqual({ kind: "local", source: "managed", entry });
    expect(seen).toEqual([{ name: PKG.name, version: PKG.version }]);
  });

  it("refuses a package name that is not a plain npm package name", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-bad-name-"));
    try {
      writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify({ name: "@pymodel/../../escape", version: "1.0.0" }),
      );
      expect(() =>
        resolveLaunchPlan({ pluginRoot: tmp, hasLocal: () => false, findManaged: () => undefined }),
      ).toThrow(/invalid package name/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("uses Windows command shims on win32", () => {
    const globalPlan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: ["--help"],
      platform: "win32",
      hasLocal: () => false,
      findPrebuilt: () => undefined,
      findManaged: () => undefined,
      probeGlobal: () => PKG.version,
    });
    expect(globalPlan).toEqual({
      kind: "spawn",
      source: "global",
      command: "antigravity-mcp.cmd",
      args: ["--help"],
    });

    const installPlan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: [],
      platform: "win32",
      hasLocal: () => false,
      findPrebuilt: () => undefined,
      findManaged: () => undefined,
      probeGlobal: () => undefined,
    });
    expect(installPlan).toEqual({
      kind: "install",
      meta: { name: PKG.name, version: PKG.version },
    });
  });

  it("wraps Windows .cmd shims via npx-cli.js or hardened cmd.exe to avoid Node 20+/24+ EINVAL", () => {
    expect(
      resolveSpawnInvocation("antigravity-mcp", ["--version"], { platform: "darwin" }),
    ).toEqual({ command: "antigravity-mcp", args: ["--version"] });

    expect(
      resolveSpawnInvocation("npx.cmd", ["-y", `${PKG.name}@${PKG.version}`], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js",
        "-y",
        `${PKG.name}@${PKG.version}`,
      ],
    });

    expect(
      resolveSpawnInvocation("npm.cmd", ["install", "--prefix", "C:\\cache dir"], {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
      }),
    ).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        "install",
        "--prefix",
        "C:\\cache dir",
      ],
    });

    expect(
      resolveSpawnInvocation("antigravity-mcp.cmd", ["--version"], {
        platform: "win32",
        env: { SystemRoot: "relative\\bad", WINDIR: "E:\\Windows" },
        exists: () => false,
      }),
    ).toEqual({
      command: "E:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/v:off", "/s", "/c", '""antigravity-mcp.cmd" --version"'],
      windowsVerbatimArguments: true,
    });

    expect(() =>
      resolveSpawnInvocation("antigravity-mcp.cmd", ['--arg="bad"&calc'], {
        platform: "win32",
        exists: () => false,
      }),
    ).toThrow(/cannot be safely passed/);
  });

  it("fails loudly on invalid or missing package.json during fallback while leaving local builds untouched", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-bad-meta-"));
    try {
      writeFileSync(path.join(tmp, "package.json"), "{not-valid-json");
      expect(() =>
        resolveLaunchPlan({
          pluginRoot: tmp,
          hasLocal: () => false,
          probeGlobal: () => "2.0.0",
        }),
      ).toThrow(/package\.json/i);

      // Local build path stays unchanged even if package.json is unreadable.
      expect(
        resolveLaunchPlan({
          pluginRoot: tmp,
          hasLocal: () => true,
        }),
      ).toEqual({
        kind: "local",
        source: "dist",
        entry: path.join(tmp, "dist", "index.js"),
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "terminates a SIGTERM-ignoring global binary promptly when probing version",
    () => {
      const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-hang-"));
      try {
        const stub = path.join(tmp, "antigravity-mcp");
        const started = path.join(tmp, "started");
        writeFileSync(
          stub,
          [
            "#!/usr/bin/env node",
            'const { writeFileSync } = require("node:fs");',
            `writeFileSync(${JSON.stringify(started)}, "1");`,
            'process.on("SIGTERM", () => {});',
            "setTimeout(() => {}, 30_000);",
          ].join("\n") + "\n",
        );
        chmodSync(stub, 0o755);
        const env = {
          ...process.env,
          PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        };
        const start = Date.now();
        // 1.5 s lets node boot the stub under host load (250 ms did not, at load 12);
        // the stub ignores SIGTERM and sleeps 30 s, so a probe that waited for it
        // would take 30 s, far past the 10 s bound.
        const ver = probeGlobalBinaryVersion(stub, env, 1_500);
        const elapsed = Date.now() - start;
        expect(existsSync(started)).toBe(true);
        expect(ver).toBeUndefined();
        expect(elapsed).toBeLessThan(10_000);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "forwards subsequent SIGTERM even after SIGINT was already forwarded to a running child",
    async () => {
      const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-sig-"));
      try {
        const plugin = path.join(tmp, "plugin");
        const binDir = path.join(tmp, "bin");
        mkdirSync(path.join(plugin, "scripts"), { recursive: true });
        mkdirSync(binDir, { recursive: true });
        cpSync(
          path.join(REPO_ROOT, "scripts", "launch-mcp.mjs"),
          path.join(plugin, "scripts", "launch-mcp.mjs"),
        );
        writeFileSync(
          path.join(plugin, "package.json"),
          JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "9.9.9" }),
        );
        const fakeGlobal = path.join(binDir, "antigravity-mcp");
        writeFileSync(
          fakeGlobal,
          [
            "#!/usr/bin/env node",
            'if (process.argv.includes("--version")) { console.log("9.9.9"); process.exit(0); }',
            'process.on("SIGINT", () => { console.log("GOT_SIGINT"); });',
            'process.on("SIGHUP", () => { console.log("GOT_SIGHUP"); });',
            'process.on("SIGTERM", () => { console.log("GOT_SIGTERM"); process.exit(0); });',
            'console.log("READY");',
            "setInterval(() => {}, 1000);",
            "setTimeout(() => process.exit(1), 60_000);",
          ].join("\n"),
        );
        chmodSync(fakeGlobal, 0o755);
        // Dedicated process group ensures teardown terminates both the launcher
        // and its spawned fake global binary if an assertion fails mid-test.
        const child = spawn(process.execPath, [path.join(plugin, "scripts", "launch-mcp.mjs")], {
          env: {
            ...process.env,
            PATH: `${binDir}:${path.dirname(process.execPath)}:${process.env.PATH ?? ""}`,
          },
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
        let out = "";
        child.stdout.on("data", (d: Buffer) => {
          out += d.toString("utf8");
        });
        const waitFor = async (substr: string, ms: number) => {
          const deadline = Date.now() + ms;
          while (Date.now() < deadline) {
            if (out.includes(substr)) return true;
            await new Promise((r) => setTimeout(r, 25));
          }
          return false;
        };
        const exited = new Promise<number | null>((resolve) =>
          child.once("exit", (code) => resolve(code)),
        );
        try {
          expect(await waitFor("READY", 5_000)).toBe(true);
          child.kill("SIGINT");
          expect(await waitFor("GOT_SIGINT", 5_000)).toBe(true);
          child.kill("SIGHUP");
          expect(await waitFor("GOT_SIGHUP", 5_000)).toBe(true);
          child.kill("SIGTERM");
          expect(await waitFor("GOT_SIGTERM", 5_000)).toBe(true);
          expect(await exited).toBe(0);
        } finally {
          if (child.pid) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // Process group already exited.
            }
          }
          let waitTimer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([
              exited,
              new Promise<void>((r) => {
                waitTimer = setTimeout(r, 2_000);
              }),
            ]);
          } finally {
            if (waitTimer) clearTimeout(waitTimer);
          }
        }
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
    20_000,
  );

  it("executes a local plugin fixture offline when invoked via a symlinked path", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-link-"));
    try {
      const plugin = path.join(tmp, "plugin");
      mkdirSync(path.join(plugin, "scripts"), { recursive: true });
      mkdirSync(path.join(plugin, "dist"), { recursive: true });
      mkdirSync(path.join(plugin, "node_modules", "@modelcontextprotocol", "server"), {
        recursive: true,
      });
      cpSync(
        path.join(REPO_ROOT, "scripts", "launch-mcp.mjs"),
        path.join(plugin, "scripts", "launch-mcp.mjs"),
      );
      writeFileSync(
        path.join(plugin, "package.json"),
        JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "9.9.9" }),
      );
      writeFileSync(
        path.join(plugin, "node_modules", "@modelcontextprotocol", "server", "package.json"),
        JSON.stringify({
          name: "@modelcontextprotocol/server",
          type: "module",
          exports: { "./stdio": "./stdio.js" },
        }),
      );
      writeFileSync(
        path.join(plugin, "node_modules", "@modelcontextprotocol", "server", "stdio.js"),
        "export {};\n",
      );
      writeFileSync(
        path.join(plugin, "dist", "index.js"),
        'console.log(`stub-entry:${process.argv.slice(2).join(",")}`);\n',
      );
      const link = path.join(tmp, "launch-link.mjs");
      symlinkSync(path.join(plugin, "scripts", "launch-mcp.mjs"), link);
      const out = execFileSync(process.execPath, [link, "--version"], {
        cwd: tmp,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 15_000,
        windowsHide: true,
      }).trim();
      expect(out).toBe("stub-entry:--version");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("E8: forwards signals with Windows tree-kill via SystemRoot taskkill.exe, dedupe, and fallback", async () => {
    const launcherUrl = pathToFileURL(path.join(REPO_ROOT, "scripts", "launch-mcp.mjs")).href;
    const mod = (await import(launcherUrl)) as {
      forwardSignalToChild?: (
        child: {
          pid?: number;
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
          kill: (sig?: NodeJS.Signals) => boolean;
        },
        signal: NodeJS.Signals,
        deps?: {
          platform?: NodeJS.Platform;
          env?: Record<string, string | undefined>;
          runTaskkill?: (file: string, args: string[]) => number | null;
        },
      ) => void;
    };
    expect(typeof mod.forwardSignalToChild).toBe("function");
    const forwardSignalToChild = mod.forwardSignalToChild!;

    // Windows: taskkill.exe from SystemRoot, deduplicated after exit 0
    const kill1 = vi.fn(() => true);
    const child1 = { pid: 5501, exitCode: null, signalCode: null, kill: kill1 };
    const runOk = vi.fn(() => 0);
    forwardSignalToChild(child1, "SIGINT", {
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      runTaskkill: runOk,
    });
    forwardSignalToChild(child1, "SIGTERM", {
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      runTaskkill: runOk,
    });
    expect(runOk).toHaveBeenCalledTimes(1);
    expect(runOk).toHaveBeenCalledWith("D:\\Windows\\System32\\taskkill.exe", [
      "/PID",
      "5501",
      "/T",
      "/F",
    ]);
    expect(kill1).not.toHaveBeenCalled();

    // Windows fallback to child.kill on taskkill failure
    const kill2 = vi.fn(() => true);
    const child2 = { pid: 5502, exitCode: null, signalCode: null, kill: kill2 };
    const runFail = vi.fn(() => 128);
    forwardSignalToChild(child2, "SIGTERM", {
      platform: "win32",
      env: { SystemRoot: "relative\\bad", WINDIR: "E:\\Win" },
      runTaskkill: runFail,
    });
    expect(runFail).toHaveBeenCalledWith("E:\\Win\\System32\\taskkill.exe", [
      "/PID",
      "5502",
      "/T",
      "/F",
    ]);
    expect(kill2).toHaveBeenCalledWith("SIGTERM");

    // POSIX preserves direct child.kill(signal)
    const kill3 = vi.fn(() => true);
    const child3 = { pid: 5503, exitCode: null, signalCode: null, kill: kill3 };
    forwardSignalToChild(child3, "SIGINT", { platform: "linux", runTaskkill: runOk });
    expect(kill3).toHaveBeenCalledWith("SIGINT");
  });
});
