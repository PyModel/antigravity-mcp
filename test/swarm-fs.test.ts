import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fixtureGit } from "./support.js";
import { sandboxConfinement } from "../src/confine.js";
import { cacheDir } from "../src/cooldown-store.js";
import { redact } from "../src/egress.js";
import { matchesAnyDir, snapshotTree, treeChanged } from "../src/worktree.js";
import {
  createPreRunBackup,
  finalizeBackup,
  pruneBackups,
  safeBackupRelPath,
} from "../src/write-backup.js";
import {
  captureFileManifest,
  diffFileManifests,
  toRelativeTrackedPath,
} from "../src/write-tracker.js";

const temps: string[] = [];

function tempDir(prefix = "agy-swarm-fs-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of temps.splice(0)) {
    try {
      chmodSync(d, 0o700);
    } catch {
      // ignore
    }
    rmSync(d, { recursive: true, force: true });
  }
});

const CAN_SANDBOX = (() => {
  if (process.platform !== "darwin") return false;
  const probe = spawnSync(
    "/usr/bin/sandbox-exec",
    ["-p", "(version 1)(allow default)", "/usr/bin/true"],
    { stdio: "ignore", timeout: 10_000 },
  );
  if (probe.error && (probe.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    throw new Error("sandbox-exec probe timed out after 10000ms");
  }
  return probe.status === 0;
})();

const runCmd = (file: string, args: string[]) =>
  new Promise<{ code: number }>((resolve) =>
    execFile(file, args, (err) => resolve({ code: err ? ((err.code as number) ?? 1) : 0 })),
  );

function initGitRepo(prefix = "agy-d9-"): string {
  const dir = realpathSync(tempDir(prefix));
  const git = (...args: string[]) =>
    fixtureGit(dir, ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  git("init", "-q");
  writeFileSync(path.join(dir, "tracked.txt"), "initial\n");
  git("add", "tracked.txt");
  git("commit", "-qm", "init");
  return dir;
}

describe("D1: win32 case-insensitive & separator-normalized directory matching", () => {
  it("matchesAnyDir matches win32 paths regardless of drive/dir casing or slash style", () => {
    expect(
      matchesAnyDir("c:\\work\\repo\\.scratch\\a", ["C:\\work\\repo\\.scratch"], "win32"),
    ).toBe(true);
    expect(matchesAnyDir("c:\\work\\repo\\.scratch\\a", ["C:/WORK/Repo/.scratch/"], "win32")).toBe(
      true,
    );
    expect(matchesAnyDir("c:\\work\\repo\\.scratch", ["C:\\work\\repo\\.scratch\\"], "win32")).toBe(
      true,
    );
    expect(
      matchesAnyDir("c:\\work\\repo\\.scratch2\\a", ["C:\\work\\repo\\.scratch"], "win32"),
    ).toBe(false);
    expect(matchesAnyDir("C:\\work\\a", ["c:\\"], "win32")).toBe(true);
    expect(matchesAnyDir("D:\\work\\a", ["c:\\"], "win32")).toBe(false);
    expect(matchesAnyDir("\\\\server\\share\\sub\\a", ["\\\\SERVER\\Share"], "win32")).toBe(true);
    expect(matchesAnyDir("\\\\server\\share2\\a", ["\\\\SERVER\\Share"], "win32")).toBe(false);
    // Remains case-sensitive on POSIX.
    expect(matchesAnyDir("/repo/.Scratch/a", ["/repo/.scratch"], "linux")).toBe(false);
    expect(matchesAnyDir("/repo/.scratch/a", ["/repo/.scratch"], "linux")).toBe(true);
  });

  it("matchesAnyDir matches win32 paths regardless of drive/dir casing or slash style", () => {
    expect(
      matchesAnyDir("c:\\work\\repo\\.scratch\\a", ["C:\\work\\repo\\.scratch"], "win32"),
    ).toBe(true);
    expect(matchesAnyDir("c:\\work\\repo\\.scratch\\a", ["C:/WORK/Repo/.scratch"], "win32")).toBe(
      true,
    );
    expect(
      matchesAnyDir("c:\\work\\repo\\.scratch2\\a", ["C:\\work\\repo\\.scratch"], "win32"),
    ).toBe(false);
    expect(matchesAnyDir("/repo/.Scratch/a", ["/repo/.scratch"], "linux")).toBe(false);
  });

  it("snapshotTree excludes a realpath excludeDir even when given a symlinked workspace root", async () => {
    const base = realpathSync(tempDir("agy-d1-link-"));
    const realRepo = path.join(base, "real");
    const scratch = path.join(realRepo, ".scratch");
    const linkRepo = path.join(base, "link");
    mkdirSync(scratch, { recursive: true });
    symlinkSync(realRepo, linkRepo);
    writeFileSync(path.join(realRepo, "a.txt"), "hello");

    const before = await snapshotTree(linkRepo, { excludeDirs: [scratch] });
    writeFileSync(path.join(scratch, "ephemeral.tmp"), "changed");
    const after = await snapshotTree(linkRepo, { excludeDirs: [scratch] });
    expect(treeChanged(before, after)).toBe(false);
  });
});

describe("D2: ASSIGNED_SECRET redaction", () => {
  it("redacts bare keywords, JSON quoted keys, single-quoted values, and hyphenated keys", () => {
    const cases: [string, string, string][] = [
      ["API_KEY=supersecretvalue123", "API_KEY", "supersecretvalue123"],
      ["PASSWORD=mysecretpassword123", "PASSWORD", "mysecretpassword123"],
      ["TOKEN=tok_abcdef12345678", "TOKEN", "tok_abcdef12345678"],
      ["SECRET=topsecretvalue999", "SECRET", "topsecretvalue999"],
      ['{"api_key": "supersecretvalue123"}', '"api_key"', "supersecretvalue123"],
      ["{'api_key': 'supersecretvalue123'}", "'api_key'", "supersecretvalue123"],
      ["MY_API_KEY='supersecretvalue123'", "MY_API_KEY", "supersecretvalue123"],
      ["MY_SECRET='supersecretvalue123'", "MY_SECRET", "supersecretvalue123"],
      ["X-API-Key: supersecretvalue123", "X-API-Key", "supersecretvalue123"],
      [`MY_API_KEY="abc'def'ghi123"`, "MY_API_KEY", "abc'def'ghi123"],
    ];
    for (const [input, keyPart, secret] of cases) {
      const out = redact(input);
      expect(out.count, input).toBe(1);
      expect(out.text, input).toContain(keyPart);
      expect(out.text, input).not.toContain(secret);
      expect(out.text, input).toContain("[redacted]");
    }

    // Does not double-redact or mangle KNOWN_SECRETS markers.
    const knownUnquoted = redact("API_KEY=sk-abcdefghijklmnopqrstuvwxyz012345");
    expect(knownUnquoted).toEqual({ text: "API_KEY=[redacted openai key]", count: 1 });
    const knownQuoted = redact('{"api_key": "sk-abcdefghijklmnopqrstuvwxyz012345"}');
    expect(knownQuoted).toEqual({ text: '{"api_key": "[redacted openai key]"}', count: 1 });
  });

  it("redacts a whole quoted credential that contains spaces (PR #102 review)", () => {
    for (const [text, want] of [
      ['DB_PASSWORD="correct horse battery staple"', 'DB_PASSWORD="[redacted]"'],
      ["api_key: 'alpha beta gamma delta'", "api_key: '[redacted]'"],
      ['{"client_secret": "two words and more"}', '{"client_secret": "[redacted]"}'],
    ] as const) {
      expect(redact(text), text).toEqual({ text: want, count: 1 });
    }
  });

  it("does not redact ordinary prose, short values, multi-word JSON prose, or non-secret *_key names", () => {
    const safe = [
      "The password must be rotated every 90 days.",
      "Set API_KEY in your environment before running.",
      "Rotate the bearer token before it expires.",
      '{"password_hint": "remember your childhood pet"}',
      '{"api_key": "short"}',
      "primary_key='abcdef12345678'",
      'cache_key="users_list_page_1"',
      'idempotency_key="run_1234567890"',
      "function parse(input: string) { return input.trim(); }",
    ];
    for (const text of safe) {
      expect(redact(text), text).toEqual({ text, count: 0 });
    }
  });

  it("stays linear-time on adversarial hyphenated/quoted keyword runs", () => {
    const started = Date.now();
    redact("TOKEN-".repeat(40_000));
    redact('"TOKEN"'.repeat(40_000));
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("D4: finalizeBackup preserves backups beyond MAX_REPORTED_CHANGES (200)", () => {
  it("retains backups for changed and deleted files #201+ while pruning untouched files", async () => {
    const root = tempDir("agy-d4-root-");
    const cache = tempDir("agy-d4-cache-");
    for (let i = 0; i < 210; i++) {
      writeFileSync(path.join(root, `f${String(i).padStart(3, "0")}.txt`), `before-${i}`);
    }
    for (let i = 0; i < 5; i++) {
      writeFileSync(path.join(root, `untouched-${i}.txt`), `stay-${i}`);
    }

    const before = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_d4_over200", before, { XDG_CACHE_HOME: cache });
    expect(backup).toBeDefined();

    for (let i = 0; i < 205; i++) {
      writeFileSync(path.join(root, `f${String(i).padStart(3, "0")}.txt`), `after-${i}`);
    }
    for (let i = 205; i < 210; i++) {
      rmSync(path.join(root, `f${String(i).padStart(3, "0")}.txt`));
    }

    const after = await captureFileManifest([root], { previous: before });
    const summary = await diffFileManifests(before, after, { cwd: root });
    expect(summary.totalChanged).toBe(210);
    expect(summary.changedFiles).toHaveLength(200);
    expect(summary.truncated).toBe(true);

    const backupDir = await finalizeBackup(backup!, summary);
    expect(backupDir).toBeDefined();

    // Files #201-#210 (modified and deleted) MUST still be backed up.
    for (let i = 200; i < 210; i++) {
      const name = `f${String(i).padStart(3, "0")}.txt`;
      const backedUp = path.join(backupDir!, "files", name);
      expect(existsSync(backedUp), `missing backup for ${name}`).toBe(true);
      expect(readFileSync(backedUp, "utf8")).toBe(`before-${i}`);
    }
    // Untouched files MUST be pruned.
    for (let i = 0; i < 5; i++) {
      expect(existsSync(path.join(backupDir!, "files", `untouched-${i}.txt`))).toBe(false);
    }
    const manifest = JSON.parse(readFileSync(path.join(backupDir!, "manifest.json"), "utf8")) as {
      changedFiles: { path: string }[];
      backups: Record<string, string>;
    };
    expect(Object.keys(manifest.backups)).toHaveLength(210);
    expect(manifest.changedFiles).toHaveLength(210);
  }, 15_000);

  it("supports explicit allChangedPaths and preserves backups when a synthetic summary is truncated", async () => {
    const root = tempDir("agy-d4-explicit-");
    const cache = tempDir("agy-d4-explicit-cache-");
    writeFileSync(path.join(root, "a.txt"), "a1");
    writeFileSync(path.join(root, "b.txt"), "b1");
    writeFileSync(path.join(root, "c.txt"), "c1");
    const before = await captureFileManifest([root]);

    const backup1 = await createPreRunBackup("run_d4_explicit", before, { XDG_CACHE_HOME: cache });
    const dir1 = await finalizeBackup(
      backup1,
      { changedFiles: [{ path: "a.txt", status: "modified" }], totalChanged: 2, truncated: true },
      ["a.txt", "b.txt"],
    );
    expect(existsSync(path.join(dir1!, "files", "a.txt"))).toBe(true);
    expect(existsSync(path.join(dir1!, "files", "b.txt"))).toBe(true);
    expect(existsSync(path.join(dir1!, "files", "c.txt"))).toBe(false);

    // Without allChangedPaths or WeakMap entry, a truncated summary fails safe by keeping backups.
    const backup2 = await createPreRunBackup("run_d4_failsafe", before, { XDG_CACHE_HOME: cache });
    const dir2 = await finalizeBackup(backup2, {
      changedFiles: [{ path: "a.txt", status: "modified" }],
      totalChanged: 2,
      truncated: true,
    });
    expect(existsSync(path.join(dir2!, "files", "b.txt"))).toBe(true);
  });
});

describe("D5: createPreRunBackup does not follow symlinks or bypass size caps", () => {
  it("skips symlinks to external files and >16 MiB targets while backing up regular files", async () => {
    const root = tempDir("agy-d5-root-");
    const outside = tempDir("agy-d5-outside-");
    const cache = tempDir("agy-d5-cache-");

    const reg = path.join(root, "regular.txt");
    const secretOutside = path.join(outside, "secret.txt");
    const hugeOutside = path.join(outside, "huge.bin");
    writeFileSync(reg, "workspace-data");
    writeFileSync(secretOutside, "EXTERNAL_SECRET_DATA");
    writeFileSync(hugeOutside, "");
    truncateSync(hugeOutside, 17 * 1024 * 1024);

    symlinkSync(secretOutside, path.join(root, "ext-link.txt"));
    symlinkSync(hugeOutside, path.join(root, "huge-link.bin"));

    const before = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_d5_symlink", before, { XDG_CACHE_HOME: cache });
    expect(backup).toBeDefined();

    expect(backup!.copied.has("regular.txt")).toBe(true);
    expect(backup!.copied.has("ext-link.txt")).toBe(false);
    expect(backup!.copied.has("huge-link.bin")).toBe(false);
    expect(existsSync(path.join(backup!.dir, "files", "ext-link.txt"))).toBe(false);
    expect(existsSync(path.join(backup!.dir, "files", "huge-link.bin"))).toBe(false);
    expect(readFileSync(path.join(backup!.dir, "files", "regular.txt"), "utf8")).toBe(
      "workspace-data",
    );
  });

  it("sanitizes Windows drives, UNC paths, leading ..\\, and interior .. segments in safeBackupRelPath", () => {
    expect(safeBackupRelPath("D:\\other\\file.txt", path.win32)).toBe("_drive_D_/other/file.txt");
    expect(safeBackupRelPath("\\\\server\\share\\file.txt", path.win32)).toBe(
      "_unc_/server/share/file.txt",
    );
    expect(safeBackupRelPath("..\\..\\outside\\file.txt", path.win32)).toBe(
      "_outside_/outside/file.txt",
    );
    expect(safeBackupRelPath("D:\\a\\..\\..\\escape.txt", path.win32)).not.toContain("/../");
    expect(safeBackupRelPath("..", path.win32)).not.toBe("..");
  });
});

describe("D7: write-tracker treats ..foo files as inside primaryRoot", () => {
  it("keeps relative path for a file named ..foo inside the root", async () => {
    const root = tempDir("agy-d7-");
    const dotdotFile = path.join(root, "..foo");
    writeFileSync(dotdotFile, "hello");

    const manifest = await captureFileManifest([root]);
    const entry = manifest.files.get(path.resolve(dotdotFile));
    expect(entry).toBeDefined();
    expect(entry!.relPath).toBe("..foo");
  });

  it("handles ..foo, parent traversal, and Windows cross-drive paths via path.win32 and path.posix", () => {
    expect(toRelativeTrackedPath("C:\\repo", "C:\\repo\\..foo", path.win32)).toBe("..foo");
    expect(toRelativeTrackedPath("C:\\repo", "c:\\repo\\sub\\..bar", path.win32)).toBe(
      "sub\\..bar",
    );
    expect(toRelativeTrackedPath("C:\\repo", "C:\\other\\x", path.win32)).toBe("C:\\other\\x");
    expect(toRelativeTrackedPath("C:\\repo", "D:\\repo\\x", path.win32)).toBe("D:\\repo\\x");
    expect(toRelativeTrackedPath("/repo", "/repo/..foo", path.posix)).toBe("..foo");
    expect(toRelativeTrackedPath("/repo", "/other/x", path.posix)).toBe("/other/x");
  });
});

describe("D8: macOS wrapWrite profile mirrors wrap() stateDirs carve-outs and ancestor unlink denials", () => {
  it("emits ANCESTOR_* unlink denials and CARVE_* state carve-outs after DENY_ROOT_*", () => {
    const home = "/Users/alice";
    const state = "/Users/alice/.gemini";
    const allowed = "/Users/alice/notes.md";
    const conf = sandboxConfinement([state], { writableDirs: [state, "/tmp"] });
    const wrapped = conf.wrapWrite!("agy", ["-p", "hi"], {
      scope: "paths",
      denyRoots: [home],
      allowedDirs: [],
      allowedFiles: [allowed],
    });
    const profile = wrapped.args[wrapped.args.indexOf("-p") + 1]!;
    const baseIdx = profile.indexOf('(allow file-write* (subpath (param "BASE_WRITABLE_0")))');
    const denyIdx = profile.indexOf('(deny file-write* (subpath (param "DENY_ROOT_0")))');
    const ancestorIdx = profile.indexOf('(deny file-write-unlink (literal (param "ANCESTOR_0")))');
    const carveIdx = profile.indexOf('(allow file-write* (subpath (param "CARVE_0")))');
    const allowIdx = profile.indexOf('(allow file-write* (literal (param "ALLOW_FILE_0")))');

    expect(baseIdx).toBeGreaterThan(-1);
    expect(denyIdx).toBeGreaterThan(baseIdx);
    expect(ancestorIdx).toBeGreaterThan(denyIdx);
    expect(carveIdx).toBeGreaterThan(ancestorIdx);
    expect(allowIdx).toBeGreaterThan(carveIdx);
    expect(wrapped.args).toContain("ANCESTOR_0=/Users");
    expect(wrapped.args).toContain(`CARVE_0=${state}`);
  });

  it("denies ancestor renames under /tmp for scope=paths and omits DENY/ANCESTOR/CARVE for scope=workspace", () => {
    const state = "/Users/alice/.gemini";
    const conf = sandboxConfinement([state], { writableDirs: [state, "/tmp"] });

    const pathsWrapped = conf.wrapWrite!("agy", [], {
      scope: "paths",
      denyRoots: ["/tmp/parent/repo"],
      allowedDirs: ["/tmp/parent/repo/src"],
      allowedFiles: [],
    });
    const pathsProfile = pathsWrapped.args[pathsWrapped.args.indexOf("-p") + 1]!;
    expect(pathsProfile).toContain('(deny file-write-unlink (literal (param "ANCESTOR_0")))');
    expect(pathsProfile).not.toContain("CARVE_0");
    expect(pathsWrapped.args.some((a) => /^ANCESTOR_\d+=\/tmp\/parent$/.test(a))).toBe(true);
    expect(pathsWrapped.args.some((a) => /^ANCESTOR_\d+=\/tmp$/.test(a))).toBe(true);

    const wsWrapped = conf.wrapWrite!("agy", [], {
      scope: "workspace",
      allowedDirs: ["/tmp/parent/repo"],
      allowedFiles: [],
    });
    const wsProfile = wsWrapped.args[wsWrapped.args.indexOf("-p") + 1]!;
    expect(wsProfile).not.toContain("DENY_ROOT_");
    expect(wsProfile).not.toContain("ANCESTOR_");
    expect(wsProfile).not.toContain("CARVE_");
  });

  it.runIf(CAN_SANDBOX)(
    "real macOS sandbox keeps stateDir writable inside denyRoot and blocks ancestor renames under /tmp",
    async () => {
      const base = realpathSync(tempDir("agy-d8-real-"));
      const parent = path.join(base, "parent");
      const root = path.join(parent, "repo");
      const state = path.join(root, ".gemini");
      const allowed = path.join(root, "spec.md");
      const other = path.join(root, "other.md");
      mkdirSync(state, { recursive: true });
      writeFileSync(allowed, "v1");
      writeFileSync(other, "keep");

      const conf = sandboxConfinement([state], { writableDirs: [state, base, tmpdir(), "/tmp"] });
      const script = [
        `echo ok > "${state}/state.db"`,
        `echo v2 > "${allowed}"`,
        `echo bad > "${other}" 2>/dev/null || true`,
        `mv "${parent}" "${base}/moved" 2>/dev/null && echo escaped > "${base}/moved/repo/escaped" || true`,
      ].join("; ");
      const cmd = conf.wrapWrite!("/bin/sh", ["-c", script], {
        scope: "paths",
        denyRoots: [root],
        allowedDirs: [],
        allowedFiles: [allowed],
      });
      await runCmd(cmd.file, cmd.args);

      expect(existsSync(path.join(state, "state.db"))).toBe(true);
      expect(readFileSync(allowed, "utf8").trim()).toBe("v2");
      expect(readFileSync(other, "utf8")).toBe("keep");
      expect(existsSync(path.join(base, "moved"))).toBe(false);
    },
  );
});

describe("D9: gitSnapshot handles dangling symlinks, FIFOs, and quoted filenames without falling back to scan", () => {
  it("keeps method=git and detects edits with dangling symlinks, quoted names, and UTF-8 names", async () => {
    const dir = initGitRepo("agy-d9-edge-");
    const dangling = path.join(dir, "dangling");
    const quoted = path.join(dir, '"quoted".txt');
    const utf8 = path.join(dir, "café.txt");
    symlinkSync("/nonexistent/target-a", dangling);
    writeFileSync(quoted, "v1");
    writeFileSync(utf8, "v1");

    const before = await snapshotTree(dir);
    expect(before.method).toBe("git");

    // Same-length symlink retargeting is detected.
    rmSync(dangling);
    symlinkSync("/nonexistent/target-b", dangling);
    const afterLink = await snapshotTree(dir);
    expect(afterLink.method).toBe("git");
    expect(treeChanged(before, afterLink)).toBe(true);

    // Editing quoted and UTF-8 files is detected.
    writeFileSync(quoted, "v2-longer");
    const afterQuoted = await snapshotTree(dir);
    expect(afterQuoted.method).toBe("git");
    expect(treeChanged(afterLink, afterQuoted)).toBe(true);

    writeFileSync(utf8, "v2");
    const afterUtf8 = await snapshotTree(dir);
    expect(afterUtf8.method).toBe("git");
    expect(treeChanged(afterQuoted, afterUtf8)).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "does not hang on an untracked symlink pointing to a FIFO",
    async () => {
      const dir = initGitRepo("agy-d9-fifo-");
      const fifo = path.join(dir, "pipe");
      execFileSync("mkfifo", [fifo], { stdio: "ignore", timeout: 10_000 });
      symlinkSync(fifo, path.join(dir, "link-to-fifo"));

      const started = Date.now();
      const snap = await snapshotTree(dir);
      expect(snap.method).toBe("git");
      expect(Date.now() - started).toBeLessThan(3_000);
    },
    15_000,
  );
});

describe("D10: createPreRunBackup degrades cleanly on read-only cache and prunes old backups", () => {
  it("returns undefined instead of throwing when the backup cache directory cannot be created", async () => {
    const root = tempDir("agy-d10-root-");
    const cache = tempDir("agy-d10-cache-");
    const env = { XDG_CACHE_HOME: cache };
    writeFileSync(path.join(root, "a.txt"), "hello");
    // A regular file at `<cache>/backups` blocks mkdir even under root.
    mkdirSync(cacheDir(env), { recursive: true });
    writeFileSync(path.join(cacheDir(env), "backups"), "blocker");

    const before = await captureFileManifest([root]);
    const handle = await createPreRunBackup("run_d10_ro", before, env);
    expect(handle).toBeUndefined();
    expect(await finalizeBackup(handle, { changedFiles: [], totalChanged: 0 })).toBeUndefined();
  });

  it("prunes excess old backups under <cache>/backups/ on backup creation", async () => {
    const root = tempDir("agy-d10-prune-root-");
    const cache = tempDir("agy-d10-prune-cache-");
    const env = { XDG_CACHE_HOME: cache };
    writeFileSync(path.join(root, "a.txt"), "hello");
    const backupsRoot = path.join(cacheDir(env), "backups");
    mkdirSync(backupsRoot, { recursive: true });

    // Seed 60 old backup directories (older than default retention / above default cap).
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (let i = 0; i < 60; i++) {
      const oldDir = path.join(backupsRoot, `run_old_${String(i).padStart(3, "0")}`);
      mkdirSync(oldDir);
      utimesSync(oldDir, oldTime, oldTime);
    }

    const before = await captureFileManifest([root]);
    const handle = await createPreRunBackup("run_d10_fresh", before, env);
    expect(handle).toBeDefined();
    const remaining = readdirSync(backupsRoot);
    expect(remaining).toContain("run_d10_fresh");
    expect(remaining.length).toBeLessThanOrEqual(50);
    // Every 10-day-old backup should be pruned by age retention too.
    expect(remaining).toEqual(["run_d10_fresh"]);
  });

  it("enforces maxBackups count cap for recent backups while keeping the newest and protected run", async () => {
    const backupsRoot = tempDir("agy-d10-cap-");
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      const d = path.join(backupsRoot, `run_recent_${i}`);
      mkdirSync(d);
      writeFileSync(path.join(d, "manifest.json"), "{}");
      const t = new Date(now - (5 - i) * 1_000);
      utimesSync(d, t, t);
    }
    const protectedDir = path.join(backupsRoot, "run_active");
    mkdirSync(protectedDir);
    const oldT = new Date(now - 60_000);
    utimesSync(protectedDir, oldT, oldT);

    const pruned = await pruneBackups(backupsRoot, {
      maxBackups: 3,
      retentionMs: 24 * 60 * 60 * 1000,
      now,
      keepNames: new Set(["run_active"]),
    });
    expect(pruned).toBe(3);
    expect(readdirSync(backupsRoot).sort()).toEqual(["run_active", "run_recent_3", "run_recent_4"]);
  });

  it("never cuts another run's unfinalized backup by count, and reports no deleted dir (PR #102 review)", async () => {
    const backupsRoot = tempDir("agy-m13-");
    const now = Date.now();
    const active = path.join(backupsRoot, "run_other_active");
    mkdirSync(active);
    const oldT = new Date(now - 60_000);
    utimesSync(active, oldT, oldT);
    for (let i = 0; i < 4; i++) {
      const d = path.join(backupsRoot, `run_done_${i}`);
      mkdirSync(d);
      writeFileSync(path.join(d, "manifest.json"), "{}");
      const t = new Date(now - (4 - i) * 1_000);
      utimesSync(d, t, t);
    }
    await pruneBackups(backupsRoot, { maxBackups: 2, retentionMs: 24 * 60 * 60 * 1000, now });
    expect(readdirSync(backupsRoot).sort()).toEqual([
      "run_done_2",
      "run_done_3",
      "run_other_active",
    ]);

    rmSync(active, { recursive: true, force: true });
    const dir = await finalizeBackup(
      { dir: active, copied: new Map() },
      { changedFiles: [{ path: "a.txt", status: "modified" }], totalChanged: 1 },
    );
    expect(dir).toBeUndefined();
  });
});

describe("D11: git probe timers are unref()'d", () => {
  it("unrefs timers created by hashGitDigest and hashContentsDigest", async () => {
    const dir = initGitRepo("agy-d11-");
    writeFileSync(path.join(dir, "untracked.txt"), "content");

    const origSetTimeout = globalThis.setTimeout;
    const captured: ReturnType<typeof setTimeout>[] = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      ...args: Parameters<typeof setTimeout>
    ) => {
      const t = origSetTimeout(...args);
      captured.push(t);
      return t;
    }) as typeof setTimeout);

    const snap = await snapshotTree(dir);
    expect(snap.method).toBe("git");
    // status + diff (hashGitDigest x2) + untracked (hashContentsDigest x1)
    expect(captured.length).toBeGreaterThanOrEqual(3);
    for (const t of captured) {
      expect(t.hasRef()).toBe(false);
    }
  });
});
