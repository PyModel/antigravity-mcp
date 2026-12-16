import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureGit, stopChildTree } from "./support.js";
import {
  checkConfigEnvParity,
  checkPluginManifests,
  checkWorkflows,
  runAllGuards,
} from "../scripts/check-guards.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const temps: string[] = [];
const liveChildren = new Set<ChildProcess>();

function tempDir(prefix = "agy-swarm-e-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  for (const child of liveChildren) stopChildTree(child);
  liveChildren.clear();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function importScript<T>(relPath: string): Promise<T> {
  const url = pathToFileURL(path.join(REPO_ROOT, relPath)).href;
  return (await import(url)) as T;
}

function git(cwd: string, ...args: string[]): string {
  return fixtureGit(cwd, args);
}

describe("E1: relay Windows process-tree kill and windowsHide", () => {
  interface KillTreeModule {
    resolveWindowsSystemRoot: (env?: Record<string, string | undefined>) => string;
    killChild: (
      child: {
        pid?: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: (sig?: NodeJS.Signals) => boolean;
      },
      signal?: NodeJS.Signals,
      deps?: {
        platform?: NodeJS.Platform;
        env?: Record<string, string | undefined>;
        runTaskkill?: (file: string, args: string[]) => number | null;
        killGroup?: (pid: number, signal: NodeJS.Signals) => void;
        isAlive?: (pid: number) => boolean;
      },
    ) => boolean;
  }

  it("ports signalAgyProcess / resolveWindowsSystemRoot semantics to kill-tree.mjs", async () => {
    const { resolveWindowsSystemRoot, killChild } = await importScript<KillTreeModule>(
      "skills/antigravity-mcp/scripts/kill-tree.mjs",
    );

    expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\Windows" })).toBe("D:\\Windows");
    expect(resolveWindowsSystemRoot({ SystemRoot: "relative\\win", WINDIR: "E:\\Win" })).toBe(
      "E:\\Win",
    );
    expect(resolveWindowsSystemRoot({ SystemRoot: "\\\\evil\\share\\win" })).toBe("C:\\Windows");
    expect(resolveWindowsSystemRoot({ SystemRoot: "\\Windows", WINDIR: "   " })).toBe(
      "C:\\Windows",
    );
    expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\Windows\0bad" })).toBe("C:\\Windows");

    // Deduplicates after successful taskkill (exit 0) across SIGTERM -> SIGKILL
    const kill1 = vi.fn(() => true);
    const child1 = { pid: 4101, exitCode: null, signalCode: null, kill: kill1 };
    const runOk = vi.fn(() => 0);
    killChild(child1, "SIGTERM", {
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      runTaskkill: runOk,
    });
    killChild(child1, "SIGKILL", {
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      runTaskkill: runOk,
    });
    expect(runOk).toHaveBeenCalledTimes(1);
    expect(runOk).toHaveBeenCalledWith("D:\\Windows\\System32\\taskkill.exe", [
      "/PID",
      "4101",
      "/T",
      "/F",
    ]);
    expect(kill1).not.toHaveBeenCalled();

    // Direct SIGKILL is NOT skipped and falls back to child.kill on taskkill failure
    const kill2 = vi.fn(() => true);
    const child2 = { pid: 4102, exitCode: null, signalCode: null, kill: kill2 };
    const runFail = vi.fn(() => 128);
    killChild(child2, "SIGKILL", {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      runTaskkill: runFail,
    });
    expect(runFail).toHaveBeenCalledTimes(1);
    expect(kill2).toHaveBeenCalledWith("SIGKILL");

    // Skips once child has exited
    const kill3 = vi.fn(() => true);
    const exited = { pid: 4103, exitCode: 0, signalCode: null, kill: kill3 };
    const runNever = vi.fn(() => 0);
    killChild(exited, "SIGKILL", { platform: "win32", runTaskkill: runNever });
    expect(runNever).not.toHaveBeenCalled();
    expect(kill3).not.toHaveBeenCalled();

    // POSIX skips fallback on ESRCH and falls back on other errors
    const kill4 = vi.fn(() => true);
    const child4 = { pid: 4104, exitCode: null, signalCode: null, kill: kill4 };
    killChild(child4, "SIGTERM", {
      platform: "linux",
      killGroup: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
      isAlive: () => false,
    });
    expect(kill4).not.toHaveBeenCalled();

    const kill5 = vi.fn(() => true);
    const child5 = { pid: 4105, exitCode: null, signalCode: null, kill: kill5 };
    killChild(child5, "SIGTERM", {
      platform: "linux",
      killGroup: () => {
        throw Object.assign(new Error("denied"), { code: "EPERM" });
      },
    });
    expect(kill5).toHaveBeenCalledWith("SIGTERM");
  });

  it("never retries taskkill by PID once the leader has exited (PID reuse, PR #102 review)", async () => {
    const { killChild } = await importScript<KillTreeModule>(
      "skills/antigravity-mcp/scripts/kill-tree.mjs",
    );
    const kill = vi.fn(() => true);
    const child = { pid: 4106, exitCode: null as number | null, signalCode: null, kill };
    const runTaskkill = vi
      .fn<() => number | null>()
      .mockReturnValueOnce(128)
      .mockReturnValueOnce(0);
    const deps = { platform: "win32" as const, env: { SystemRoot: "C:\\Windows" }, runTaskkill };
    expect(killChild(child, "SIGTERM", deps)).toBe(false);
    expect(kill).toHaveBeenCalledWith("SIGTERM");
    child.exitCode = 1;
    expect(killChild(child, "SIGKILL", deps)).toBe(false);
    expect(runTaskkill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("sets windowsHide: true on all relay/kill-tree/model-selection/workspace subprocess spawns", () => {
    let totalSpawns = 0;
    for (const rel of [
      "skills/antigravity-mcp/scripts/relay.mjs",
      "skills/antigravity-mcp/scripts/kill-tree.mjs",
      "skills/antigravity-mcp/scripts/model-selection.mjs",
      "skills/antigravity-mcp/scripts/workspace.mjs",
    ]) {
      const src = readFileSync(path.join(REPO_ROOT, rel), "utf8");
      const calls = [...src.matchAll(/\b(?:spawn|spawnSync|execFileSync)\s*\(/g)];
      totalSpawns += calls.length;
      for (const match of calls) {
        const snippet = src.slice(match.index, match.index + 500);
        expect(snippet, `${rel} spawn at offset ${match.index} must set windowsHide: true`).toMatch(
          /windowsHide:\s*true/,
        );
      }
    }
    expect(totalSpawns).toBeGreaterThanOrEqual(5);
  });
});

describe("E4: relay stderr backpressure, byte cap, and flush without 250ms truncation", () => {
  interface RelayHelpersModule {
    createStderrCapture: (
      stream: Writable,
      opts: {
        maxBytes: number;
        maxTailChars?: number;
        childStderr?: { pause: () => void; resume: () => void };
        mirrorStream?: { write: (chunk: Buffer) => void };
      },
    ) => {
      write: (chunk: Buffer) => void;
      tail: () => string;
      endAndFlush: (timeoutMs?: number) => Promise<void>;
    };
  }

  it("enforces byte cap, applies backpressure pause/resume, and waits >250ms for slow flush", async () => {
    const { createStderrCapture } = await importScript<RelayHelpersModule>(
      "skills/antigravity-mcp/scripts/relay-helpers.mjs",
    );
    const written: Buffer[] = [];
    const pendingWrites: Array<() => void> = [];
    const slowStream = new Writable({
      highWaterMark: 16,
      write(chunk, _enc, cb) {
        written.push(Buffer.from(chunk));
        pendingWrites.push(cb);
      },
      final(cb) {
        setTimeout(cb, 320);
      },
    });
    const childStderr = { pause: vi.fn(), resume: vi.fn() };
    const capture = createStderrCapture(slowStream, {
      maxBytes: 40,
      maxTailChars: 100,
      childStderr,
    });

    // Exceed highWaterMark (16) so write() returns false and pauses childStderr
    capture.write(Buffer.from("0123456789abcdefghij")); // 20 bytes
    expect(childStderr.pause).toHaveBeenCalledTimes(1);
    pendingWrites.shift()?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(childStderr.resume).toHaveBeenCalledTimes(1);

    // Overflow maxBytes (40): write another 40 bytes; stream should cap at 40 + notice
    capture.write(Buffer.from("K".repeat(40)));
    pendingWrites.shift()?.();
    await new Promise((r) => setTimeout(r, 10));
    pendingWrites.shift()?.();

    const start = Date.now();
    await capture.endAndFlush(2_000);
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(280);
    const text = Buffer.concat(written).toString("utf8");
    expect(text).toContain("0123456789abcdefghij");
    expect(text).toContain("truncated");
    expect(text.length).toBeLessThan(150);
  });
});

describe("E5 & E6: workspace.mjs touchedFilesByRoot and dangling symlinks", () => {
  interface WorkspaceModule {
    touchedFilesByRoot: (roots: string[]) => Array<{ root: string; files: string[] | null }>;
    workspaceSnapshot: (
      roots: string[],
      excludedPaths?: string[],
    ) => { digest: string | null; roots: string[]; reason: string | null };
  }

  it("E5: does not expand ignored directories and preserves filenames with trailing spaces", async () => {
    const { touchedFilesByRoot } = await importScript<WorkspaceModule>(
      "skills/antigravity-mcp/scripts/workspace.mjs",
    );
    const repo = tempDir("agy-e5-");
    git(repo, "init", "-q");
    writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n");
    mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(path.join(repo, "node_modules", "pkg", "a.js"), "1");
    writeFileSync(path.join(repo, "node_modules", "pkg", "b.js"), "2");
    writeFileSync(path.join(repo, "trailing "), "space at end");

    const [{ files }] = touchedFilesByRoot([repo]);
    expect(files).not.toBeNull();
    expect(files!.some((entry) => entry.includes("node_modules/pkg/a.js"))).toBe(false);
    expect(files!.some((entry) => entry.includes("node_modules/pkg/b.js"))).toBe(false);
    expect(files).toContain("?? trailing ");
  });

  it("E6: snapshots in-root dangling symlinks cleanly while rejecting dangling symlinks targeting outside", async () => {
    const { workspaceSnapshot } = await importScript<WorkspaceModule>(
      "skills/antigravity-mcp/scripts/workspace.mjs",
    );
    const parent = tempDir("agy-e6-");
    const repo = path.join(parent, "repo");
    mkdirSync(repo);
    writeFileSync(path.join(repo, "ok.txt"), "hello");
    symlinkSync("./missing-inside.txt", path.join(repo, "dangling-in"));

    const snapIn = workspaceSnapshot([repo]);
    expect(snapIn.reason).toBeNull();
    expect(snapIn.digest).toMatch(/^[0-9a-f]{64}$/);

    // Dangling symlink pointing outside watched roots must still be rejected
    symlinkSync("../outside-missing.txt", path.join(repo, "dangling-out"));
    const snapOut = workspaceSnapshot([repo]);
    expect(snapOut.digest).toBeNull();
    expect(snapOut.reason).toContain("outside the watched roots");
  });
});

describe("E7: relay win32 brief cap helper", () => {
  interface RelayHelpersModule {
    maxBriefBytesFor: (platform?: NodeJS.Platform) => number;
    parseIdsFromLogText: (text: string) => {
      projectId: string | null;
      conversationId: string | null;
    };
    parseTerminalEnvelope: (stdout: string) => Record<string, unknown> | null;
  }

  it("caps win32 brief near 30 KiB, prefers dynamic projectId updates, and parses pretty JSON after diagnostics", async () => {
    const { maxBriefBytesFor, parseIdsFromLogText, parseTerminalEnvelope } =
      await importScript<RelayHelpersModule>("skills/antigravity-mcp/scripts/relay-helpers.mjs");

    expect(maxBriefBytesFor("win32")).toBeLessThanOrEqual(30 * 1024);
    expect(maxBriefBytesFor("win32")).toBeGreaterThanOrEqual(24 * 1024);
    expect(maxBriefBytesFor("linux")).toBe(120 * 1024);

    const ids = parseIdsFromLogText(
      [
        'project: created project "demo" (id=11111111-1111-1111-1111-111111111111)',
        "Conversation using project ID: 11111111-1111-1111-1111-111111111111",
        "Backend project ID updated dynamically to: 22222222-2222-2222-2222-222222222222",
      ].join("\n"),
    );
    expect(ids.projectId).toBe("22222222-2222-2222-2222-222222222222");

    const env = parseTerminalEnvelope(
      [
        "Notice: update available",
        "{",
        '  "status": "SUCCESS",',
        '  "response": "pretty payload"',
        "}",
      ].join("\n"),
    );
    expect(env).toMatchObject({ status: "SUCCESS", response: "pretty payload" });
  });
});

describe("E9: check-pr-commits.mjs invokes commitlint JS entry via process.execPath", () => {
  interface CheckPrCommitsModule {
    resolveCommitlintInvocation: (
      repoRoot?: string,
      opts?: { execPath?: string },
    ) => { command: string; args: string[] };
    defaultLintCommit: (message: string) => { ok: boolean; output: string };
  }

  it("resolves commitlint JS entry directly instead of commitlint.cmd and lints messages", async () => {
    const { resolveCommitlintInvocation, defaultLintCommit } =
      await importScript<CheckPrCommitsModule>("scripts/check-pr-commits.mjs");

    const inv = resolveCommitlintInvocation(REPO_ROOT, {
      execPath: "C:\\Program Files\\nodejs\\node.exe",
    });
    expect(inv.command).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(inv.args).toHaveLength(1);
    expect(inv.args[0]).toMatch(/\.c?js$/i);
    expect(inv.args[0]).not.toMatch(/\.cmd$/i);

    expect(defaultLintCommit("feat: valid conventional commit").ok).toBe(true);
    expect(defaultLintCommit("not a conventional commit").ok).toBe(false);
  }, 20_000);
});

describe("E10: check-agy-contract.mjs schema assert & prerelease version parsing", () => {
  function runContractWithFakeAgy(versionOut: string, usageJson: string) {
    const dir = tempDir("agy-e10-");
    const fakeAgy = path.join(dir, "fake-agy.mjs");
    writeFileSync(
      fakeAgy,
      [
        `#!${process.execPath}`,
        "const a = process.argv.slice(2);",
        `if (a[0] === '--version') { console.log(${JSON.stringify(versionOut)}); process.exit(0); }`,
        "if (a[0] === '--help') { console.log('--output-format --input-format --json-schema --mode --effort --disable-slash-commands --add-dir --agent --conversation --project --remote-agent --settings --print --print-timeout --log-file --sandbox --dangerously-skip-permissions'); process.exit(0); }",
        "if (a[0] === 'models') { console.log('gemini-4-neon-medium\\tGemini 4 Neon (Medium)'); process.exit(0); }",
        `if (a[0] === 'usage') { console.log(${JSON.stringify(usageJson)}); process.exit(0); }`,
      ].join("\n"),
    );
    chmodSync(fakeAgy, 0o755);
    try {
      const stdout = execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "check-agy-contract.mjs")],
        {
          env: { ...process.env, AGY_PATH: fakeAgy },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        },
      );
      return { status: 0, stdout, stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  }

  it("fails non-zero when usage JSON is valid JSON with missing command.data.groups", () => {
    const res = runContractWithFakeAgy(
      "1.5.26",
      JSON.stringify({ status: "SUCCESS", command: { data: {} } }),
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("command.data.groups");
  }, 35_000);

  it("parses prerelease version patch without NaN and still validates usage schema", () => {
    const badRes = runContractWithFakeAgy(
      "1.5.22-rc.1",
      JSON.stringify({ status: "SUCCESS", command: { data: {} } }),
    );
    expect(badRes.status).not.toBe(0);
    expect(badRes.stderr).toContain("command.data.groups");

    const okRes = runContractWithFakeAgy(
      "1.5.22-rc.1",
      JSON.stringify({ status: "SUCCESS", command: { data: { groups: [] } } }),
    );
    expect(okRes.status).toBe(0);
    expect(okRes.stdout).toContain("usage=0 group(s)");
  }, 35_000);
});

describe("E11: install-skills.mjs lock cleanup, TOML, frontmatter, and Windows junction", () => {
  interface InstallSkillsModule {
    detectActivePlugins: (
      home: string,
      env?: Record<string, string | undefined>,
    ) => Promise<{ claude: string | null; codex: string | null }>;
    parseFrontmatterDescription: (markdown: string) => string;
    createSkillLink: (
      targets: { relTarget: string; realCanonicalDest: string },
      nextLink: string,
      deps?: {
        platform?: NodeJS.Platform;
        symlinkFn?: (target: string, link: string, type: string) => Promise<void>;
      },
    ) => Promise<{ linkTarget?: string; fallbackCopy?: boolean }>;
  }

  it("parses Codex TOML inline tables and # inside quoted keys", async () => {
    const { detectActivePlugins } = await importScript<InstallSkillsModule>(
      "scripts/install-skills.mjs",
    );

    const h1 = tempDir("agy-e11-toml1-");
    mkdirSync(path.join(h1, ".codex"), { recursive: true });
    writeFileSync(
      path.join(h1, ".codex", "config.toml"),
      '[plugins]\n"antigravity-mcp@pymodel-antigravity-mcp" = { enabled = true }\n',
    );
    expect((await detectActivePlugins(h1, { CODEX_HOME: path.join(h1, ".codex") })).codex).toBe(
      "antigravity-mcp@pymodel-antigravity-mcp",
    );

    const h2 = tempDir("agy-e11-toml2-");
    mkdirSync(path.join(h2, ".codex"), { recursive: true });
    writeFileSync(
      path.join(h2, ".codex", "config.toml"),
      '[plugins."antigravity-mcp@market#1"]\nenabled = true # trailing comment\n',
    );
    expect((await detectActivePlugins(h2, { CODEX_HOME: path.join(h2, ".codex") })).codex).toBe(
      "antigravity-mcp@market#1",
    );

    const h3 = tempDir("agy-e11-toml3-");
    mkdirSync(path.join(h3, ".codex"), { recursive: true });
    writeFileSync(
      path.join(h3, ".codex", "config.toml"),
      '[plugins]\n"antigravity-mcp@disabled" = { enabled = false }\n',
    );
    expect((await detectActivePlugins(h3, { CODEX_HOME: path.join(h3, ".codex") })).codex).toBe(
      null,
    );

    // An [[array]] header ends the plugin section: its `enabled` is another table's.
    const h4 = tempDir("agy-e11-toml4-");
    mkdirSync(path.join(h4, ".codex"), { recursive: true });
    writeFileSync(
      path.join(h4, ".codex", "config.toml"),
      '[plugins."antigravity-mcp@market"]\nenabled = true\n\n[[profiles]]\nenabled = false\n',
    );
    expect((await detectActivePlugins(h4, { CODEX_HOME: path.join(h4, ".codex") })).codex).toBe(
      "antigravity-mcp@market",
    );
  });

  it("parses frontmatter block scalars (|, |-, >) and stops at hyphenated YAML keys", () => {
    const root = tempDir("agy-e11-fm-");
    const scriptsDir = path.join(root, "scripts");
    const skillDir = path.join(root, "skills", "antigravity-mcp");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(skillDir, { recursive: true });
    cpSync(
      path.join(REPO_ROOT, "scripts", "install-skills.mjs"),
      path.join(scriptsDir, "install-skills.mjs"),
    );
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "name: antigravity-mcp",
        "description: |",
        "  First line.",
        "  Second line.",
        "allowed-tools: Bash",
        "---",
        "body",
      ].join("\n"),
    );
    const out = execFileSync(
      process.execPath,
      [path.join(scriptsDir, "install-skills.mjs"), "--list", "--dir", path.join(root, "out")],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
    );
    expect(out).toContain("First line. Second line.");
    expect(out).not.toContain("| First line");
    expect(out).not.toContain("allowed-tools");
  }, 35_000);

  it("uses junction with absolute target on win32 and falls back on EACCES/EROFS", async () => {
    const { createSkillLink } = await importScript<InstallSkillsModule>(
      "scripts/install-skills.mjs",
    );
    const symlinkOk = vi.fn(async () => {});
    const res = await createSkillLink(
      {
        relTarget: "..\\..\\.agents\\skills\\s",
        realCanonicalDest: "C:\\Users\\u\\.agents\\skills\\s",
      },
      "C:\\Users\\u\\.cursor\\skills\\.s.link\\next",
      { platform: "win32", symlinkFn: symlinkOk },
    );
    expect(symlinkOk).toHaveBeenCalledWith(
      "C:\\Users\\u\\.agents\\skills\\s",
      "C:\\Users\\u\\.cursor\\skills\\.s.link\\next",
      "junction",
    );
    expect(res.linkTarget).toBe("C:\\Users\\u\\.agents\\skills\\s");

    for (const code of ["EACCES", "EROFS", "EPERM", "ENOSYS", "ENOTSUP"]) {
      const symlinkFail = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });
      const fallback = await createSkillLink(
        { relTarget: "../x", realCanonicalDest: "/abs/x" },
        "/tmp/link",
        { platform: "win32", symlinkFn: symlinkFail },
      );
      expect(fallback.fallbackCopy, `expected fallbackCopy for ${code}`).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")(
    "cleans up .install-lock when terminated by SIGTERM mid-install",
    async () => {
      const root = tempDir("agy-e11-sig-");
      const scriptsDir = path.join(root, "scripts");
      const skillDir = path.join(root, "skills", "antigravity-mcp");
      const target = path.join(root, "target");
      const marker = path.join(root, "locked");
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(skillDir, { recursive: true });
      mkdirSync(target, { recursive: true });
      cpSync(
        path.join(REPO_ROOT, "scripts", "install-skills.mjs"),
        path.join(scriptsDir, "install-skills.mjs"),
      );
      writeFileSync(
        path.join(skillDir, "SKILL.md"),
        "---\nname: antigravity-mcp\ndescription: Fixture.\n---\nhello\n",
      );
      const loader = path.join(root, "stall-cp.mjs");
      writeFileSync(
        loader,
        [
          "import fs from 'node:fs/promises';",
          "import { writeFileSync } from 'node:fs';",
          "import { syncBuiltinESMExports } from 'node:module';",
          "const origCp = fs.cp;",
          "fs.cp = async (...args) => {",
          `  writeFileSync(${JSON.stringify(marker)}, 'locked');`,
          "  await new Promise((r) => setTimeout(r, 15_000));",
          "  return origCp(...args);",
          "};",
          "syncBuiltinESMExports();",
        ].join("\n"),
      );
      const child = spawn(
        process.execPath,
        ["--import", loader, path.join(scriptsDir, "install-skills.mjs"), "--dir", target],
        { stdio: "ignore", detached: process.platform !== "win32" },
      );
      liveChildren.add(child);
      const exited = new Promise<number | null>((resolve) =>
        child.once("close", (code) => resolve(code)),
      );
      const deadline = Date.now() + 5_000;
      while (!existsSync(marker) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(marker)).toBe(true);
      const lockPath = path.join(target, ".antigravity-mcp.install-lock");
      expect(existsSync(lockPath)).toBe(true);
      child.kill("SIGTERM");
      await exited;
      liveChildren.delete(child);
      expect(existsSync(lockPath)).toBe(false);
    },
    15_000,
  );
});

describe("E12: check-guards.mjs sandbox, workflow, and loadPerTool checks", () => {
  it("catches bare and dynamic Node built-in imports in hooks/", () => {
    const root = tempDir("agy-e12-hooks-");
    mkdirSync(path.join(root, ".claude-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".codex-plugin"), { recursive: true });
    mkdirSync(path.join(root, ".agents", "plugins"), { recursive: true });
    mkdirSync(path.join(root, "hooks"), { recursive: true });
    mkdirSync(path.join(root, "scripts"), { recursive: true });
    mkdirSync(path.join(root, "skills"), { recursive: true });
    writeFileSync(path.join(root, "scripts", "launch-mcp.mjs"), "");
    writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@pymodel/antigravity-mcp", version: "2.0.0" }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "antigravity-mcp", version: "2.0.0" }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        plugins: [
          {
            name: "antigravity-mcp",
            source: { source: "github", repo: "PyModel/antigravity-mcp", ref: "stable" },
          },
        ],
      }),
    );
    writeFileSync(
      path.join(root, ".claude-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "node", args: ["scripts/launch-mcp.mjs"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "plugin.json"),
      JSON.stringify({
        name: "antigravity-mcp",
        version: "2.0.0",
        skills: "./skills",
        mcpServers: "./.codex-plugin/mcp.json",
      }),
    );
    writeFileSync(
      path.join(root, ".codex-plugin", "mcp.json"),
      JSON.stringify({
        mcpServers: { antigravity: { command: "npx", args: ["-y", "@pymodel/antigravity-mcp"] } },
      }),
    );
    writeFileSync(
      path.join(root, ".agents", "plugins", "marketplace.json"),
      JSON.stringify({ plugins: [{ name: "antigravity-mcp", source: { path: "./" } }] }),
    );
    writeFileSync(
      path.join(root, "hooks", "hooks.json"),
      JSON.stringify({ modules: ["./register.js"] }),
    );
    writeFileSync(
      path.join(root, "hooks", "register.js"),
      [
        'import fs from "fs";',
        'const p = await import("node:path");',
        'const cp = await import("child_process");',
        'const os = require("os");',
      ].join("\n"),
    );

    const errs = checkPluginManifests(root);
    expect(errs.filter((e) => e.includes("hooks/register.js"))).toHaveLength(4);
  });

  it("checks job timeouts even when jobs: has a trailing comment, and ignores ': write' in comments", () => {
    const root = tempDir("agy-e12-wf-");
    mkdirSync(path.join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(
      path.join(root, ".github", "workflows", "commented.yml"),
      [
        "name: Commented",
        "permissions:",
        "  contents: read # note: contents: write is not needed",
        "jobs: # workflow jobs",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: npm ci",
      ].join("\n"),
    );
    const errs = checkWorkflows(root);
    expect(errs.some((e) => e.includes('job "lint" is missing timeout-minutes'))).toBe(true);
    expect(errs.some((e) => e.includes("--ignore-scripts"))).toBe(false);
    expect(errs.some((e) => e.includes("move write permission"))).toBe(false);
  });

  it("scans loadPerTool prefixes in src/config.ts against README.md", () => {
    const root = tempDir("agy-e12-env-");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(
      path.join(root, "src", "config.ts"),
      [
        'const a = loadPerTool(env, "AGY_TIMEOUT_", (k, v) => v);',
        'const b = loadPerTool(env, "AGY_CUSTOM_", (k, v) => v);',
      ].join("\n"),
    );
    writeFileSync(path.join(root, "README.md"), "# Config\n- `AGY_TIMEOUT_<TOOL>`\n");
    const errs = checkConfigEnvParity(root);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toContain("AGY_CUSTOM_");
  });
});

describe("E13: sync-agy-changelog.mjs filtering, args, drift check, and auth scoping", () => {
  interface SyncChangelogModule {
    headersForUrl: (
      url: string,
      accept?: string,
      env?: Record<string, string | undefined>,
    ) => Record<string, string>;
    filterStableReleases: (
      releases: Array<{ tag_name: string; draft?: boolean; prerelease?: boolean }>,
    ) => Array<{ tag_name: string }>;
    parseSyncArgs: (argv: string[]) => { checkOnly: boolean };
    checkUpstreamDrift: (opts: {
      statePath: string;
      mirrorPath: string;
      upstreamTsPath: string;
      expectedState: Record<string, unknown>;
      expectedMirror: string;
      expectedTs: string;
    }) => string[];
  }

  it("omits GITHUB_TOKEN for raw.githubusercontent.com, filters drafts/prereleases, rejects unknown args, and detects .md/.ts drift", async () => {
    const { headersForUrl, filterStableReleases, parseSyncArgs, checkUpstreamDrift } =
      await importScript<SyncChangelogModule>("scripts/sync-agy-changelog.mjs");

    const apiHdrs = headersForUrl("https://api.github.com/repos/a/b/releases", undefined, {
      GITHUB_TOKEN: "ghs_secret",
    });
    expect(apiHdrs.Authorization).toBe("Bearer ghs_secret");
    const rawHdrs = headersForUrl(
      "https://raw.githubusercontent.com/a/b/main/CHANGELOG.md",
      "text/plain",
      { GITHUB_TOKEN: "ghs_secret" },
    );
    expect(rawHdrs.Authorization).toBeUndefined();

    const filtered = filterStableReleases([
      { tag_name: "v1.6.0-rc.1", prerelease: true, draft: false },
      { tag_name: "v1.6.0", prerelease: false, draft: true },
      { tag_name: "v1.5.26", prerelease: false, draft: false },
    ]);
    expect(filtered.map((r) => r.tag_name)).toEqual(["v1.5.26"]);

    expect(parseSyncArgs([])).toEqual({ checkOnly: false });
    expect(parseSyncArgs(["--check"])).toEqual({ checkOnly: true });
    expect(() => parseSyncArgs(["--unknown"])).toThrow(/unknown argument/i);

    const dir = tempDir("agy-e13-");
    const statePath = path.join(dir, "state.json");
    const mirrorPath = path.join(dir, "mirror.md");
    const upstreamTsPath = path.join(dir, "upstream.ts");
    const expectedState = { latestVersion: "1.5.26", changelogSha256: "abc" };
    writeFileSync(statePath, `${JSON.stringify(expectedState, null, 2)}\n`);
    writeFileSync(mirrorPath, "# stale md\n");
    writeFileSync(upstreamTsPath, 'export const UPSTREAM_AGY_VERSION = "1.5.25";\n');

    const drifts = checkUpstreamDrift({
      statePath,
      mirrorPath,
      upstreamTsPath,
      expectedState,
      expectedMirror: "# fresh md\n",
      expectedTs: 'export const UPSTREAM_AGY_VERSION = "1.5.26";\n',
    });
    expect(drifts.some((d) => d.includes("mirror.md"))).toBe(true);
    expect(drifts.some((d) => d.includes("upstream.ts"))).toBe(true);
  });
});

describe("E14: smoke-package, smoke-docker, and test-claude-mod hardening", () => {
  it("smoke-package.mjs asserts all hooks and relay script files and drains piped stderr", () => {
    const src = readFileSync(path.join(REPO_ROOT, "scripts", "smoke-package.mjs"), "utf8");
    for (const file of [
      "hooks/store.js",
      "hooks/ui/look.js",
      "hooks/ui/monitor.tsx",
      "skills/antigravity-mcp/scripts/workspace.mjs",
      "skills/antigravity-mcp/scripts/model-selection.mjs",
      "skills/antigravity-mcp/scripts/kill-tree.mjs",
      "skills/antigravity-mcp/scripts/relay-helpers.mjs",
    ]) {
      expect(src, `smoke-package.mjs must assert ${file}`).toContain(`"${file}"`);
    }
    expect(src).toMatch(/\.stderr\??\.(?:resume|on)\s*\(/);
  });

  it("smoke-docker.mjs decodes split multi-byte UTF-8 with a byte cap and cleans up container on SIGTERM", async () => {
    interface SmokeDockerModule {
      createBoundedDecoder: (maxBytes: number) => {
        write: (chunk: Buffer) => string;
        end: () => string;
        text: () => string;
      };
    }
    const { createBoundedDecoder } = await importScript<SmokeDockerModule>(
      "scripts/smoke-docker.mjs",
    );
    const emoji = Buffer.from("😀", "utf8"); // 4 bytes
    const dec = createBoundedDecoder(6);
    dec.write(emoji.subarray(0, 2));
    dec.write(emoji.subarray(2));
    dec.write(Buffer.from("ABCDEFGHIJ"));
    dec.end();
    expect(dec.text()).toBe("😀AB");

    // Signal cleanup test with fake docker CLI
    if (process.platform !== "win32") {
      const dir = tempDir("agy-e14-docker-");
      const logFile = path.join(dir, "docker.log");
      const readyFile = path.join(dir, "ready");
      const fakeDocker = path.join(dir, "docker");
      writeFileSync(
        fakeDocker,
        [
          `#!${process.execPath}`,
          "const fs = require('node:fs');",
          "const args = process.argv.slice(2);",
          `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');`,
          "if (args[0] === 'inspect') { console.log('node'); process.exit(0); }",
          "if (args[0] === 'rm') { process.exit(0); }",
          "if (args[0] === 'run') {",
          `  fs.writeFileSync(${JSON.stringify(readyFile)}, 'ready');`,
          "  setInterval(() => {}, 1000);",
          "  setTimeout(() => process.exit(1), 60_000);",
          "}",
        ].join("\n"),
      );
      chmodSync(fakeDocker, 0o755);

      const child = spawn(
        process.execPath,
        [path.join(REPO_ROOT, "scripts", "smoke-docker.mjs"), "fake-image"],
        {
          env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
          stdio: "ignore",
          detached: true,
        },
      );
      liveChildren.add(child);
      const exited = new Promise<number | null>((resolve) =>
        child.once("close", (code) => resolve(code)),
      );
      const deadline = Date.now() + 5_000;
      while (!existsSync(readyFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(existsSync(readyFile)).toBe(true);
      child.kill("SIGTERM");
      await exited;
      liveChildren.delete(child);
      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as string[]);
      expect(calls.some((args) => args[0] === "rm" && args[1] === "-f")).toBe(true);
    }
  }, 15_000);

  it.skipIf(process.platform === "win32")(
    "test-claude-mod.mjs surfaces claude stderr on failure and sets timeouts",
    () => {
      const dir = tempDir("agy-e14-mod-");
      const fakeClaude = path.join(dir, "claude");
      writeFileSync(
        fakeClaude,
        [
          `#!${process.execPath}`,
          "const args = process.argv.slice(2);",
          "if (args[0] === '--version') { console.log('claude 2.1.300'); process.exit(0); }",
          "console.error('UNIQUE_CLAUDE_VALIDATION_STDERR');",
          "process.exit(1);",
        ].join("\n"),
      );
      chmodSync(fakeClaude, 0o755);
      let stderr = "";
      let status = 0;
      try {
        execFileSync(process.execPath, [path.join(REPO_ROOT, "scripts", "test-claude-mod.mjs")], {
          env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}` },
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        });
      } catch (err) {
        const e = err as { status?: number; stderr?: string };
        status = e.status ?? 1;
        stderr = e.stderr ?? "";
      }
      expect(status).not.toBe(0);
      expect(stderr).toContain("UNIQUE_CLAUDE_VALIDATION_STDERR");
      expect(stderr).not.toContain("at genericNodeError");
      const src = readFileSync(path.join(REPO_ROOT, "scripts", "test-claude-mod.mjs"), "utf8");
      expect(src).toMatch(/timeout:\s*(?:\d|[A-Za-z_]+)/);
    },
    35_000,
  );
});

describe("E15: server.json default parity with src/config.ts", () => {
  it("documents AGY_READ_ONLY_SANDBOX as default false and guards server.json defaults", () => {
    const serverJson = JSON.parse(readFileSync(path.join(REPO_ROOT, "server.json"), "utf8")) as {
      packages: Array<{
        environmentVariables: Array<{ name: string; description: string }>;
      }>;
    };
    const entry = serverJson.packages[0]?.environmentVariables.find(
      (v) => v.name === "AGY_READ_ONLY_SANDBOX",
    );
    expect(entry?.description).toContain("default `false`");
    expect(entry?.description).not.toContain("default `true`");

    // Verify check-guards catches mismatched default in server.json
    const root = tempDir("agy-e15-");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(
      path.join(root, "src", "config.ts"),
      'export function loadConfig(env) { return { readOnlySandbox: bool("AGY_READ_ONLY_SANDBOX", env.AGY_READ_ONLY_SANDBOX, false) }; }\n',
    );
    writeFileSync(
      path.join(root, "server.json"),
      JSON.stringify({
        packages: [
          {
            environmentVariables: [
              {
                name: "AGY_READ_ONLY_SANDBOX",
                description: "Automatically pass --sandbox (default `true`)",
              },
            ],
          },
        ],
      }),
    );
    const errs = runAllGuards(root);
    expect(errs.some((e) => e.includes("AGY_READ_ONLY_SANDBOX"))).toBe(true);
  });
});

describe("E16: package.json prepare tolerates missing husky without NODE_ENV/HUSKY overrides", () => {
  it("exits 0 when husky is absent and neither NODE_ENV nor HUSKY is set", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts: { prepare: string };
    };
    const emptyDir = tempDir("agy-e16-");
    const env = { ...process.env };
    delete env.NODE_ENV;
    delete env.HUSKY;
    // Execute package.json prepare script via shell in an isolated dir with no node_modules
    expect(() =>
      execFileSync(pkg.scripts.prepare, {
        cwd: emptyDir,
        env,
        shell: true,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      }),
    ).not.toThrow();

    // Verify smoke-package.mjs does not force HUSKY=0 / NODE_ENV=production on npm ci --omit=dev
    const smokeSrc = readFileSync(path.join(REPO_ROOT, "scripts", "smoke-package.mjs"), "utf8");
    expect(smokeSrc).not.toMatch(/HUSKY:\s*"0".*NODE_ENV:\s*"production"/);
  }, 35_000);
});
