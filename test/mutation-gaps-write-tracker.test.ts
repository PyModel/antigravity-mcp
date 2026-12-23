// Closes mutation gaps in src/write-tracker.ts: incomplete scans, edits that keep size or
// mtime, scope violations, and the limits and privacy of pre-run backups.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
  writeSync,
  openSync,
  closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheDir } from "../src/cooldown-store.js";
import type { WriteSummary } from "../src/run-store.js";
import {
  createPreRunBackup,
  finalizeBackup,
  pruneBackups,
  resolveBackupDest,
  safeBackupRelPath,
} from "../src/write-backup.js";
import {
  captureFileManifest,
  diffFileManifests,
  findWriteScopeViolations,
  startWriteTracking,
} from "../src/write-tracker.js";
import { fixtureGit, NULL_DEVICE } from "./support.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
beforeEach(() => {
  // A hooks directory from the host's own git settings would join the manifest.
  vi.stubEnv("GIT_CONFIG_GLOBAL", NULL_DEVICE);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MIB = 1024 * 1024;
const POSIX = process.platform !== "win32";

/** Git's hooks and configuration, the user's own included, are always tracked; these tests are about the rest. */
const outsideGitDir = (relPath: string) =>
  relPath !== NULL_DEVICE && relPath.split(path.sep)[0] !== ".git";

/** Manifests before and after `edit`, as a run takes them, and the summary they give. */
async function changesOf(
  root: string,
  edit: () => void,
  opts: { maxFiles?: number; includePaths?: string[] } = {},
): Promise<WriteSummary> {
  const before = await captureFileManifest([root], opts);
  edit();
  const after = await captureFileManifest([root], { ...opts, previous: before });
  return diffFileManifests(before, after, { cwd: root });
}
const statusOf = (s: WriteSummary) =>
  Object.fromEntries(s.changedFiles.map((c) => [c.path, c.status]));

/** Overwrites one byte without changing the size, then restores the old times. */
function sneakyEdit(file: string, offset: number, restoreTimes: boolean): void {
  const st = statSync(file);
  const fd = openSync(file, "r+");
  writeSync(fd, "Z", offset);
  closeSync(fd);
  if (restoreTimes) utimesSync(file, st.atime, st.mtime);
}

describe("an incomplete scan always says so", () => {
  it("names the cap in the summary for a plain directory and for a git repository", async () => {
    const plain = tempDir("agy-gap-cap-");
    for (const n of ["a", "b", "c"]) writeFileSync(path.join(plain, n), n);
    const repo = tempDir("agy-gap-cap-git-");
    fixtureGit(repo, ["init", "-q"]);
    for (const n of ["a", "b", "c"]) writeFileSync(path.join(repo, n), n);
    for (const root of [plain, repo]) {
      const summary = await changesOf(root, () => {}, { maxFiles: 2 });
      expect(summary.reason, root).toBe("more than 2 files in tracked roots");
    }
  });

  it("reports a cap that only the scan after the run reached", async () => {
    const root = tempDir("agy-gap-after-");
    writeFileSync(path.join(root, "a"), "a");
    const summary = await changesOf(
      root,
      () => {
        for (const n of ["b", "c", "d"]) writeFileSync(path.join(root, n), n);
      },
      { maxFiles: 2 },
    );
    expect(summary.reason).toMatch(/more than 2 files/);
  });

  it("reports a cap that only the scan before the run reached", async () => {
    const root = tempDir("agy-gap-before-");
    for (const n of ["a", "b", "c"]) writeFileSync(path.join(root, n), n);
    const summary = await changesOf(
      root,
      () => {
        for (const n of ["a", "b"]) rmSync(path.join(root, n));
      },
      { maxFiles: 2 },
    );
    expect(summary.reason).toMatch(/more than 2 files/);
  });

  it("does not call an ignored file deleted because the later scan skipped it", async () => {
    const repo = tempDir("agy-gap-skip-");
    fixtureGit(repo, ["init", "-q"]);
    writeFileSync(path.join(repo, ".gitignore"), "out/\n");
    mkdirSync(path.join(repo, "out"));
    for (const n of ["kept", "gone"]) writeFileSync(path.join(repo, "out", n), n);
    const summary = await changesOf(
      repo,
      () => {
        rmSync(path.join(repo, "out", "gone"));
        for (let i = 0; i < 6; i++) writeFileSync(path.join(repo, "out", `new${i}`), "n");
      },
      { maxFiles: 5 },
    );
    expect(statusOf(summary)).toEqual({ [path.join("out", "gone")]: "deleted" });
    expect(summary.reason).toMatch(/gitignored scan skipped/);
  });
});

describe("the ten-second limit", () => {
  it.each(["plain", "git"])(
    "is named when the scan of a %s directory runs out of time",
    async (kind) => {
      const root = tempDir("agy-gap-slow-");
      if (kind === "git") fixtureGit(root, ["init", "-q"]);
      writeFileSync(path.join(root, "a.txt"), "a");
      vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(11_000);
      const manifest = await captureFileManifest([root]);
      expect(manifest.incompleteReason).toBe("write-tracking scan exceeded 10s");
    },
  );

  it("is named when hashing runs out of time", async () => {
    const root = tempDir("agy-gap-slow-hash-");
    writeFileSync(path.join(root, "a.txt"), "a");
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(11_000);
    const manifest = await captureFileManifest([root]);
    expect(manifest.incompleteReason).toBe("write-tracking hash exceeded 10s");
  });
});

describe("a file that a scan did not reach", () => {
  /** Lets a scan list the files in `dirs` directories, then ends its time after `hashed` files. */
  const runOutOfTimeAfter = (hashed: number, dirs = 1) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(20_000);
    for (let i = 0; i < 1 + dirs + hashed; i++) clock.mockReturnValueOnce(0);
    return clock;
  };
  const NAMES = ["chmod", "edited", "gone", "kept", "replaced", "touched"];
  const fill = (prefix: string) => {
    const root = tempDir(prefix);
    for (const n of NAMES) writeFileSync(path.join(root, n), n, { mode: 0o644 });
    // A whole second, so that `edit` can put exactly this time back.
    utimesSync(path.join(root, "edited"), 1_700_000_000, 1_700_000_000);
    return root;
  };
  /** The same size and time as before, so only the change time of the file tells. */
  const edit = (root: string) => {
    sneakyEdit(path.join(root, "edited"), 0, true);
    utimesSync(path.join(root, "touched"), 1_700_000_000, 1_700_000_000);
    if (POSIX) chmodSync(path.join(root, "chmod"), 0o755);
    rmSync(path.join(root, "gone"));
    rmSync(path.join(root, "replaced"));
    mkdirSync(path.join(root, "replaced"));
    writeFileSync(path.join(root, "new"), "new");
  };
  const CHANGES = {
    ...(POSIX ? { chmod: "mode_changed" } : {}),
    edited: "modified",
    gone: "deleted",
    new: "added",
    replaced: "deleted",
  };

  it("is read again when only the later scan ran out of time, and keeps its backup", async () => {
    vi.stubEnv("XDG_CACHE_HOME", tempDir("agy-gap-late-cache-"));
    const root = fill("agy-gap-late-after-");
    const before = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_late", before);
    edit(root);
    const clock = runOutOfTimeAfter(0, 2);
    const after = await captureFileManifest([root], { previous: before });
    clock.mockRestore();
    const summary = await diffFileManifests(before, after, { cwd: root });

    expect(statusOf(summary)).toEqual(CHANGES);
    expect(summary.reason).toBe("write-tracking hash exceeded 10s");
    const edited = summary.changedFiles.find((c) => c.path === "edited");
    expect(edited?.afterHash).toMatch(/^[0-9a-f]{64}$/);
    const dir = await finalizeBackup(backup, summary);
    const saved = Object.keys(CHANGES).filter((n) => n !== "new");
    expect(readdirSync(path.join(dir!, "files")).sort()).toEqual(saved);
    expect(readFileSync(path.join(dir!, "files", "edited"), "utf8")).toBe("edited");
  });

  it("is reported only if it changed when the earlier scan ran out of time", async () => {
    const root = fill("agy-gap-late-before-");
    const clock = runOutOfTimeAfter(0);
    const before = await captureFileManifest([root]);
    clock.mockRestore();
    edit(root);
    const after = await captureFileManifest([root], { previous: before });
    const summary = await diffFileManifests(before, after, { cwd: root });

    // Nothing can tell what these two held before, so a moved change time counts as a change.
    const unsure = { touched: "modified", ...(POSIX ? { chmod: "modified" } : {}) };
    expect(statusOf(summary)).toEqual({ ...CHANGES, ...unsure });
    expect(summary.reason).toBe("write-tracking hash exceeded 10s");
  });

  it("is reported with a moved folder, and out of scope, when the earlier scan was cut off", async () => {
    const root = tempDir("agy-gap-moved-");
    fixtureGit(root, ["init", "-q"]);
    mkdirSync(path.join(root, "old"));
    for (const n of ["a", "b"]) writeFileSync(path.join(root, "old", n), n);
    writeFileSync(path.join(root, ".gitignore"), "cache\n");
    mkdirSync(path.join(root, "cache"));
    for (const n of ["x", "y", "z"]) writeFileSync(path.join(root, "cache", n), n);
    const opts = { maxFiles: 4 };
    const before = await captureFileManifest([root], opts);
    renameSync(path.join(root, "old"), path.join(root, "new"));
    const after = await captureFileManifest([root], { ...opts, previous: before });
    const summary = await diffFileManifests(before, after, {
      cwd: root,
      allowedWritePaths: [path.join(root, "old")],
    });
    const moved = ["a", "b"].map((n) => path.join("new", n));
    expect(statusOf(summary)).toEqual({
      ...Object.fromEntries(moved.map((n) => [n, "added"])),
      [path.join("old", "a")]: "deleted",
      [path.join("old", "b")]: "deleted",
    });
    expect(summary.scopeViolations).toEqual(moved.map((n) => path.join(root, n)));
  });

  it("is hashed again above the limit for reused hashes when the earlier scan did not read it", async () => {
    const root = tempDir("agy-gap-many-");
    for (let i = 0; i < 1_501; i++) writeFileSync(path.join(root, `f${i}`), "x");
    const clock = runOutOfTimeAfter(0);
    const before = await captureFileManifest([root]);
    clock.mockRestore();
    writeFileSync(path.join(root, "f7"), "changed");
    const after = await captureFileManifest([root], { previous: before });
    expect([...after.files.values()].filter((f) => f.unread)).toEqual([]);
    const summary = await diffFileManifests(before, after, { cwd: root });
    expect(statusOf(summary)).toEqual({ f7: "modified" });
  });

  it("is reported without a hash, or counted as unchecked, when time runs out again", async () => {
    const root = fill("agy-gap-late-twice-");
    const before = await captureFileManifest([root]);
    edit(root);
    const late = runOutOfTimeAfter(0, 2);
    const after = await captureFileManifest([root], { previous: before });
    late.mockRestore();
    const changesAt = async (now: number) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(now).mockReturnValueOnce(0);
      const summary = await diffFileManifests(before, after, { cwd: root });
      clock.mockRestore();
      return summary;
    };
    const unread = (await changesAt(11_000)).changedFiles.find((c) => c.path === "edited");
    expect(unread?.afterHash).toMatch(/^unread:/);
    // "gone" and "replaced" are not in the later scan. The others have a new change time.
    const { reason } = await changesAt(16_000);
    expect(reason).toBe(
      "write-tracking hash exceeded 10s; 2 file(s) could not be checked after the run",
    );
  });

  it("is not called deleted because a full hooks folder pushed it past the limit", async () => {
    const root = tempDir("agy-gap-hooks-");
    fixtureGit(root, ["init", "-q"]);
    const hooks = path.join(root, ".git", "hooks");
    rmSync(hooks, { recursive: true, force: true });
    mkdirSync(hooks);
    for (let i = 0; i < 999; i++) writeFileSync(path.join(hooks, `m${1_000 + i}`), "x");
    // Git runs what a link leads to, so that is what a scan looks at.
    if (POSIX) symlinkSync("m1000", path.join(hooks, "z-link"));
    else writeFileSync(path.join(hooks, "z-link"), "x");
    const hook = (name: string) => path.join(".git", "hooks", name);
    const added = await changesOf(root, () => writeFileSync(path.join(hooks, "aaa"), "y"));
    expect(statusOf(added)).toEqual({ [hook("aaa")]: "added" });
    const renamed = await changesOf(root, () =>
      renameSync(path.join(hooks, "aaa"), path.join(hooks, "AAA")),
    );
    expect(statusOf(renamed)).toEqual({ [hook("aaa")]: "deleted", [hook("AAA")]: "added" });
  });

  it.each([
    ["its case", "Foo.ts", "foo.ts"],
    ["the form of its accents", "caf\u00e9", "cafe\u0301"],
    ["the case of its folder", path.join("Dir", "f"), path.join("dir", "f")],
  ])("is called deleted after a rename that only changes %s", async (_what, from, to) => {
    const root = tempDir("agy-gap-spelling-");
    mkdirSync(path.dirname(path.join(root, from)), { recursive: true });
    writeFileSync(path.join(root, from), "x");
    const [old, renamed] = [from, to].map((n) => path.join(root, n.split(path.sep)[0]!));
    const summary = await changesOf(root, () => renameSync(old!, renamed!));
    expect(statusOf(summary)).toEqual({ [from]: "deleted", [to]: "added" });
  });

  it.each<[what: string, from: string, to?: string]>([
    ["its case", "Foo.ts", "foo.ts"],
    ["the form of its accents", "caf\u00e9", "cafe\u0301"],
    ["the case of its folder", path.join("Dir", "f"), path.join("dir", "f")],
    ["its case, in a folder that no scan walks", path.join("dist", "f"), path.join("dist", "F")],
    ...(POSIX ? [["its folder into a link", path.join("ignored", "f")] as [string, string]] : []),
  ])(
    "is called deleted wherever the later scan ended, when git tracks it and a run changes %s",
    async (_what, from, to) => {
      const root = tempDir("agy-gap-tracked-");
      const at = (n: string) => path.join(root, n);
      mkdirSync(path.dirname(at(from)), { recursive: true });
      writeFileSync(at(from), "x");
      writeFileSync(at(".gitignore"), "ignored\n");
      fixtureGit(root, ["init", "-q"]);
      fixtureGit(root, ["add", "-f", "."]);
      const before = await captureFileManifest([root]);
      const folder = path.dirname(from);
      if (to) {
        const last = folder === path.dirname(to) ? [from, to] : [folder, path.dirname(to)];
        renameSync(at(last[0]!), at(last[1]!));
      } else {
        const elsewhere = path.join(tempDir("agy-gap-tracked-to-"), "dir");
        renameSync(at(folder), elsewhere);
        symlinkSync(elsewhere, at(folder));
      }
      for (let calls = 0; calls < 12; calls++) {
        const clock = runOutOfTimeAfter(calls, 0);
        const after = await captureFileManifest([root], { previous: before });
        clock.mockRestore();
        const changes = statusOf(await diffFileManifests(before, after, { cwd: root }));
        const { [from]: status, [to ?? folder]: _new, ...others } = changes;
        expect([status, others], `ended after ${calls} looks at the clock`).toEqual([
          "deleted",
          {},
        ]);
      }
    },
  );

  it.runIf(POSIX).each(["root", "file root", "named folder", "named file"])(
    "is not called deleted when a link takes the place of its folder, if a %s still leads there",
    async (kind) => {
      const root = tempDir("agy-gap-reached-");
      const parent = path.join(root, "parent");
      const dir = kind === "root" ? parent : path.join(parent, "dir");
      mkdirSync(dir, { recursive: true });
      const files = ["edited", "same"].map((n) => path.join(dir, n));
      const roots = [root, ...({ root: [dir], "file root": files }[kind] ?? [])];
      const named = { "named folder": [dir], "named file": files }[kind] ?? [];
      for (const file of files) writeFileSync(file, "before");
      const opts = { includePaths: named };
      const before = await captureFileManifest(roots, opts);
      const elsewhere = path.join(tempDir("agy-gap-reached-to-"), "dir");
      renameSync(parent, elsewhere);
      symlinkSync(elsewhere, parent);
      writeFileSync(files[0]!, "changed");
      const after = await captureFileManifest(roots, { ...opts, previous: before });
      expect(statusOf(await diffFileManifests(before, after, { cwd: root }))).toEqual({
        parent: "added",
        [path.relative(root, files[0]!)]: "modified",
      });
    },
  );

  it.each([
    ["its own", "Foo.ts", "foo.ts"],
    ["its folder's", path.join("Dir", "f"), path.join("dir", "f")],
  ])("is called deleted when only the case of %s name changes, also as a root", async (...at) => {
    const root = tempDir("agy-gap-given-");
    const [from, to] = [at[1], at[2]].map((n) => path.join(root, n));
    mkdirSync(path.dirname(from!), { recursive: true });
    writeFileSync(from!, "x");
    const before = await captureFileManifest([root, from!]);
    const [old, renamed] = [at[1], at[2]].map((n) => path.join(root, n.split(path.sep)[0]!));
    renameSync(old!, renamed!);
    const after = await captureFileManifest([root, from!], { previous: before });
    const changes = statusOf(await diffFileManifests(before, after, { cwd: root }));
    expect(changes).toEqual({ [at[1]]: "deleted", [path.relative(root, to!)]: "added" });
  });

  it.runIf(POSIX)("is called deleted below a new link, also when no scan read it", async () => {
    vi.stubEnv("XDG_CACHE_HOME", tempDir("agy-gap-late-link-cache-"));
    const root = tempDir("agy-gap-late-link-");
    const dir = path.join(root, "dir");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "file"), "content");
    fixtureGit(root, ["init", "-q"]);
    fixtureGit(root, ["add", "."]);
    // Git lists the file, and then no time is left to walk the folder or to read the file.
    const clock = runOutOfTimeAfter(1, 0);
    const before = await captureFileManifest([root]);
    clock.mockRestore();
    const backup = await createPreRunBackup("run_late_link", before);
    const elsewhere = path.join(tempDir("agy-gap-late-link-to-"), "dir");
    renameSync(dir, elsewhere);
    symlinkSync(elsewhere, dir);
    const after = await captureFileManifest([root], { previous: before });
    const summary = await diffFileManifests(before, after, { cwd: root });
    expect(statusOf(summary)[path.join("dir", "file")]).toBe("deleted");
    const saved = await finalizeBackup(backup, summary);
    expect(readFileSync(path.join(saved!, "files", "dir", "file"), "utf8")).toBe("content");
  });

  it.runIf(POSIX).each([
    ["link", "plain"],
    ["link", "git"],
    ["link", "named"],
    ["file", "plain"],
    ["file", "git"],
    ["file", "named"],
    ["link", "scoped"],
  ])(
    "is called deleted, and keeps its backup, when a %s takes the place of its folder (%s root)",
    async (kind, rootKind) => {
      vi.stubEnv("XDG_CACHE_HOME", tempDir("agy-gap-swapped-cache-"));
      const root = tempDir("agy-gap-swapped-");
      const elsewhere = path.join(tempDir("agy-gap-elsewhere-"), "dir");
      const dir = path.join(root, "dir");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "file"), "content");
      if (rootKind === "git") {
        fixtureGit(root, ["init", "-q"]);
        fixtureGit(root, ["add", "."]);
      }
      const scoped = rootKind === "scoped";
      const opts =
        scoped || rootKind === "named" ? { includePaths: [dir], includeOnly: scoped } : {};
      const roots = scoped ? [root, dir] : [root];
      const before = await captureFileManifest(roots, opts);
      const backup = await createPreRunBackup("run_swapped", before);
      renameSync(dir, elsewhere);
      if (kind === "link") symlinkSync(elsewhere, dir);
      else writeFileSync(dir, "x");
      const after = await captureFileManifest(roots, { ...opts, previous: before });
      const summary = await diffFileManifests(before, after, { cwd: root });
      expect(statusOf(summary)).toEqual({ dir: "added", [path.join("dir", "file")]: "deleted" });
      const saved = await finalizeBackup(backup, summary);
      expect(readFileSync(path.join(saved!, "files", "dir", "file"), "utf8")).toBe("content");
    },
  );

  it.runIf(POSIX)("is reported below a link that was there before the run", async () => {
    const root = tempDir("agy-gap-old-link-");
    const elsewhere = tempDir("agy-gap-old-link-to-");
    fixtureGit(root, ["init", "-q"]);
    // Git still tracks tracked/f, although a link has already replaced the folder.
    mkdirSync(path.join(root, "tracked"));
    writeFileSync(path.join(root, "tracked", "f"), "f");
    fixtureGit(root, ["add", "."]);
    rmSync(path.join(root, "tracked"), { recursive: true });
    for (const n of ["f", "gone"]) writeFileSync(path.join(elsewhere, n), n);
    for (const n of ["tracked", "extra"]) symlinkSync(elsewhere, path.join(root, n));
    const roots = [root, path.join(root, "extra")];
    const before = await captureFileManifest(roots);
    writeFileSync(path.join(elsewhere, "f"), "changed");
    rmSync(path.join(elsewhere, "gone"));
    writeFileSync(path.join(elsewhere, "new"), "new");
    const after = await captureFileManifest(roots, { previous: before });
    expect(statusOf(await diffFileManifests(before, after, { cwd: root }))).toEqual({
      [path.join("extra", "f")]: "modified",
      [path.join("extra", "gone")]: "deleted",
      [path.join("extra", "new")]: "added",
      [path.join("tracked", "f")]: "modified",
    });
  });

  it.runIf(POSIX)("is found by the name that the caller gave, also through a link", async () => {
    const root = tempDir("agy-gap-named-");
    const outside = tempDir("agy-gap-named-out-");
    const linkedRoot = path.join(tempDir("agy-gap-named-link-"), "root");
    mkdirSync(path.join(root, "src"));
    for (const n of ["f", "g"]) writeFileSync(path.join(root, "src", n), n);
    writeFileSync(path.join(outside, "h"), "h");
    symlinkSync("src", path.join(root, "ln"));
    symlinkSync(root, linkedRoot);
    const names = [path.join("ln", "f"), path.join(outside, "h")];
    const opts = { includePaths: names };
    const before = await captureFileManifest([linkedRoot], opts);
    writeFileSync(path.join(root, "src", "f"), "changed");
    writeFileSync(path.join(outside, "h"), "changed");
    const clock = runOutOfTimeAfter(0, 2);
    const after = await captureFileManifest([linkedRoot], { ...opts, previous: before });
    clock.mockRestore();
    // As if a limit had cut the later scan off before it listed anything.
    const summary = await diffFileManifests(
      before,
      { ...after, files: new Map() },
      { cwd: linkedRoot },
    );
    expect(statusOf(summary)).toEqual({
      [names[0]!]: "modified",
      [names[1]!]: "modified",
      [path.join("src", "f")]: "modified",
    });
  });

  it.runIf(POSIX && process.getuid?.() !== 0)(
    "is reported when git leads to it, although its folder cannot be listed any more",
    async () => {
      const root = tempDir("agy-gap-unlisted-");
      const file = path.join(root, "dir", "file");
      mkdirSync(path.dirname(file));
      writeFileSync(file, "before");
      fixtureGit(root, ["init", "-q"]);
      fixtureGit(root, ["add", "."]);
      const before = await captureFileManifest([root]);
      writeFileSync(file, "after");
      chmodSync(path.dirname(file), 0o311);
      try {
        const after = await captureFileManifest([root], { previous: before });
        const summary = await diffFileManifests(before, after, { cwd: root });
        expect(statusOf(summary)).toEqual({ [path.join("dir", "file")]: "modified" });
        expect(summary.reason).toMatch(/could not be checked after the run/);
      } finally {
        chmodSync(path.dirname(file), 0o755);
      }
    },
  );

  it.runIf(POSIX && process.getuid?.() !== 0)(
    "is named in the reason, and keeps its backup, when it cannot be looked at",
    async () => {
      vi.stubEnv("XDG_CACHE_HOME", tempDir("agy-gap-locked-cache-"));
      const root = tempDir("agy-gap-locked-");
      const dir = path.join(root, "dir");
      mkdirSync(dir);
      writeFileSync(path.join(dir, "file"), "content");
      const before = await captureFileManifest([root]);
      const backup = await createPreRunBackup("run_locked", before);
      chmodSync(dir, 0o000);
      try {
        const after = await captureFileManifest([root], { previous: before });
        const summary = await diffFileManifests(before, after, { cwd: root });
        expect(summary.totalChanged).toBe(0);
        expect(summary.reason).toBe(
          "1 file(s) could not be checked after the run; 1 folder(s) could not be listed before or after the run",
        );
        const saved = await finalizeBackup(backup, summary);
        expect(readFileSync(path.join(saved!, "files", "dir", "file"), "utf8")).toBe("content");
        // A folder that nobody could list before the run either is no news.
        const again = await captureFileManifest([root], { previous: after });
        expect((await diffFileManifests(after, again, { cwd: root })).reason).toBeUndefined();
      } finally {
        chmodSync(dir, 0o755);
      }
    },
  );
});

