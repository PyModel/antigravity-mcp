import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gitExclusions, isTopLevelSkip, snapshotTree, treeChanged } from "../src/worktree.js";
import { safeBackupRelPath } from "../src/write-tracker.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "agy-worktree-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("snapshotTree / treeChanged", () => {
  it("reports no change when nothing happened", async () => {
    await writeFile(path.join(dir, "a.txt"), "hello");
    const before = await snapshotTree(dir);
    const after = await snapshotTree(dir);
    expect(treeChanged(before, after)).toBe(false);
  });

  it("detects a file created after the snapshot", async () => {
    const before = await snapshotTree(dir);
    await writeFile(path.join(dir, "PROBE.txt"), "OK");
    expect(treeChanged(before, await snapshotTree(dir))).toBe(true);
  });

  it("detects an edit to an existing file", async () => {
    const f = path.join(dir, "a.txt");
    await writeFile(f, "one");
    const before = await snapshotTree(dir);
    await writeFile(f, "one and a bit more");
    expect(treeChanged(before, await snapshotTree(dir))).toBe(true);
  });

  it("detects a file created in a subdirectory", async () => {
    await mkdir(path.join(dir, "src"));
    const before = await snapshotTree(dir);
    await writeFile(path.join(dir, "src", "new.ts"), "x");
    expect(treeChanged(before, await snapshotTree(dir))).toBe(true);
  });

  it("reports unknown rather than 'unchanged' when a side could not be fingerprinted", () => {
    // "we did not look" must never be reported as "nothing happened".
    expect(treeChanged({ method: "none" }, { method: "scan", digest: "a" })).toBeUndefined();
    expect(treeChanged({ method: "scan", digest: "a" }, { method: "none" })).toBeUndefined();
  });

  it("ignores churn directories that no delegation is responsible for", async () => {
    await mkdir(path.join(dir, "node_modules"));
    const before = await snapshotTree(dir);
    await writeFile(path.join(dir, "node_modules", "junk"), "x");
    expect(treeChanged(before, await snapshotTree(dir))).toBe(false);
  });

  it("matches top-level skip directories on Windows even when git prints forward-slash roots", () => {
    expect(isTopLevelSkip("C:/work/repo", "node_modules/", path.win32)).toBe(true);
    expect(isTopLevelSkip("C:\\work\\repo", "dist/", path.win32)).toBe(true);
    expect(isTopLevelSkip("C:/work/repo", "packages/app/node_modules/", path.win32)).toBe(false);
    expect(isTopLevelSkip("/repo", "node_modules/", path.posix)).toBe(true);
    expect(isTopLevelSkip("/repo", "packages/app/dist/", path.posix)).toBe(false);
  });

  it("normalizes Windows git exclusion pathspecs to forward slashes and ignores other drives", () => {
    expect(
      gitExclusions(
        "C:/work/repo",
        [
          "C:\\work\\repo\\.scratch\\tmp",
          "C:/work/repo/.scratch/tmp",
          "C:\\work\\repo\\..keep",
          "D:\\other\\scratch",
          "C:\\work\\outside",
        ],
        path.win32,
      ),
    ).toEqual(["--", ".", ":(exclude,top,literal).scratch/tmp", ":(exclude,top,literal)..keep"]);
  });

  it("sanitizes Windows drive-letter, UNC, and backslash backup paths without colons or traversal", () => {
    expect(safeBackupRelPath("src\\a.ts", path.win32)).toBe("src/a.ts");
    expect(safeBackupRelPath("D:\\other\\file.txt", path.win32)).toBe("_drive_D_/other/file.txt");
    expect(safeBackupRelPath("\\\\server\\share\\file.txt", path.win32)).toBe(
      "_unc_/server/share/file.txt",
    );
    expect(safeBackupRelPath("..\\..\\outside\\file.txt", path.win32)).toBe(
      "_outside_/outside/file.txt",
    );
    expect(safeBackupRelPath("/etc/hosts", path.win32)).toBe("_abs_/etc/hosts");
  });
});
