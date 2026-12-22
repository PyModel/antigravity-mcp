import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeCommand } from "../src/cli-update.js";
import { InvalidRequestError } from "../src/failure.js";
import { runAgy } from "../src/runner.js";
import {
  MAX_WINDOWS_COMMAND_LINE_CHARS,
  MAX_WINDOWS_PROMPT_CHARS,
  sweepStaleLogs,
  windowsCommandLineLength,
  windowsQuotedArgLength,
} from "../src/runner-args.js";
import { gitExclusions, matchesAnyDir, snapshotTree, treeChanged } from "../src/worktree.js";
import {
  createPreRunBackup,
  finalizeBackup,
  isBackupDestContained,
  resolveBackupDest,
  safeBackupRelPath,
} from "../src/write-backup.js";
import { captureFileManifest, diffFileManifests, type FileManifest } from "../src/write-tracker.js";
import { fakeAgy, FAST_TIMING, fixtureGit, fullCaps, testConfig } from "./support.js";

const temps: string[] = [];

function tempDir(prefix = "agy-coderabbit-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function initGitRepo(prefix = "agy-h3-git-"): string {
  const dir = realpathSync(tempDir(prefix));
  const git = (...args: string[]) =>
    fixtureGit(dir, ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  writeFileSync(path.join(dir, "tracked.txt"), "initial\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "init");
  return dir;
}

function makeFakeSpawnChild(pid: number): ChildProcess & {
  stdout: PassThrough;
  stderr: PassThrough;
  killMock: ReturnType<typeof vi.fn>;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const killMock = vi.fn(() => true);
  return Object.assign(emitter, {
    pid,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killed: false,
    stdout,
    stderr,
    kill: killMock,
    killMock,
  }) as unknown as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    killMock: ReturnType<typeof vi.fn>;
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of temps.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("H1: Windows serialized command-line length validation", () => {
  it("computes exact libuv quote_cmd_arg serialized lengths", () => {
    expect(windowsQuotedArgLength("")).toBe(2); // ""
    expect(windowsQuotedArgLength("hello\\world")).toBe(11); // unquoted
    expect(windowsQuotedArgLength("hello\\\\world")).toBe(12); // unquoted
    expect(windowsQuotedArgLength("a b")).toBe(5); // "a b"
    expect(windowsQuotedArgLength("a\tb")).toBe(5); // "a\tb"
    expect(windowsQuotedArgLength('hello"world')).toBe(14); // "hello\"world"
    expect(windowsQuotedArgLength('hello""world')).toBe(16); // "hello\"\"world"
    expect(windowsQuotedArgLength('hello\\"world')).toBe(16); // "hello\\\"world"
    expect(windowsQuotedArgLength('hello\\\\"world')).toBe(18); // "hello\\\\\"world"
    expect(windowsQuotedArgLength("hello world\\")).toBe(15); // "hello world\\"
    expect(windowsQuotedArgLength('a\\b "c')).toBe(9); // "a\b \"c"

    // Executable path + space-separated quoted args.
    expect(
      windowsCommandLineLength("C:\\Program Files\\agy.exe", ["--print-timeout", "60s", 'a"b']),
    ).toBe(
      windowsQuotedArgLength("C:\\Program Files\\agy.exe") +
        1 +
        "--print-timeout".length +
        1 +
        "60s".length +
        1 +
        windowsQuotedArgLength('a"b'),
    );
    expect(MAX_WINDOWS_COMMAND_LINE_CHARS).toBeLessThan(32_767);
    expect(MAX_WINDOWS_COMMAND_LINE_CHARS).toBeGreaterThan(32_000);
  });

  it("rejects a quote/backslash-heavy prompt that passes raw length but exceeds serialized Win32 limit, while accepting a 10 KB prompt", async () => {
    // 18,000 chars <= MAX_WINDOWS_PROMPT_CHARS (24,576), but every `\"` expands to `\\\"` (~36,000+ chars).
    const quoteHeavy = '\\"'.repeat(9_000);
    expect(quoteHeavy.length).toBeLessThanOrEqual(MAX_WINDOWS_PROMPT_CHARS);

    const agyBlocked = fakeAgy({ answer: "ok" });
    const spawnSpy = vi.fn(agyBlocked.spawn);
    const err = await runAgy(
      { prompt: quoteHeavy, cwd: "/repo", timeoutSec: 60 },
      testConfig,
      fullCaps,
      {
        spawn: spawnSpy,
        timing: FAST_TIMING,
        platform: "win32",
      },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(InvalidRequestError);
    expect((err as Error).message).toMatch(/Windows limits command lines/i);
    expect((err as Error).message).not.toContain('\\"');
    expect(spawnSpy).not.toHaveBeenCalled();

    // Same quote-heavy prompt passes on POSIX.
    const agyPosix = fakeAgy({ answer: "posix-ok" });
    const posixRes = await runAgy(
      { prompt: quoteHeavy, cwd: "/repo", timeoutSec: 60 },
      testConfig,
      fullCaps,
      {
        spawn: agyPosix.spawn,
        timing: FAST_TIMING,
        platform: "linux",
      },
    );
    expect(posixRes.output).toBe("posix-ok");

    // An ordinary ~10 KB prompt is accepted under win32.
    const ordinary = "review this module carefully. ".repeat(350);
    expect(ordinary.length).toBeGreaterThanOrEqual(10_000);
    const agyOk = fakeAgy({ answer: "accepted" });
    const res = await runAgy(
      { prompt: ordinary, cwd: "/repo", timeoutSec: 60 },
      testConfig,
      fullCaps,
      {
        spawn: agyOk.spawn,
        timing: FAST_TIMING,
        platform: "win32",
      },
    );
    expect(res.output).toBe("accepted");

    // Non-prompt argv entries (e.g. many --add-dir roots) also count toward the serialized cap.
    // 400 roots add ~19k characters, so the total clears the cap whatever the host's log path length.
    const manyDirs = Array.from(
      { length: 400 },
      (_, i) => `C:\\Program Files\\workspace-${i}\\sub`,
    );
    const agyDirs = fakeAgy({ answer: "never" });
    const dirsSpawn = vi.fn(agyDirs.spawn);
    await expect(
      runAgy(
        { prompt: "a".repeat(23_000), cwd: "C:\\repo", dirs: manyDirs, timeoutSec: 60 },
        testConfig,
        fullCaps,
        { spawn: dirsSpawn, timing: FAST_TIMING, platform: "win32" },
      ),
    ).rejects.toThrow(InvalidRequestError);
    expect(dirsSpawn).not.toHaveBeenCalled();
  });
});

describe("H2: sweepStaleLogs requires established current-user ownership", () => {
  const fixture = (prefix: string) => {
    const dir = tempDir(prefix);
    const exited = spawnSync(process.execPath, ["-e", ""], {
      stdio: "ignore",
      timeout: 10_000,
      windowsHide: true,
    }).pid;
    const dead = path.join(dir, `antigravity-mcp-${exited}-abc`);
    const mine = path.join(dir, `antigravity-mcp-${process.pid}-def`);
    mkdirSync(dead);
    mkdirSync(mine);
    writeFileSync(path.join(dead, "run.log"), "prompt");
    return { dir, dead, mine };
  };

  it("skips deletion when getUid is explicitly null", () => {
    const { dir, dead, mine } = fixture("agy-h2-null-");
    // Explicit null ("no UID provider") must skip deletion rather than falling back to default or deleting blindly.
    sweepStaleLogs(dir, null);
    expect(existsSync(dead)).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([path.basename(dead), path.basename(mine)].sort());
  });

  it.skipIf(typeof process.getuid !== "function")(
    "skips deletion on a mismatched uid and deletes stale entries when uid matches",
    () => {
      const { dir, dead, mine } = fixture("agy-h2-sweep-");
      // Mismatched UID must also skip deletion.
      const myUid = process.getuid!();
      sweepStaleLogs(dir, () => myUid + 1);
      expect(existsSync(dead)).toBe(true);

      // Matching UID deletes the stale entry while preserving live pid entry.
      sweepStaleLogs(dir, () => myUid);
      expect(existsSync(dead)).toBe(false);
      expect(readdirSync(dir)).toEqual([path.basename(mine)]);
    },
  );
});

describe("H3: worktree native-only separator trimming preserves POSIX trailing backslashes", () => {
  it("preserves literal trailing backslashes on POSIX in matchesAnyDir and git hashListed", async () => {
    expect(matchesAnyDir("/repo/dir\\", ["/repo/dir"], "linux")).toBe(false);
    expect(matchesAnyDir("/repo/dir\\", ["/repo/dir"], "darwin")).toBe(false);
    expect(matchesAnyDir("/repo/dir\\", ["/repo/dir\\"], "darwin")).toBe(true);
    expect(matchesAnyDir("/repo/dir\\/", ["/repo/dir\\"], "linux")).toBe(true);
    expect(matchesAnyDir("/repo/dir\\/", ["/repo/dir"], "darwin")).toBe(false);
    expect(matchesAnyDir("/repo/dir/", ["/repo/dir"], "linux")).toBe(true);
    expect(matchesAnyDir("C:\\repo\\dir\\", ["C:\\repo\\dir"], "win32")).toBe(true);
    expect(matchesAnyDir("C:/repo/dir/", ["C:\\repo\\dir"], "win32")).toBe(true);

    if (process.platform === "win32") return;
    const repo = initGitRepo("agy-h3-bs-");
    writeFileSync(path.join(repo, ".gitignore"), "scratch*\n");
    const excluded = path.join(repo, "scratch");
    const literalBs = path.join(repo, "scratch\\");
    mkdirSync(excluded);
    writeFileSync(literalBs, "v1");

    const before = await snapshotTree(repo, { excludeDirs: [excluded] });
    expect(before.method).toBe("git");
    writeFileSync(literalBs, "v2-modified-content");
    const after = await snapshotTree(repo, { excludeDirs: [excluded] });
    expect(after.method).toBe("git");
    expect(treeChanged(before, after)).toBe(true);
  });
});

describe("H4: gitExclusions converts backslashes only on Windows", () => {
  it("keeps literal backslashes distinct from forward slashes under POSIX path API", () => {
    expect(gitExclusions("/repo", ["/repo/a\\b", "/repo/a/b"], path.posix)).toEqual([
      "--",
      ".",
      ":(exclude,top,literal)a\\b",
      ":(exclude,top,literal)a/b",
    ]);
    expect(gitExclusions("C:\\repo", ["C:\\repo\\a\\b"], path.win32)).toEqual([
      "--",
      ".",
      ":(exclude,top,literal)a/b",
    ]);
  });
});

describe("H5: write-tracker native separator handling and backup containment", () => {
  it("preserves literal backslashes in POSIX filenames and rejects escaping backup destinations", async () => {
    expect(safeBackupRelPath("foo\\bar.txt", path.posix)).toBe("foo\\bar.txt");
    expect(isBackupDestContained("/cache/files", "/cache/files/a.txt", path.posix)).toBe(true);
    expect(isBackupDestContained("/cache/files", "/cache/files/foo\\bar.txt", path.posix)).toBe(
      true,
    );
    expect(isBackupDestContained("/cache/files", "/cache/files", path.posix)).toBe(false);
    expect(isBackupDestContained("/cache/files", "/cache/files/../escape.txt", path.posix)).toBe(
      false,
    );
    expect(isBackupDestContained("/cache/files", "/cache/files2/a.txt", path.posix)).toBe(false);
    expect(
      isBackupDestContained("C:\\cache\\files", "C:\\cache\\files\\..\\evil.txt", path.win32),
    ).toBe(false);
    expect(isBackupDestContained("C:\\cache\\files", "D:\\evil.txt", path.win32)).toBe(false);
    expect(resolveBackupDest("/cache/files", ".", path.posix)).toBeUndefined();
    expect(resolveBackupDest("/cache/files", "", path.posix)).toBeUndefined();
    expect(resolveBackupDest("/cache/files", "/", path.posix)).toBeUndefined();
    expect(resolveBackupDest("/cache/files", "a\0b", path.posix)).toBeUndefined();
    expect(resolveBackupDest("C:\\cache\\files", "D:..\\..\\escape.txt", path.win32)).toBe(
      "C:\\cache\\files\\_drive_rel_D_\\_up_\\_up_\\escape.txt",
    );

    if (process.platform === "win32") return;
    const root = tempDir("agy-h5-root-");
    const cache = tempDir("agy-h5-cache-");
    const bsFile = path.join(root, "foo\\bar.txt");
    mkdirSync(path.join(root, "foo"));
    const nestedFile = path.join(root, "foo", "bar.txt");
    writeFileSync(bsFile, "literal-backslash");
    writeFileSync(nestedFile, "nested-subdir");

    const manifest = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_h5_bs", manifest, { XDG_CACHE_HOME: cache });
    expect(backup).toBeDefined();

    const expectedBsDest = path.join(backup!.dir, "files", "foo\\bar.txt");
    const expectedNestedDest = path.join(backup!.dir, "files", "foo", "bar.txt");
    expect(backup!.copied.get("foo\\bar.txt")).toBe(expectedBsDest);
    expect(backup!.copied.get("foo/bar.txt")).toBe(expectedNestedDest);
    expect(readFileSync(expectedBsDest, "utf8")).toBe("literal-backslash");
    expect(readFileSync(expectedNestedDest, "utf8")).toBe("nested-subdir");

    // Crafted manifest entries trying to target the files root itself or NUL are skipped before mkdir/open.
    const craftedSource = path.join(root, "crafted.txt");
    writeFileSync(craftedSource, "crafted");
    const craftedManifest: FileManifest = {
      roots: [root],
      files: new Map([
        [
          `${craftedSource}#dot`,
          {
            absPath: craftedSource,
            relPath: ".",
            mode: 0o100644,
            size: 7,
            mtimeMs: Date.now(),
            ctimeMs: Date.now(),
            ino: 1,
            sha256: "abc",
          },
        ],
        [
          `${craftedSource}#root`,
          {
            absPath: craftedSource,
            relPath: "/",
            mode: 0o100644,
            size: 7,
            mtimeMs: Date.now(),
            ctimeMs: Date.now(),
            ino: 2,
            sha256: "def",
          },
        ],
      ]),
    };
    const craftedBackup = await createPreRunBackup("run_h5_escape", craftedManifest, {
      XDG_CACHE_HOME: cache,
    });
    expect(craftedBackup).toBeDefined();
    expect(craftedBackup!.copied.size).toBe(0);
    expect(existsSync(path.join(craftedBackup!.dir, "files"))).toBe(false);
  });
});

describe("H6: write-tracker disjoint backup namespaces for repo-relative vs absolute targets", () => {
  it("maps repo-relative _drive_C_/x and absolute C:\\x to different destinations and preserves distinct keys through finalizeBackup", async () => {
    const relWin = safeBackupRelPath("_drive_C_/x", path.win32);
    const relWinBs = safeBackupRelPath("_drive_C_\\x", path.win32);
    const relWinDot = safeBackupRelPath("./_drive_C_/x", path.win32);
    const relWinLower = safeBackupRelPath("_drive_c_/x", path.win32);
    const absWin = safeBackupRelPath("C:\\x", path.win32);
    expect(relWin).not.toBe(absWin);
    expect(relWinBs).not.toBe(absWin);
    expect(relWinDot).not.toBe(absWin);
    expect(relWinLower.toLowerCase()).not.toBe(absWin.toLowerCase());
    expect(resolveBackupDest("C:\\cache\\files", "_drive_C_\\x", path.win32)).not.toBe(
      resolveBackupDest("C:\\cache\\files", "C:\\x", path.win32),
    );

    // All reserved top-level namespaces stay disjoint from repo-relative files of the same name.
    expect(safeBackupRelPath("_unc_/srv/share/x", path.win32)).not.toBe(
      safeBackupRelPath("\\\\srv\\share\\x", path.win32),
    );
    expect(safeBackupRelPath("_abs_/etc/hosts", path.posix)).not.toBe(
      safeBackupRelPath("/etc/hosts", path.posix),
    );
    expect(safeBackupRelPath("_outside_/x", path.posix)).not.toBe(
      safeBackupRelPath("../x", path.posix),
    );
    expect(safeBackupRelPath("_rel_/_drive_C_/x", path.win32)).not.toBe(relWin);

    if (process.platform === "win32") return;
    const root = realpathSync(tempDir("agy-h6-root-"));
    const outside = realpathSync(tempDir("agy-h6-out-"));
    const cache = tempDir("agy-h6-cache-");
    const outsideFile = path.join(outside, "target.txt");
    writeFileSync(outsideFile, "outside-v1");

    // Repo-relative file literally named `_abs_/<outsideFile without leading />`.
    const collidingRepoRel = path.join("_abs_", outsideFile.slice(1));
    const collidingRepoAbs = path.join(root, collidingRepoRel);
    mkdirSync(path.dirname(collidingRepoAbs), { recursive: true });
    writeFileSync(collidingRepoAbs, "repo-v1");

    const before = await captureFileManifest([root], { includePaths: [outsideFile] });
    const backup = await createPreRunBackup("run_h6_disjoint", before, { XDG_CACHE_HOME: cache });
    expect(backup).toBeDefined();

    const repoDest = backup!.copied.get(collidingRepoRel);
    const outDest = backup!.copied.get(outsideFile);
    expect(repoDest).toBeDefined();
    expect(outDest).toBeDefined();
    expect(repoDest).not.toBe(outDest);
    expect(readFileSync(repoDest!, "utf8")).toBe("repo-v1");
    expect(readFileSync(outDest!, "utf8")).toBe("outside-v1");

    // Modify only outsideFile; finalizeBackup must prune repo copy without touching outsideFile's backup.
    writeFileSync(outsideFile, "outside-v2");
    const after = await captureFileManifest([root], { includePaths: [outsideFile] });
    const summary = await diffFileManifests(before, after, { cwd: root });
    const finalizedDir = await finalizeBackup(backup, summary);
    expect(finalizedDir).toBeDefined();
    expect(existsSync(outDest!)).toBe(true);
    expect(readFileSync(outDest!, "utf8")).toBe("outside-v1");
    expect(existsSync(repoDest!)).toBe(false);

    const manifestJson = JSON.parse(
      readFileSync(path.join(finalizedDir!, "manifest.json"), "utf8"),
    ) as { backups: Record<string, string> };
    expect(manifestJson.backups).toEqual({ [outsideFile]: outDest });
  });
});

describe("H8: cli-update cmd.exe fallback kills the full process tree on timeout", () => {
  it("issues taskkill /T /F and rejects promptly on timeout without waiting for the child to close", async () => {
    const child = makeFakeSpawnChild(7777);
    const spawnFn = vi.fn(() => child) as unknown as typeof import("node:child_process").spawn;
    const runTaskkill = vi.fn(() => 0);

    const started = Date.now();
    const err = await executeCommand(
      "npm.cmd",
      ["install", "-g", "@pymodel/antigravity-mcp@2.2.0"],
      { env: { SystemRoot: "D:\\Windows" }, timeoutMs: 30 },
      {
        platform: "win32",
        execPath: "C:\\nvm\\node.exe",
        exists: () => false,
        spawnFn,
        runTaskkill,
      },
    ).catch((e: unknown) => e);
    const elapsed = Date.now() - started;

    expect(err).toBeInstanceOf(Error);
    expect((err as NodeJS.ErrnoException).code).toBe("ETIMEDOUT");
    expect(elapsed).toBeLessThan(1_000);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    expect(spawnFn).toHaveBeenCalledWith(
      "D:\\Windows\\System32\\cmd.exe",
      expect.arrayContaining(["/d", "/v:off", "/s", "/c"]),
      expect.objectContaining({ windowsHide: true, windowsVerbatimArguments: true }),
    );
    expect(runTaskkill).toHaveBeenCalledTimes(1);
    expect(runTaskkill).toHaveBeenCalledWith("D:\\Windows\\System32\\taskkill.exe", [
      "/PID",
      "7777",
      "/T",
      "/F",
    ]);
  });

  it("keeps cmd.exe fallback success byte-identical and preserves direct adjacent npm-cli.js execution", async () => {
    const child = makeFakeSpawnChild(7778);
    const spawnFn = vi.fn(() => {
      queueMicrotask(() => {
        child.stdout.write("line1\r\nline2\n");
        child.stderr.write("warn\n");
        child.stdout.end();
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    const runTaskkill = vi.fn(() => 0);

    const fallbackRes = await executeCommand(
      "npm.cmd",
      ["prefix", "-g"],
      { env: { SystemRoot: "C:\\Windows" }, timeoutMs: 5_000 },
      {
        platform: "win32",
        execPath: "C:\\nvm\\node.exe",
        exists: () => false,
        spawnFn,
        runTaskkill,
      },
    );
    expect(fallbackRes).toEqual({ stdout: "line1\r\nline2\n", stderr: "warn\n" });
    expect(runTaskkill).not.toHaveBeenCalled();

    // Direct adjacent npm-cli.js branch stays on execFile (does not use spawnFn).
    const execFileFn = vi.fn(
      (
        _file: string,
        _args: readonly string[],
        _opts: unknown,
        cb: (err: Error | null, stdout: string, stderr: string) => void,
      ) => {
        cb(null, "C:\\Program Files\\nodejs\r\n", "");
      },
    ) as unknown as typeof import("node:child_process").execFile;
    const unusedSpawn = vi.fn() as unknown as typeof import("node:child_process").spawn;

    const directRes = await executeCommand(
      "npm.cmd",
      ["prefix", "-g"],
      { timeoutMs: 5_000 },
      {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        execFileFn,
        spawnFn: unusedSpawn,
      },
    );
    expect(directRes).toEqual({ stdout: "C:\\Program Files\\nodejs\r\n", stderr: "" });
    expect(execFileFn).toHaveBeenCalledWith(
      "C:\\Program Files\\nodejs\\node.exe",
      ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "prefix", "-g"],
      expect.objectContaining({ encoding: "utf8", windowsHide: true }),
      expect.any(Function),
    );
    expect(unusedSpawn).not.toHaveBeenCalled();
  });
});