describe("what a scan covers", () => {
  it.each(["plain", "git"])(
    "skips a dependency tree at the top of a %s root, but not a nested or explicit one",
    async (kind) => {
      const root = tempDir("agy-gap-top-");
      if (kind === "git") {
        fixtureGit(root, ["init", "-q"]);
        writeFileSync(path.join(root, ".gitignore"), "node_modules/\ndist/\n");
      }
      const target = tempDir("agy-gap-top-target-");
      const inTarget = path.join(target, "dist", "b.js");
      const nested = path.join("pkg", "dist", "a.js");
      for (const file of [
        path.join(root, "node_modules", "x.js"),
        path.join(root, nested),
        inTarget,
      ]) {
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, "x");
      }
      const manifest = await captureFileManifest([root], { includePaths: [target] });
      const seen = [...manifest.files.values()].map((f) => f.relPath).filter(outsideGitDir);
      expect(seen.filter((p) => p !== ".gitignore").sort()).toEqual([inTarget, nested].sort());
    },
  );

  it("counts a file that git lists and the walk finds again once towards the cap", async () => {
    const root = tempDir("agy-gap-twice-");
    fixtureGit(root, ["init", "-q"]);
    for (const n of ["a", "b", "c"]) writeFileSync(path.join(root, n), n);
    const manifest = await captureFileManifest([root], { maxFiles: 4 });
    expect([...manifest.files.values()].map((f) => f.relPath).filter(outsideGitDir)).toHaveLength(
      3,
    );
    expect(manifest.incompleteReason).toBeUndefined();
  });

  it.runIf(POSIX && process.getuid?.() !== 0)(
    "records an unreadable file and goes on",
    async () => {
      const root = tempDir("agy-gap-unreadable-");
      writeFileSync(path.join(root, "ok.txt"), "ok");
      writeFileSync(path.join(root, "small"), "x", { mode: 0o000 });
      writeFileSync(path.join(root, "large"), "x".repeat(300 * 1024), { mode: 0o000 });
      const manifest = await captureFileManifest([root]);
      const hashOf = (n: string) => manifest.files.get(path.join(root, n))?.sha256;
      expect(hashOf("ok.txt")).toMatch(/^[0-9a-f]{64}$/);
      expect(hashOf("small")).toMatch(/^unreadable:1:/);
      expect(hashOf("large")).toMatch(/^unreadable:307200:/);
    },
  );
});

