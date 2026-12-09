import { afterEach, describe, it, expect } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const SKILLS = path.join(import.meta.dirname, "..", "skills");
const names = readdirSync(SKILLS, { withFileTypes: true })
  .filter((e) => e.isDirectory())
  .map((e) => e.name);

/**
 * The package ships these, so a malformed one reaches users as a broken install
 * rather than a failing build. The installer parses the same frontmatter.
 */
describe("bundled skills", () => {
  it("ships the renamed routing and workflow skills without legacy copies", () => {
    expect(names).toContain("antigravity-mcp");
    expect(names).toContain("antigravity-mcp-routing");
    expect(names).not.toContain("agy-delegate");
    expect(names).not.toContain("agy-delegation");
  });

  it.each(names)("%s has parseable frontmatter with a name and description", (name) => {
    const file = path.join(SKILLS, name, "SKILL.md");
    expect(existsSync(file), `${name}/SKILL.md must exist`).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("---\n"), "must open with YAML frontmatter").toBe(true);
    const end = text.indexOf("\n---", 4);
    expect(end).toBeGreaterThan(0);
    const front = text.slice(4, end);
    expect(front).toMatch(/^name:\s*\S+/m);
    expect(front).toMatch(/^description:\s*\S/m);
    // The directory is the skill's address for every agent that loads it.
    expect(/^name:\s*(\S+)/m.exec(front)?.[1]).toBe(name);
  });

  it.each(names)("%s references only files it actually ships", (name) => {
    const dir = path.join(SKILLS, name);
    const text = readFileSync(path.join(dir, "SKILL.md"), "utf8");
    const links = [...text.matchAll(/\]\((references\/[^)]+|scripts\/[^)]+)\)/g)];
    if (name === "antigravity-mcp") expect(links.length).toBeGreaterThan(0);
    for (const [, rel] of links) {
      expect(existsSync(path.join(dir, rel!)), `${name} links missing ${rel}`).toBe(true);
    }
  });
});

const run = promisify(execFile);
const INSTALLER = path.join(import.meta.dirname, "..", "scripts", "install-skills.mjs");
const temporary: string[] = [];
function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "agy-skills-"));
  temporary.push(dir);
  return dir;
}
function isolatedEnv(
  home = tempDir(),
  extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    CLAUDE_CONFIG_DIR: "",
    CODEX_HOME: "",
    ...extra,
  };
}
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function installerFixture() {
  const root = tempDir();
  const scripts = path.join(root, "scripts");
  const source = path.join(root, "skills", "antigravity-mcp");
  const target = path.join(root, "target");
  mkdirSync(scripts);
  mkdirSync(source, { recursive: true });
  mkdirSync(target);
  const installer = path.join(scripts, "install-skills.mjs");
  cpSync(INSTALLER, installer);
  writeFileSync(
    path.join(source, "SKILL.md"),
    "---\nname: antigravity-mcp\ndescription: Fixture.\n---\nnew skill\n",
  );
  const old = path.join(target, "antigravity-mcp");
  mkdirSync(old);
  writeFileSync(path.join(old, "SKILL.md"), "previous skill");
  writeFileSync(path.join(old, "old-only.txt"), "previous supporting file");
  return { root, source, target, old, installer };
}

/**
 * The installer replaces a skill directory outright. A symlink there means the
 * user pointed that skill at a checkout they edit, so replacing it would cut
 * their source of truth loose without saying so — the same silent-clobber class
 * the bridge's own release notes warn about.
 */
