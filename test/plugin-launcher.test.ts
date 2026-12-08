import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readPluginPackageMeta, resolveLaunchPlan } from "../scripts/launch-mcp.mjs";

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
      entry: path.join(REPO_ROOT, "dist", "index.js"),
    });
  });

  it("uses a matching global binary when local dist is absent", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: ["--version"],
      platform: "darwin",
      hasLocal: () => false,
      probeGlobal: () => PKG.version,
    });
    expect(plan).toEqual({
      kind: "spawn",
      command: "antigravity-mcp",
      args: ["--version"],
    });
  });

  it("ignores a stale global binary and falls back to version-pinned npx", () => {
    const plan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: [],
      platform: "linux",
      hasLocal: () => false,
      probeGlobal: () => "1.1.0",
    });
    expect(plan).toEqual({
      kind: "spawn",
      command: "npx",
      args: ["-y", `${PKG.name}@${PKG.version}`],
    });
  });

  it("uses Windows command shims on win32", () => {
    const globalPlan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: ["--help"],
      platform: "win32",
      hasLocal: () => false,
      probeGlobal: () => PKG.version,
    });
    expect(globalPlan).toEqual({
      kind: "spawn",
      command: "antigravity-mcp.cmd",
      args: ["--help"],
    });

    const npxPlan = resolveLaunchPlan({
      pluginRoot: REPO_ROOT,
      argv: [],
      platform: "win32",
      hasLocal: () => false,
      probeGlobal: () => undefined,
    });
    expect(npxPlan).toEqual({
      kind: "spawn",
      command: "npx.cmd",
      args: ["-y", `${PKG.name}@${PKG.version}`],
    });
  });

  it("executes when invoked via a symlinked path", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "agy-launch-link-"));
    try {
      const link = path.join(tmp, "launch-link.mjs");
      symlinkSync(path.join(REPO_ROOT, "scripts", "launch-mcp.mjs"), link);
      const out = execFileSync(process.execPath, [link, "--version"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        timeout: 15_000,
      }).trim();
      expect(out).toBe(PKG.version);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