describe("a scan that reached its cap", () => {
  it("still tracks an explicit directory target", async () => {
    const root = tempDir("agy-gap-target-");
    for (const n of ["a", "b", "c", "d"]) writeFileSync(path.join(root, n), n);
    const outside = tempDir("agy-gap-target-dir-");
    writeFileSync(path.join(outside, "edited.txt"), "before");
    const summary = await changesOf(
      root,
      () => writeFileSync(path.join(outside, "edited.txt"), "after!"),
      { maxFiles: 2, includePaths: [outside] },
    );
    expect(statusOf(summary)).toEqual({ [path.join(outside, "edited.txt")]: "modified" });
  });

  it("drops the ignored files it listed so far, so none of them looks added or deleted", async () => {
    const repo = tempDir("agy-gap-tail-");
    fixtureGit(repo, ["init", "-q"]);
    writeFileSync(path.join(repo, ".gitignore"), "out/\n");
    writeFileSync(path.join(repo, "a-source-file-with-a-long-name.ts"), "x");
    mkdirSync(path.join(repo, "out"));
    const outputs = Array.from({ length: 10 }, (_, i) => path.join("out", `f${i}`));
    for (const rel of outputs) writeFileSync(path.join(repo, rel), "old");
    const manifest = await captureFileManifest([repo], { maxFiles: 5 });
    const listed = [...manifest.files.values()].map((f) => f.relPath).filter(outsideGitDir);
    expect(listed.sort()).toEqual([".gitignore", "a-source-file-with-a-long-name.ts"]);
    expect(manifest.gitignoredSkipped).toBe(true);
    // An explicit target is tracked even when it was in the part that was dropped.
    const edited = await changesOf(
      repo,
      () => outputs.forEach((rel) => writeFileSync(path.join(repo, rel), "newer")),
      { maxFiles: 5, includePaths: outputs },
    );
    expect(statusOf(edited)).toEqual(Object.fromEntries(outputs.map((rel) => [rel, "modified"])));
    // With room again, the later scan must not list what the first one could not.
    const cleaned = await changesOf(
      repo,
      () => outputs.slice(1).forEach((rel) => rmSync(path.join(repo, rel))),
      { maxFiles: 5 },
    );
    expect(statusOf(cleaned)).toEqual({});
    expect(cleaned.reason).toMatch(/gitignored scan skipped/);
  });
});