describe("install-skills", () => {
  it("discovers OpenCode under XDG_CONFIG_HOME without installing during --list", async () => {
    const f = installerFixture();
    const xdgConfig = path.join(f.root, "xdg config");
    const target = path.join(xdgConfig, "opencode", "skills");
    const env = isolatedEnv(f.root, { XDG_CONFIG_HOME: xdgConfig });

    const absent = await run(process.execPath, [f.installer, "--list"], { env });
    expect(absent.stdout).not.toContain(`${target} (OpenCode)`);
    expect(existsSync(xdgConfig)).toBe(false);

    const existing = path.join(target, "antigravity-mcp");
    mkdirSync(existing, { recursive: true });
    writeFileSync(path.join(existing, "SKILL.md"), "keep this existing skill");

    const detected = await run(process.execPath, [f.installer, "--list"], { env });
    expect(detected.stdout.split("\n").map((line) => line.trim())).toContain(
      `${target} (OpenCode)`,
    );
    expect(readFileSync(path.join(existing, "SKILL.md"), "utf8")).toBe("keep this existing skill");
    expect(readdirSync(target)).toEqual(["antigravity-mcp"]);
    expect(readdirSync(existing)).toEqual(["SKILL.md"]);
  });

  it("refuses to replace a symlinked skill, and replaces it under --force", async () => {
    const dir = tempDir();
    const env = isolatedEnv();
    const linked = path.join(dir, "antigravity-mcp");
    symlinkSync(path.join(SKILLS, "antigravity-mcp"), linked, "dir");

    const guarded = await run(process.execPath, [INSTALLER, "--dir", dir], { env });
    expect(guarded.stdout).toContain("skipped antigravity-mcp");
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);

    const forced = await run(process.execPath, [INSTALLER, "--dir", dir, "--force"], { env });
    expect(forced.stdout).toContain("installed antigravity-mcp");
    expect(lstatSync(linked).isSymbolicLink()).toBe(false);
  });

  it.each([false, true])(
    "previews legacy migration and preserves custom copies and symlinks during install (force=%s)",
    async (force) => {
      const root = tempDir();
      const target = path.join(root, "skills");
      const previousWorkflow = path.join(target, "agy-delegate");
      const previousRouting = path.join(target, "agy-delegation");
      const checkout = path.join(root, "custom-routing-checkout");
      mkdirSync(previousWorkflow, { recursive: true });
      mkdirSync(checkout);
      writeFileSync(path.join(previousWorkflow, "SKILL.md"), "custom legacy workflow");
      writeFileSync(path.join(previousWorkflow, "notes.txt"), "keep my custom notes");
      writeFileSync(path.join(checkout, "SKILL.md"), "custom legacy routing");
      symlinkSync(checkout, previousRouting, "dir");
      const args = ["--dir", target, ...(force ? ["--force"] : [])];
      const assertLegacyUnchanged = () => {
        expect(readFileSync(path.join(previousWorkflow, "SKILL.md"), "utf8")).toBe(
          "custom legacy workflow",
        );
        expect(readFileSync(path.join(previousWorkflow, "notes.txt"), "utf8")).toBe(
          "keep my custom notes",
        );
        expect(readdirSync(previousWorkflow).sort()).toEqual(["SKILL.md", "notes.txt"]);
        expect(lstatSync(previousRouting).isSymbolicLink()).toBe(true);
        expect(readlinkSync(previousRouting)).toBe(checkout);
        expect(readFileSync(path.join(checkout, "SKILL.md"), "utf8")).toBe("custom legacy routing");
        expect(readdirSync(checkout)).toEqual(["SKILL.md"]);
      };
      const assertNotice = (stdout: string) => {
        expect(stdout).toContain(`Legacy skills in ${target}:`);
        expect(stdout).toContain("agy-delegate → antigravity-mcp");
        expect(stdout).toContain("agy-delegation → antigravity-mcp-routing");
        expect(stdout).toContain("left untouched, including with --force");
        expect(stdout).toContain("avoid loading duplicate skills");
      };

      const env = isolatedEnv();
      const preview = await run(process.execPath, [INSTALLER, ...args, "--list"], { env });
      assertNotice(preview.stdout);
      assertLegacyUnchanged();
      expect(readdirSync(target).sort()).toEqual(["agy-delegate", "agy-delegation"]);

      const installed = await run(process.execPath, [INSTALLER, ...args], { env });
      assertNotice(installed.stdout);
      assertLegacyUnchanged();
      for (const name of ["antigravity-mcp", "antigravity-mcp-routing"]) {
        expect(installed.stdout).toContain(`installed ${name}`);
        expect(readFileSync(path.join(target, name, "SKILL.md"), "utf8")).toMatch(
          new RegExp(`^name: ${name}$`, "m"),
        );
      }
      expect(readdirSync(target).sort()).toEqual(
        ["agy-delegate", "agy-delegation", "antigravity-mcp", "antigravity-mcp-routing"].sort(),
      );
    },
  );

  it("reports and preserves a dangling legacy symlink without following it, even with --force", async () => {
    const root = tempDir();
    const target = path.join(root, "skills");
    const missing = path.join(root, "missing-checkout");
    const previous = path.join(target, "agy-delegate");
    mkdirSync(target);
    symlinkSync(missing, previous, "dir");

    const env = isolatedEnv();
    for (const preview of [true, false]) {
      const { stdout } = await run(
        process.execPath,
        [INSTALLER, "--dir", target, "--force", ...(preview ? ["--list"] : [])],
        { env },
      );
      expect(stdout).toContain("agy-delegate → antigravity-mcp");
      expect(lstatSync(previous).isSymbolicLink()).toBe(true);
      expect(readlinkSync(previous)).toBe(missing);
      expect(existsSync(missing)).toBe(false);
    }
    expect(existsSync(path.join(target, "antigravity-mcp", "SKILL.md"))).toBe(true);
    expect(existsSync(path.join(target, "antigravity-mcp-routing", "SKILL.md"))).toBe(true);
  });

  it("installs every bundled skill into a directory that has none", async () => {
    const dir = tempDir();
    const env = isolatedEnv();
    expect(names.length).toBeGreaterThan(0);
    const { stdout } = await run(process.execPath, [INSTALLER, "--dir", dir], { env });
    for (const name of names) {
      expect(stdout).toContain(`installed ${name}`);
      expect(existsSync(path.join(dir, name, "SKILL.md"))).toBe(true);
    }
  });

  it("publishes a complete replacement and removes obsolete files after copying", async () => {
    const f = installerFixture();
    const env = isolatedEnv(f.root);
    writeFileSync(path.join(f.source, "new.txt"), "new supporting file");
    await run(process.execPath, [f.installer, "--dir", f.target], { env });
    expect(readFileSync(path.join(f.old, "new.txt"), "utf8")).toBe("new supporting file");
    expect(existsSync(path.join(f.old, "old-only.txt"))).toBe(false);
    expect(readdirSync(f.target)).toEqual(["antigravity-mcp"]);
  });

  it.skipIf(process.platform === "win32")(
    "preserves the installed skill when copying the replacement fails",
    async () => {
      const f = installerFixture();
      const env = isolatedEnv(f.root);
      execFileSync("mkfifo", [path.join(f.source, "uncopyable-pipe")], {
        stdio: "ignore",
        timeout: 10_000,
      });
      await expect(
        run(process.execPath, [f.installer, "--dir", f.target], { env }),
      ).rejects.toMatchObject({
        code: 1,
      });
      expect(readFileSync(path.join(f.old, "SKILL.md"), "utf8")).toBe("previous skill");
      expect(readFileSync(path.join(f.old, "old-only.txt"), "utf8")).toBe(
        "previous supporting file",
      );
      expect(readdirSync(f.target)).toEqual(["antigravity-mcp"]);
    },
  );

  it("rolls back the old skill if publication fails after the copy", async () => {
    const f = installerFixture();
    const loader = path.join(f.root, "publication-fault.mjs");
    writeFileSync(
      loader,
      [
        "import fs from 'node:fs/promises';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        "const rename = fs.rename;",
        "fs.rename = async (source, dest) => {",
        "  if (path.basename(source) === 'next') throw Object.assign(new Error('fixture publication failure'), { code: 'EIO' });",
        "  return rename(source, dest);",
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    await expect(
      run(process.execPath, ["--import", loader, f.installer, "--dir", f.target], {
        env: isolatedEnv(f.root),
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(path.join(f.old, "SKILL.md"), "utf8")).toBe("previous skill");
    expect(existsSync(path.join(f.old, "old-only.txt"))).toBe(true);
    expect(readdirSync(f.target)).toEqual(["antigravity-mcp"]);
  });

  it("retains a recovery copy when publication and rollback both fail", async () => {
    const f = installerFixture();
    const loader = path.join(f.root, "rollback-fault.mjs");
    writeFileSync(
      loader,
      [
        "import fs from 'node:fs/promises';",
        "import { syncBuiltinESMExports } from 'node:module';",
        "import path from 'node:path';",
        "const rename = fs.rename;",
        "fs.rename = async (source, dest) => {",
        "  if (['next', 'previous'].includes(path.basename(source))) throw Object.assign(new Error('fixture rename failure'), { code: 'EIO' });",
        "  return rename(source, dest);",
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    await expect(
      run(process.execPath, ["--import", loader, f.installer, "--dir", f.target], {
        env: isolatedEnv(f.root),
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("the previous skill is preserved at"),
    });
    const staging = readdirSync(f.target).find((name) =>
      name.startsWith(".antigravity-mcp.install-"),
    );
    expect(staging).toBeTruthy();
    expect(readFileSync(path.join(f.target, staging!, "previous", "SKILL.md"), "utf8")).toBe(
      "previous skill",
    );
  });

  it.each([
    ["--list", "--dir"],
    ["--list", "--dir", "--force"],
    ["--list", "--unknown"],
    ["--list", "--dir", ""],
    ["--list", "--dir", "/first", "--dir", "/second"],
  ])("rejects malformed arguments before any installation: %j", async (...args) => {
    // --list also keeps older buggy installer versions from writing an auto-detected home.
    await expect(
      run(process.execPath, [INSTALLER, ...args], { env: isolatedEnv() }),
    ).rejects.toMatchObject({ code: 2 });
  });

  it("refuses to install over its own source", async () => {
    const f = installerFixture();
    await expect(
      run(process.execPath, [f.installer, "--dir", path.dirname(f.source)], {
        env: isolatedEnv(f.root),
      }),
    ).rejects.toMatchObject({ code: 1 });
    expect(readFileSync(path.join(f.source, "SKILL.md"), "utf8")).toContain("new skill");
  });

  it("installs canonically into ~/.agents/skills and auto-links detected agents via relative symlinks idempotently", async () => {
    const home = tempDir();
    const xdg = path.join(home, ".config");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    // Pre-existing OpenCode config dir WITHOUT skills/ should not be spuriously linked.
    mkdirSync(path.join(xdg, "opencode"), { recursive: true });

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: xdg,
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
    };
    const first = await run(process.execPath, [INSTALLER, "--yes"], { env });
    expect(first.stdout).toContain("installed antigravity-mcp");
    expect(first.stdout).toContain("linked antigravity-mcp");

    const canonicalSkill = path.join(home, ".agents", "skills", "antigravity-mcp");
    const claudeSkill = path.join(home, ".claude", "skills", "antigravity-mcp");
    const cursorSkill = path.join(home, ".cursor", "skills", "antigravity-mcp");
    expect(lstatSync(canonicalSkill).isDirectory()).toBe(true);
    expect(lstatSync(canonicalSkill).isSymbolicLink()).toBe(false);
    expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(true);
    expect(lstatSync(cursorSkill).isSymbolicLink()).toBe(true);
    expect(path.isAbsolute(readlinkSync(claudeSkill))).toBe(false);
    expect(readFileSync(path.join(claudeSkill, "SKILL.md"), "utf8")).toContain(
      "name: antigravity-mcp",
    );
    expect(existsSync(path.join(xdg, "opencode", "skills"))).toBe(false);

    // Second run must be idempotent: never misclassify managed symlinks as foreign.
    const second = await run(process.execPath, [INSTALLER], { env });
    expect(second.stdout).not.toContain("skipped antigravity-mcp");
    expect(second.stdout).toContain("linked antigravity-mcp");
    expect(lstatSync(claudeSkill).isSymbolicLink()).toBe(true);

    // Foreign checkout symlink in another detected agent must still be preserved.
    const foreignCheckout = path.join(home, "my-checkout");
    mkdirSync(foreignCheckout, { recursive: true });
    writeFileSync(path.join(foreignCheckout, "SKILL.md"), "custom checkout");
    mkdirSync(path.join(home, ".pi", "agent", "skills"), { recursive: true });
    const piSkill = path.join(home, ".pi", "agent", "skills", "antigravity-mcp");
    symlinkSync(foreignCheckout, piSkill, "dir");

    const third = await run(process.execPath, [INSTALLER], { env });
    expect(third.stdout).toContain(`skipped antigravity-mcp -> ${piSkill}`);
    expect(readlinkSync(piSkill)).toBe(foreignCheckout);
  });

  it("skips agents already covered by active Claude Code or Codex native plugins unless --force", async () => {
    const home = tempDir();
    const claudeDir = path.join(home, ".claude");
    const codexDir = path.join(home, ".codex");
    mkdirSync(path.join(claudeDir, "plugins"), { recursive: true });
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(path.join(home, ".cursor"), { recursive: true });

    writeFileSync(
      path.join(claudeDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "antigravity-mcp@pymodel-antigravity-mcp": [
            { scope: "user", installPath: "/tmp/cache", version: "2.0.0" },
          ],
        },
      }),
    );
    writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        enabledPlugins: { "antigravity-mcp@pymodel-antigravity-mcp": true },
      }),
    );
    writeFileSync(
      path.join(codexDir, "config.toml"),
      '[plugins."antigravity-mcp@pymodel-antigravity-mcp"]\nenabled = true\n',
    );

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: codexDir,
    };

    const res = await run(process.execPath, [INSTALLER], { env });
    expect(res.stdout).toContain("Skipped Claude Code");
    expect(res.stdout).toContain("Skipped Codex / shared agents");
    expect(existsSync(path.join(claudeDir, "skills", "antigravity-mcp"))).toBe(false);
    // Must not write ~/.agents/skills while Codex plugin is active (avoids Codex double-loading).
    expect(existsSync(path.join(home, ".agents", "skills", "antigravity-mcp"))).toBe(false);
    // Non-plugin agent (Cursor) still receives its skills cleanly via copy fallback.
    expect(existsSync(path.join(home, ".cursor", "skills", "antigravity-mcp", "SKILL.md"))).toBe(
      true,
    );

    // Disabled Claude plugin must NOT block Claude Code skill linking.
    writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({
        enabledPlugins: { "antigravity-mcp@pymodel-antigravity-mcp": false },
      }),
    );
    const afterDisable = await run(process.execPath, [INSTALLER, "--list"], { env });
    expect(afterDisable.stdout).not.toContain("Skipped Claude Code");
    expect(afterDisable.stdout).toContain(`${path.join(claudeDir, "skills")} (Claude Code)`);
  });

  it("supports --agent, --copy, and --project flags and rejects conflicting flag combinations", async () => {
    const projectDir = tempDir();
    const home = tempDir();
    const env = isolatedEnv(home);

    const proj = await run(
      process.execPath,
      [INSTALLER, "--project", "--agent", "claude-code,cursor"],
      { cwd: projectDir, env },
    );
    expect(proj.stdout).toContain("linked antigravity-mcp");
    expect(
      lstatSync(path.join(projectDir, ".agents", "skills", "antigravity-mcp")).isDirectory(),
    ).toBe(true);
    expect(
      lstatSync(path.join(projectDir, ".claude", "skills", "antigravity-mcp")).isSymbolicLink(),
    ).toBe(true);
    expect(
      lstatSync(path.join(projectDir, ".cursor", "skills", "antigravity-mcp")).isSymbolicLink(),
    ).toBe(true);

    const copiedDir = tempDir();
    const copied = await run(
      process.execPath,
      [INSTALLER, "--project", "--agent", "cursor", "--copy"],
      { cwd: copiedDir, env },
    );
    expect(copied.stdout).toContain("installed antigravity-mcp");
    expect(
      lstatSync(path.join(copiedDir, ".cursor", "skills", "antigravity-mcp")).isSymbolicLink(),
    ).toBe(false);
    expect(existsSync(path.join(copiedDir, ".agents"))).toBe(false);

    for (const badArgs of [
      ["--project", "--global"],
      ["--dir", copiedDir, "--agent", "cursor"],
      ["--agent", "nonexistent-agent"],
    ]) {
      await expect(run(process.execPath, [INSTALLER, ...badArgs], { env })).rejects.toMatchObject({
        code: 2,
      });
    }
  });

  it("does not suppress global Claude Code install for project- or local-scoped plugin entries", async () => {
    const home = tempDir();
    const claudeDir = path.join(home, ".claude");
    mkdirSync(path.join(claudeDir, "plugins"), { recursive: true });
    writeFileSync(
      path.join(claudeDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "antigravity-mcp@pymodel-antigravity-mcp": [
            { scope: "project", projectPath: "/tmp/some-repo", installPath: "/tmp/cache" },
            { scope: "local", projectPath: "/tmp/other-repo", installPath: "/tmp/cache2" },
          ],
        },
      }),
    );
    writeFileSync(
      path.join(claudeDir, "settings.json"),
      JSON.stringify({ enabledPlugins: { "antigravity-mcp@pymodel-antigravity-mcp": true } }),
    );
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: claudeDir,
      CODEX_HOME: path.join(home, ".codex"),
    };
    const res = await run(process.execPath, [INSTALLER, "--list"], { env });
    expect(res.stdout).not.toContain("Skipped Claude Code");
    expect(res.stdout).toContain(`${path.join(claudeDir, "skills")} (Claude Code)`);
  });

  it("does not link dependent agents to a skipped canonical symlink entry", async () => {
    const home = tempDir();
    const foreign = path.join(home, "custom-checkout");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(path.join(foreign, "SKILL.md"), "custom");
    mkdirSync(path.join(home, ".agents", "skills"), { recursive: true });
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    symlinkSync(foreign, path.join(home, ".agents", "skills", "antigravity-mcp"), "dir");

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
    };
    const res = await run(process.execPath, [INSTALLER], { env });
    expect(res.stdout).toContain("skipped antigravity-mcp");
    expect(existsSync(path.join(home, ".cursor", "skills", "antigravity-mcp"))).toBe(false);
    // Unskipped sibling skill still installs and links normally.
    expect(
      lstatSync(path.join(home, ".cursor", "skills", "antigravity-mcp-routing")).isSymbolicLink(),
    ).toBe(true);
  });

  it("blocks copying into an agent directory that symlinks to ~/.agents/skills when Codex plugin is active", async () => {
    const home = tempDir();
    const codexDir = path.join(home, ".codex");
    const agentsSkills = path.join(home, ".agents", "skills");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agentsSkills, { recursive: true });
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    mkdirSync(path.join(home, ".pi", "agent"), { recursive: true });
    symlinkSync(agentsSkills, path.join(home, ".cursor", "skills"), "dir");
    writeFileSync(
      path.join(codexDir, "config.toml"),
      '[plugins."antigravity-mcp@pymodel-antigravity-mcp"]\nenabled = true\n',
    );
    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: codexDir,
    };
    const res = await run(process.execPath, [INSTALLER], { env });
    expect(res.stdout).toContain("Skipped Cursor");
    expect(existsSync(path.join(agentsSkills, "antigravity-mcp"))).toBe(false);
    // Distinct non-aliased agent (Pi) still receives its copy.
    expect(
      existsSync(path.join(home, ".pi", "agent", "skills", "antigravity-mcp", "SKILL.md")),
    ).toBe(true);
  });

  it("replaces canonical-store-owned symlinks in agent copy mode while still protecting foreign symlinks", async () => {
    const home = tempDir();
    mkdirSync(path.join(home, ".cursor"), { recursive: true });
    mkdirSync(path.join(home, ".pi", "agent", "skills"), { recursive: true });
    const foreign = path.join(home, "foreign-skill");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(path.join(foreign, "SKILL.md"), "foreign");
    symlinkSync(foreign, path.join(home, ".pi", "agent", "skills", "antigravity-mcp"), "dir");

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
    };
    // First install links Cursor -> ~/.agents/skills/antigravity-mcp.
    await run(process.execPath, [INSTALLER], { env });
    const cursorSkill = path.join(home, ".cursor", "skills", "antigravity-mcp");
    expect(lstatSync(cursorSkill).isSymbolicLink()).toBe(true);

    // Switching to --copy replaces our own canonical symlink without --force,
    // while keeping Pi's foreign checkout symlink intact.
    const copied = await run(process.execPath, [INSTALLER, "--copy"], { env });
    expect(copied.stdout).toContain(`installed antigravity-mcp -> ${cursorSkill}`);
    expect(lstatSync(cursorSkill).isSymbolicLink()).toBe(false);
    expect(lstatSync(cursorSkill).isDirectory()).toBe(true);
    expect(readlinkSync(path.join(home, ".pi", "agent", "skills", "antigravity-mcp"))).toBe(
      foreign,
    );
  });

  it("preserves a canonical symlink to a maintained checkout in --copy mode without --force", async () => {
    const home = tempDir();
    const checkout = path.join(home, "maintained-checkout");
    const canonicalSkills = path.join(home, ".agents", "skills");
    const cursorSkills = path.join(home, ".cursor", "skills");
    mkdirSync(checkout, { recursive: true });
    mkdirSync(canonicalSkills, { recursive: true });
    mkdirSync(cursorSkills, { recursive: true });
    writeFileSync(path.join(checkout, "SKILL.md"), "maintained checkout");

    const canonicalLink = path.join(canonicalSkills, "antigravity-mcp");
    symlinkSync(checkout, canonicalLink, "dir");
    const cursorLink = path.join(cursorSkills, "antigravity-mcp");
    symlinkSync(path.relative(cursorSkills, canonicalLink), cursorLink, "dir");

    const env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
      CODEX_HOME: path.join(home, ".codex"),
    };

    const codexCopy = await run(process.execPath, [INSTALLER, "--agent", "codex", "--copy"], {
      env,
    });
    expect(codexCopy.stdout).toContain(`skipped antigravity-mcp -> ${canonicalLink}`);
    expect(lstatSync(canonicalLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(canonicalLink)).toBe(checkout);

    // An agent symlink referencing a canonical symlink (not a genuine canonical copy)
    // must also be preserved without --force so the agent keeps reading the checkout.
    const cursorCopy = await run(process.execPath, [INSTALLER, "--agent", "cursor", "--copy"], {
      env,
    });
    expect(cursorCopy.stdout).toContain(`skipped antigravity-mcp -> ${cursorLink}`);
    expect(lstatSync(cursorLink).isSymbolicLink()).toBe(true);

    // Explicit --force still replaces the canonical symlink with a bundled copy.
    const forced = await run(
      process.execPath,
      [INSTALLER, "--agent", "codex", "--copy", "--force"],
      { env },
    );
    expect(forced.stdout).toContain(`installed antigravity-mcp -> ${canonicalLink}`);
    expect(lstatSync(canonicalLink).isSymbolicLink()).toBe(false);
    expect(lstatSync(canonicalLink).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "finishes installing remaining skills and cleaning locks when stdout hits EPIPE",
    async () => {
      const dir = tempDir();
      // Close the read end after receiving the first chunk to trigger EPIPE mid-install.
      const { spawn } = await import("node:child_process");
      const child = spawn(process.execPath, [INSTALLER, "--dir", dir], {
        env: isolatedEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      const exitCode = await new Promise<number | null>((resolve) => {
        child.on("close", (code) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        expect(existsSync(path.join(dir, name, "SKILL.md"))).toBe(true);
      }
      expect(readdirSync(dir).filter((entry) => entry.startsWith("."))).toEqual([]);
    },
  );
});

/**
 * The installer bin requires explicit package selection. Treating its name as
 * a package produces a 404; passing install-skills as a server argument starts
 * the stdio server and hangs. Both identities must avoid those broken forms.
 */
describe("documented install command", () => {
  const ROOT = path.join(import.meta.dirname, "..");
  const WORKING = "npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills";

  /** Invocations only: prose naming the broken forms as broken is allowed. */
  const invocations = (rel: string) =>
    readFileSync(path.join(ROOT, rel), "utf8")
      .split("\n")
      .map((line) => line.replace(/^\s*\*?\s*/, ""))
      .filter((line) => line.startsWith("npx") && line.includes("install-skills"));

  it.each(["README.md", "scripts/install-skills.mjs"])("%s never invokes a broken form", (rel) => {
    const lines = invocations(rel);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toMatch(
        /^npx\s+(?:-y\s+)?@pymodel\/(?:antigravity-mcp|claude-agy-mcp)-install-skills/,
      );
      expect(line).not.toMatch(
        /^npx\s+(?:-y\s+)?@pymodel\/(?:antigravity-mcp|claude-agy-mcp)\s+install-skills/,
      );
    }
  });

  it("documents the working form and preserves the compatible executable aliases", () => {
    expect(readFileSync(path.join(ROOT, "README.md"), "utf8")).toContain(WORKING);
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.bin["antigravity-mcp-install-skills"]).toBe("scripts/install-skills.mjs");
    expect(pkg.bin["claude-agy-mcp-install-skills"]).toBe("scripts/install-skills.mjs");
    expect(pkg.bin["antigravity-mcp"]).toBe("dist/index.js");
    expect(pkg.bin["claude-agy-mcp"]).toBe("dist/index.js");
  });
});
