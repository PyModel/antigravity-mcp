import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { VERSION } from "../src/server.js";
import {
  BUNDLED_SKILL_NAMES,
  SKILL_VERSION_FILE,
  formatSkillsStatusLine,
  inspectInstalledSkills,
} from "../src/skills-status.js";

const run = promisify(execFile);
const INSTALLER = path.join(import.meta.dirname, "..", "scripts", "install-skills.mjs");
const SKILLS = path.join(import.meta.dirname, "..", "skills");
const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-skill-status-"));
  temps.push(dir);
  return dir;
}
function isolatedEnv(home = tempDir()): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
  };
}
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("skill version stamping and drift inspection", () => {
  it("stamps .antigravity-mcp-version on install and detects current vs stale vs symlink", async () => {
    const dir = tempDir();
    const canonical = path.join(tempDir(), ".agents", "skills");
    await run(process.execPath, [INSTALLER, "--dir", dir], { env: isolatedEnv() });

    const stamp = JSON.parse(
      readFileSync(path.join(dir, "antigravity-mcp", SKILL_VERSION_FILE), "utf8"),
    ) as { package: string; version: string };
    expect(stamp.package).toBe("@pymodel/antigravity-mcp");
    expect(stamp.version).toBe(VERSION);

    const currentReports = inspectInstalledSkills(VERSION, [{ name: "Test", dir }], canonical);
    expect(currentReports).toHaveLength(BUNDLED_SKILL_NAMES.length);
    expect(currentReports.every((r) => r.state === "current")).toBe(true);
    expect(formatSkillsStatusLine(currentReports, VERSION)).toBe(
      `bundled skills: up to date (${VERSION})`,
    );

    const staleReports = inspectInstalledSkills("9.9.9", [{ name: "Test", dir }], canonical);
    expect(staleReports).toHaveLength(BUNDLED_SKILL_NAMES.length);
    expect(staleReports.every((r) => r.state === "stale")).toBe(true);
    expect(formatSkillsStatusLine(staleReports, "9.9.9")).toContain("stale vs server 9.9.9");
  });

  it("reports symlinks and untracked copies without modifying either", () => {
    const dir = tempDir();
    const canonical = path.join(tempDir(), ".agents", "skills");
    symlinkSync(path.join(SKILLS, "antigravity-mcp"), path.join(dir, "antigravity-mcp"), "dir");
    const untracked = path.join(dir, "antigravity-mcp-routing");
    mkdirSync(untracked);
    writeFileSync(path.join(untracked, "SKILL.md"), "---\nname: antigravity-mcp-routing\n---\n");

    const reports = inspectInstalledSkills(VERSION, [{ name: "Test", dir }], canonical);
    expect(reports).toEqual([
      { target: "Test", skill: "antigravity-mcp", state: "symlink" },
      { target: "Test", skill: "antigravity-mcp-routing", state: "untracked" },
    ]);
    expect(formatSkillsStatusLine(reports, VERSION)).toContain("without version stamp");
  });

  it("inspects canonical-store symlinks for version drift while leaving external checkout symlinks as symlink", async () => {
    const root = tempDir();
    const canonical = path.join(root, ".agents", "skills");
    const claudeSkills = path.join(root, ".claude", "skills");
    const external = path.join(root, "external-checkout", "antigravity-mcp-routing");
    mkdirSync(claudeSkills, { recursive: true });
    mkdirSync(external, { recursive: true });
    writeFileSync(path.join(external, "SKILL.md"), "---\nname: antigravity-mcp-routing\n---\n");

    await run(process.execPath, [INSTALLER, "--dir", canonical], { env: isolatedEnv(root) });
    // Managed symlink pointing to canonical ~/.agents/skills/antigravity-mcp
    symlinkSync(
      path.relative(claudeSkills, path.join(canonical, "antigravity-mcp")),
      path.join(claudeSkills, "antigravity-mcp"),
      "dir",
    );
    // Foreign symlink pointing to a user-maintained checkout
    symlinkSync(external, path.join(claudeSkills, "antigravity-mcp-routing"), "dir");

    const current = inspectInstalledSkills(
      VERSION,
      [{ name: "Claude Code", dir: claudeSkills }],
      canonical,
    );
    expect(current).toEqual([
      {
        target: "Claude Code",
        skill: "antigravity-mcp",
        state: "current",
        installedVersion: VERSION,
      },
      { target: "Claude Code", skill: "antigravity-mcp-routing", state: "symlink" },
    ]);

    const stale = inspectInstalledSkills(
      "9.9.9",
      [{ name: "Claude Code", dir: claudeSkills }],
      canonical,
    );
    expect(stale).toEqual([
      {
        target: "Claude Code",
        skill: "antigravity-mcp",
        state: "stale",
        installedVersion: VERSION,
      },
      { target: "Claude Code", skill: "antigravity-mcp-routing", state: "symlink" },
    ]);
    expect(formatSkillsStatusLine(stale, "9.9.9")).toContain("Claude Code/antigravity-mcp");
  });

  it("reports a canonical-directory symlink to a checkout as symlink rather than untracked", () => {
    const root = tempDir();
    const canonical = path.join(root, ".agents", "skills");
    const claudeSkills = path.join(root, ".claude", "skills");
    const checkout = path.join(root, "my-checkout", "antigravity-mcp");
    mkdirSync(canonical, { recursive: true });
    mkdirSync(claudeSkills, { recursive: true });
    mkdirSync(checkout, { recursive: true });
    writeFileSync(path.join(checkout, "SKILL.md"), "---\nname: antigravity-mcp\n---\n");

    const canonicalLink = path.join(canonical, "antigravity-mcp");
    symlinkSync(checkout, canonicalLink, "dir");
    symlinkSync(
      path.relative(claudeSkills, canonicalLink),
      path.join(claudeSkills, "antigravity-mcp"),
      "dir",
    );

    const reports = inspectInstalledSkills(
      VERSION,
      [
        { name: "Codex / shared agents", dir: canonical },
        { name: "Claude Code", dir: claudeSkills },
      ],
      canonical,
    );
    expect(reports).toEqual([
      { target: "Codex / shared agents", skill: "antigravity-mcp", state: "symlink" },
      { target: "Claude Code", skill: "antigravity-mcp", state: "symlink" },
    ]);
  });
});