describe("edits that a cheap check would miss", () => {
  it("rehashes a file in a large tree when its size, time or inode differs", async () => {
    const root = tempDir("agy-gap-rehash-");
    const at = (n: string) => path.join(root, n);
    for (let i = 0; i < 1_501; i++) writeFileSync(at(`f${i}`), "same");
    const keepTimes = (file: string, edit: () => void) => {
      const st = statSync(file);
      edit();
      utimesSync(file, st.atime, st.mtime);
    };
    for (const n of ["f1", "f2", "f3"]) utimesSync(at(n), 1_700_000_000, 1_700_000_000);
    const summary = await changesOf(root, () => {
      keepTimes(at("f1"), () => writeFileSync(at("f1"), "longer"));
      writeFileSync(at("f2"), "diff");
      keepTimes(at("f3"), () => {
        writeFileSync(at("f3.tmp"), "swap");
        renameSync(at("f3.tmp"), at("f3"));
      });
    });
    expect(statusOf(summary)).toEqual({ f1: "modified", f2: "modified", f3: "modified" });
    expect(summary).not.toHaveProperty("truncated");
  }, 30_000);

  it("sees a same-size edit whose mtime was put back", async () => {
    const root = tempDir("agy-gap-mtime-");
    const file = path.join(root, "a.txt");
    writeFileSync(file, "hello");
    const summary = await changesOf(root, () => sneakyEdit(file, 0, true));
    expect(statusOf(summary)).toEqual({ "a.txt": "modified" });
  });

  it("hashes a large file to its last byte, and still sees an edit past the hash cap", async () => {
    const root = tempDir("agy-gap-large-");
    const streamed = path.join(root, "streamed.bin");
    const huge = path.join(root, "huge.bin");
    for (const [file, size] of [
      [streamed, 2 * MIB],
      [huge, 17 * MIB],
    ] as const) {
      writeFileSync(file, "");
      truncateSync(file, size);
      utimesSync(file, 1_700_000_000, 1_700_000_000);
    }
    const summary = await changesOf(root, () => {
      sneakyEdit(streamed, 2 * MIB - 1, true);
      sneakyEdit(huge, 17 * MIB - 1, false);
    });
    expect(statusOf(summary)).toEqual({ "huge.bin": "modified", "streamed.bin": "modified" });
    const hash = summary.changedFiles.find((c) => c.path === "streamed.bin")?.afterHash;
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it.runIf(POSIX)("sees a mode change and a retargeted symlink", async () => {
    const root = tempDir("agy-gap-mode-");
    const script = path.join(root, "run.sh");
    const link = path.join(root, "link");
    writeFileSync(script, "x", { mode: 0o644 });
    // Same content behind both targets: only the link itself tells them apart.
    for (const n of ["target-a", "target-longer"]) writeFileSync(path.join(root, n), "same");
    symlinkSync("target-a", link);
    const summary = await changesOf(root, () => {
      chmodSync(script, 0o755);
      rmSync(link);
      symlinkSync("target-longer", link);
    });
    expect(statusOf(summary)).toEqual({ link: "modified", "run.sh": "mode_changed" });
  });

  it("tracks an explicit relative write path even under a skipped directory", async () => {
    const root = tempDir("agy-gap-include-");
    const rel = path.join("node_modules", "pkg", "index.js");
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), "before");
    const summary = await changesOf(root, () => writeFileSync(path.join(root, rel), "after"), {
      includePaths: [rel],
    });
    expect(statusOf(summary)).toEqual({ [rel]: "modified" });
  });
});

describe("scope violations", () => {
  it("allows the target and its children, and names a sibling that only shares its prefix", () => {
    const base = tempDir("agy-gap-scope-");
    const at = (p: string) => path.join(base, p);
    const changed = ["src", "src/a.ts", "docs/b.md", "src-old/a.ts", "other.ts"].map(at);
    expect(findWriteScopeViolations(changed, ["src", "docs"], base)).toEqual([
      at("src-old/a.ts"),
      at("other.ts"),
    ]);
    expect(findWriteScopeViolations(changed, [], base)).toEqual([]);
  });

  it("puts them in the summary of a tracked run", async () => {
    const root = tempDir("agy-gap-violate-");
    const summaries: WriteSummary[] = [];
    const onGitBefore = vi.fn();
    const finish = await startWriteTracking({
      runId: "run_gap_scope",
      roots: [root],
      cwd: root,
      backup: false,
      writePaths: ["ok.txt"],
      allowedPaths: ["ok.txt"],
      onGitBefore,
      onSummary: (s) => summaries.push(s),
    });
    writeFileSync(path.join(root, "ok.txt"), "x");
    writeFileSync(path.join(root, "surprise.txt"), "x");
    await finish();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.scopeViolations).toEqual([path.join(root, "surprise.txt")]);
    expect(onGitBefore).not.toHaveBeenCalled();
  });

  it("a scoped run reports its own scope only, without its scratch output", async () => {
    const root = tempDir("agy-gap-scoped-");
    mkdirSync(path.join(root, "pkg", "tmp"), { recursive: true });
    const finish = await startWriteTracking({
      runId: "run_gap_scoped",
      roots: [root],
      cwd: root,
      backup: false,
      allowedPaths: ["pkg"],
      writableDirs: [path.join("pkg", "tmp")],
      scopeOnly: true,
      onSummary: () => {},
    });
    for (const rel of ["pkg/a.ts", "pkg/tmp/noise.log", "other-writer.ts"])
      writeFileSync(path.join(root, rel), "x");
    expect(statusOf((await finish())!)).toEqual({ [path.join("pkg", "a.ts")]: "added" });
  });

  it.each(["plain", "git"])(
    "leaves scratch output out of a %s root, unless a write path lies there",
    async (kind) => {
      const root = tempDir("agy-gap-scratch-");
      if (kind === "git") fixtureGit(root, ["init", "-q"]);
      const target = path.join("scratch", "out");
      for (const dir of [target, "tmp"]) mkdirSync(path.join(root, dir), { recursive: true });
      const finish = await startWriteTracking({
        runId: "run_gap_scratch",
        roots: [root],
        cwd: root,
        backup: false,
        writePaths: [target, "elsewhere.txt"],
        writableDirs: ["scratch", "tmp"],
        scopeLabel: "workspace",
        onSummary: () => {},
      });
      writeFileSync(path.join(root, target, "report.md"), "x");
      writeFileSync(path.join(root, "tmp", "noise.log"), "x");
      const summary = (await finish())!;
      expect(statusOf(summary)).toEqual({ [path.join(target, "report.md")]: "added" });
      expect(summary.scope).toBe("workspace");
    },
  );
});

it("asks a nested root's own repository whether a change is ignored", async () => {
  const root = tempDir("agy-gap-nested-");
  const nested = path.join(root, "nested");
  mkdirSync(nested);
  for (const dir of [root, nested]) fixtureGit(dir, ["init", "-q"]);
  // Only the nested repository itself reads this file; the outer one does not.
  mkdirSync(path.join(nested, ".git", "info"), { recursive: true });
  writeFileSync(path.join(nested, ".git", "info", "exclude"), "*.log\n");
  const before = await captureFileManifest([root, nested]);
  writeFileSync(path.join(nested, "build.log"), "x");
  const after = await captureFileManifest([root, nested], { previous: before });
  const summary = await diffFileManifests(before, after, { cwd: root });
  expect(summary.changedFiles).toMatchObject([
    { path: path.join("nested", "build.log"), gitignored: true },
  ]);
});

describe("pre-run backups", () => {
  it("hold the content from before the run, and the summary names them", async () => {
    const root = tempDir("agy-gap-e2e-");
    const cache = tempDir("agy-gap-e2e-cache-");
    vi.stubEnv("XDG_CACHE_HOME", cache);
    fixtureGit(root, ["init", "-q"]);
    for (const n of ["edited.txt", "same.txt"]) writeFileSync(path.join(root, n), "before");
    const onGitBefore = vi.fn();
    const finish = await startWriteTracking({
      runId: "run_gap_e2e",
      roots: [root],
      cwd: root,
      backup: true,
      onGitBefore,
      onSummary: () => {},
    });
    writeFileSync(path.join(root, "edited.txt"), "after");
    const summary = (await finish())!;
    expect(onGitBefore).toHaveBeenCalledTimes(1);
    expect(summary.backupDir).toBe(
      path.join(cacheDir({ XDG_CACHE_HOME: cache }), "backups", "run_gap_e2e"),
    );
    const files = path.join(summary.backupDir!, "files");
    expect(readdirSync(files).filter(outsideGitDir)).toEqual(["edited.txt"]);
    expect(readFileSync(path.join(files, "edited.txt"), "utf8")).toBe("before");
  });

  it("are removed after seven days, finished or not", async () => {
    const root = tempDir("agy-gap-age-");
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    for (const [name, days, finished] of [
      ["done-old", 8, true],
      ["done-recent", 6, true],
      ["open-old", 8, false],
      ["open-recent", 6, false],
    ] as const) {
      mkdirSync(path.join(root, name));
      if (finished) writeFileSync(path.join(root, name, "manifest.json"), "{}");
      const at = new Date(now - days * day);
      utimesSync(path.join(root, name), at, at);
    }
    expect(await pruneBackups(root, { now })).toBe(2);
    expect(readdirSync(root).sort()).toEqual(["done-recent", "open-recent"]);
  });

  it("keep an outside file apart from a repository file of the same name", () => {
    for (const [from, to] of [
      ["etc/hosts", "etc/hosts"],
      ["/etc/hosts", "_abs_/etc/hosts"],
      ["../etc/hosts", "_outside_/etc/hosts"],
      ["../../etc/hosts", "_outside_/etc/hosts"],
      ["_abs_/etc/hosts", "_rel_/_abs_/etc/hosts"],
      ["a/./b//c", "a/b/c"],
      ["a/../b", "a/_up_/b"],
    ] as const)
      expect(safeBackupRelPath(from, path.posix), from).toBe(to);
    for (const bad of ["", ".", "/", "a\0b"])
      expect(resolveBackupDest("/backups/files", bad, path.posix), bad).toBeUndefined();
  });

  it("skips a file over 16 MiB and stops at 50 MiB in total", async () => {
    const root = tempDir("agy-gap-bytes-");
    const cache = tempDir("agy-gap-bytes-cache-");
    for (const [name, size] of [
      ["a.bin", 15 * MIB],
      ["b.bin", 15 * MIB],
      ["c.bin", 15 * MIB],
      ["d.bin", 15 * MIB],
      ["huge.bin", 17 * MIB],
      ["small.txt", 5],
    ] as const) {
      writeFileSync(path.join(root, name), "");
      truncateSync(path.join(root, name), size);
    }
    const manifest = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_gap_bytes", manifest, { XDG_CACHE_HOME: cache });
    const copied = [...backup!.copied.keys()];
    expect(copied).not.toContain("huge.bin");
    expect(copied).toContain("small.txt");
    expect(copied.filter((n) => n !== "small.txt")).toHaveLength(3);
  }, 30_000);

  it.runIf(POSIX)("never copy through a symlink that replaced a file after the scan", async () => {
    const root = tempDir("agy-gap-swap-");
    const cache = tempDir("agy-gap-swap-cache-");
    const secret = path.join(tempDir("agy-gap-swap-out-"), "secret");
    writeFileSync(secret, "TOKEN");
    for (const n of ["kept.txt", "swapped.txt", "grown.txt"]) writeFileSync(path.join(root, n), n);
    const manifest = await captureFileManifest([root]);
    rmSync(path.join(root, "swapped.txt"));
    symlinkSync(secret, path.join(root, "swapped.txt"));
    truncateSync(path.join(root, "grown.txt"), 17 * MIB);
    const backup = await createPreRunBackup("run_gap_swap", manifest, { XDG_CACHE_HOME: cache });
    expect([...backup!.copied.keys()]).toEqual(["kept.txt"]);
  });

  it.runIf(POSIX)("are readable by their owner only", async () => {
    const root = tempDir("agy-gap-private-");
    const cache = tempDir("agy-gap-private-cache-");
    writeFileSync(path.join(root, ".env"), "TOKEN=x", { mode: 0o644 });
    const old = process.umask(0);
    try {
      const manifest = await captureFileManifest([root]);
      const backup = await createPreRunBackup("run_gap_private", manifest, {
        XDG_CACHE_HOME: cache,
      });
      expect(statSync(backup!.dir).mode & 0o777).toBe(0o700);
      expect(statSync(backup!.copied.get(".env")!).mode & 0o777).toBe(0o600);
      const dir = await finalizeBackup(backup, {
        changedFiles: [{ path: ".env", status: "modified" }],
        totalChanged: 1,
      });
      expect(statSync(path.join(dir!, "manifest.json")).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(old);
    }
  });

  it("refuses a run id that would leave the backups directory", async () => {
    const root = tempDir("agy-gap-id-");
    const cache = tempDir("agy-gap-id-cache-");
    const env = { XDG_CACHE_HOME: cache };
    const manifest = await captureFileManifest([root]);
    for (const id of ["", ".", "..", "../escape", "a/b", "a\\b"])
      expect(await createPreRunBackup(id, manifest, env), id).toBeUndefined();
    expect(existsSync(cacheDir(env)) ? readdirSync(cacheDir(env)) : []).toEqual([]);
  });

  it("leave nothing behind when the run changed nothing", async () => {
    const root = tempDir("agy-gap-none-");
    const cache = tempDir("agy-gap-none-cache-");
    writeFileSync(path.join(root, "a.txt"), "a");
    const manifest = await captureFileManifest([root]);
    const backup = await createPreRunBackup("run_gap_none", manifest, { XDG_CACHE_HOME: cache });
    expect(await finalizeBackup(backup, { changedFiles: [], totalChanged: 0 })).toBeUndefined();
    expect(existsSync(backup!.dir)).toBe(false);
  });
});
