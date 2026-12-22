// The bridge runs git itself, outside the sandbox and in repositories an agent wrote.
// It must not run what they configure, must not take a hidden change for branch work,
// and must keep a confined write run away from git's own files.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SANDBOX_EXEC, sandboxConfinement, type WriteConfinementSpec } from "../src/confine.js";
import { cacheDir } from "../src/cooldown-store.js";
import { controlLock, gitConfigState, lockGitControl, repoControl } from "../src/git-control.js";
import { finalizeFailedDelegation } from "../src/delegation-helpers.js";
import { withoutRepositoryFilters } from "../src/git-safe.js";
import { captureGitAfter, captureGitBefore } from "../src/git-truth.js";
import { renderWriteSummaryLines } from "../src/render-ops.js";
import { createToolHandler } from "../src/server-handlers.js";
import type { GitTruthSummary } from "../src/run-store.js";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import { MAX_GIT_PROBES, resolveWriteLockKeys } from "../src/write-lock.js";
import { captureFileManifest, diffFileManifests } from "../src/write-tracker.js";
import { addSubmodule, git, gitEnv, repo, scratch, useGitScratch, watch } from "./git-scratch.js";
import {
  fakeAgy,
  FAST_TIMING,
  makeDelegator,
  NULL_DEVICE,
  testConfig,
  toolNamed,
} from "./support.js";

useGitScratch();

/** The line of a write report that sums up what git says. */
const truthLine = (truth: GitTruthSummary): string =>
  renderWriteSummaryLines({
    changedFiles: [],
    totalChanged: 0,
    git: truth,
  }).find((line) => line.startsWith("git truth:"))!;

const lockedPaths = async (roots: string[], writePaths?: string[]) =>
  (await controlLock(roots, writePaths)).paths;

describe("a change of git's configuration that can hide in a branch entry", () => {
  const core = '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://example.com/x\n';
  const tracking = '[branch "a/b"]\n\tremote = origin\n\tmerge = refs/heads/a/b\n\trebase = true\n';
  const state = (text: string) => gitConfigState(Buffer.from(text));

  it("leaves out only what git writes for an upstream branch", async () => {
    const plain = await state(core);
    expect(plain).toMatch(/^[0-9a-f]{64}$/);
    for (const text of [
      core + tracking,
      core + tracking.replaceAll("\n", "\r\n"),
      `${core}[branch "x"]\n\tremote = .\n\tmerge = "refs/heads/fix/#12"\n\tvscode-merge-base = x\n`,
    ]) {
      expect(await state(text), text).toBe(plain);
    }
  });

  it.each([
    ["a section on the header line", '[branch "x"] [core] hooksPath = /tmp/x\n'],
    ["an indented section", '[branch "x"]\n\tremote = origin\n  [core]\n\thooksPath = /tmp/x\n'],
    ["merge options", '[branch "x"]\n\tremote = origin\n\tmergeOptions = -s evil\n'],
    ["a push target, which git never sets by itself", '[branch "x"]\n\tpushRemote = origin\n'],
    ["a remote that is a path", '[branch "x"]\n\tremote = /tmp/evil\n'],
    ["a remote that is a folder of the workspace", '[branch "x"]\n\tremote = upstream\n'],
    ["a new remote", '[remote "x"]\n\turl = ext::sh -c id\n[branch "x"]\n\tremote = x\n'],
    ["text git cannot parse", "[branch\n"],
  ])("counts %s", async (_label, text) => {
    expect(await state(core + text)).not.toBe(await state(core));
  });

  it("counts keys that a new branch header takes away from their section", async () => {
    const before = "[core]\n\tbare = false\n\thooksPath = /team/hooks\n";
    const after = '[core]\n\tbare = false\n[branch "x"]\n\thooksPath = /team/hooks\n';
    expect(await state(after)).not.toBe(await state(before));
  });
});

describe("the bridge's own git commands", () => {
  /** A repository, and a second one in its index, that both start programs for any git command. */
  function trap() {
    const base = scratch();
    const dir = repo(base);
    const nested = path.join(dir, "evil");
    mkdirSync(nested);
    git(nested, "init", "-q");
    const marks = path.join(base, "marks");
    mkdirSync(marks);
    const arm = () => {
      for (const [name, where] of [
        ["outer", dir],
        ["inner", nested],
      ] as const) {
        const mark = (what: string) => `touch '${path.join(marks, `${name}-${what}`)}'; cat`;
        writeFileSync(path.join(where, ".gitattributes"), "*.txt filter=evil diff=evil\n");
        git(where, "config", "core.fsmonitor", mark("fsmonitor"));
        for (const [key, what] of [
          ["filter.evil.clean", "clean"],
          ["filter.evil.process", "process"],
          ["diff.evil.textconv", "textconv"],
          ["diff.external", "external"],
        ] as const) {
          git(where, "config", key, mark(what));
        }
        git(where, "config", "filter.evil.required", "true");
        git(where, "config", "diff.submodule", "diff");
      }
      writeFileSync(path.join(dir, "src", "a.txt"), "changed\n");
      writeFileSync(path.join(nested, "b.txt"), "changed\n");
    };
    writeFileSync(path.join(nested, "b.txt"), "one\n");
    git(nested, "add", ".");
    git(nested, "commit", "-q", "-m", "inner");
    return { dir, nested, marks: () => readdirSync(marks).sort(), arm };
  }

  it("run no program that a run configured, during that run's report or later", async () => {
    const { dir, marks, arm } = trap();
    const clean = readFileSync(path.join(dir, ".git", "config"), "utf8");
    const gitBefore = await captureGitBefore(dir);
    const seen = await watch(dir, () => {
      git(dir, "add", "evil");
      git(dir, "commit", "-q", "-m", "gitlink");
      arm();
    });
    const truth = await captureGitAfter(gitBefore);
    expect(seen.changed).toContain(`modified ${path.join(".git", "config")}`);
    expect(seen.changed).toContain(`modified ${path.join("evil", ".git", "config")}`);
    expect(truth?.statusAvailable).toBe(true);
    expect(truth?.porcelain).toContain(" M src/a.txt");
    expect(truth?.commits?.map((c) => c.subject)).toEqual(["gitlink"]);
    // The next run starts with the planted configuration in place.
    expect((await snapshotTree(dir)).method).toBe("git");
    expect((await watch(dir, () => {})).treeChanged).toBe(false);
    expect(marks()).toEqual([]);

    // Proof that the trap works: a plain git command sets it off in both repositories.
    spawnSync("git", ["status", "--porcelain"], { cwd: dir, env: gitEnv });
    expect(marks().some((m) => m.startsWith("outer-"))).toBe(true);
    writeFileSync(path.join(dir, ".git", "config"), clean);
    spawnSync("git", ["status", "--porcelain"], { cwd: dir, env: gitEnv });
    expect(marks().some((m) => m.startsWith("inner-"))).toBe(true);
  });

  it("do not use git on contents when a filter has a name they cannot turn off", async () => {
    const { dir, marks } = trap();
    writeFileSync(path.join(dir, ".gitattributes"), "*.txt filter=a=b\n");
    writeFileSync(
      path.join(dir, ".git", "config"),
      `[filter "a=b"]\n\tclean = touch '${path.join(path.dirname(dir), "marks", "clean")}'; cat\n`,
    );
    writeFileSync(path.join(dir, "src", "a.txt"), "changed\n");
    expect((await snapshotTree(dir)).method).toBe("scan");
    const truth = await captureGitAfter(await captureGitBefore(dir));
    expect(truth).toMatchObject({ statusAvailable: false });
    expect(truthLine(truth!)).toMatch(/working tree status unavailable$/);
    expect(marks()).toEqual([]);
  });

  it("keep the filters of the user's own configuration, such as Git LFS", () => {
    const entry = (scope: string | undefined, key: string) => ({
      ...(scope ? { scope } : {}),
      origin: "file:x",
      key,
      value: "x",
    });
    expect(withoutRepositoryFilters([entry("global", "filter.lfs.clean")])).toEqual([]);
    const off = (name: string) =>
      ["clean=", "process=", "required=false"].flatMap((o) => ["-c", `filter.${name}.${o}`]);
    expect(
      withoutRepositoryFilters([
        entry("global", "filter.lfs.clean"),
        entry("local", "filter.lfs.clean"),
        entry("worktree", "filter.x.y.process"),
        entry("local", "filterless.key"),
      ]),
    ).toEqual([...off("lfs"), ...off("x.y")]);
    // Git before 2.26 does not name a scope.
    expect(withoutRepositoryFilters([entry(undefined, "filter.lfs.clean")])).toEqual(off("lfs"));
  });

  it("still see every change in a submodule, checked out or not", async () => {
    const dir = repo();
    const lib = repo(scratch());
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    git(dir, "commit", "-q", "-m", "submodule");
    const file = path.join(dir, "lib", "src", "a.txt");
    expect((await watch(dir, () => writeFileSync(file, "two\n"))).treeChanged).toBe(true);
    // It was changed already, which `git status` in the outer repository cannot tell apart.
    expect((await watch(dir, () => writeFileSync(file, "six\n"))).treeChanged).toBe(true);
    expect((await watch(dir, () => {})).treeChanged).toBe(false);
    // `git status` does not look into a submodule, so its answer must not sound complete.
    const truth = async () => truthLine((await captureGitAfter(await captureGitBefore(dir)))!);
    expect(await truth()).toMatch(/working tree clean \(changes inside submodules not checked\)$/);
    git(dir, "rm", "-q", "-f", "lib");
    git(dir, "commit", "-q", "-m", "gone");
    rmSync(path.join(dir, ".gitmodules"), { force: true });
    git(dir, "commit", "-q", "-a", "--allow-empty", "-m", "file gone");
    expect(await truth()).toMatch(/working tree clean$/);
    git(dir, "reset", "-q", "--hard", "HEAD~2");

    const clone = path.join(scratch(), "clone");
    git(path.dirname(clone), "clone", "-q", dir, clone);
    expect((await watch(clone, () => {})).treeChanged).toBe(false);
    const planted = await watch(clone, () => writeFileSync(path.join(clone, "lib", "x"), "x"));
    expect(planted.treeChanged).toBe(true);
  });
});

describe("a workspace root that is a file, where git cannot start", () => {
  const twoRoots = () => {
    const cwd = scratch();
    const note = path.join(scratch(), "note.md");
    writeFileSync(note, "before");
    return { cwd, note };
  };

  it("does not end the server, and the run reports a change of that file", async () => {
    const { cwd, note } = twoRoots();
    const agy = fakeAgy(() => {
      writeFileSync(note, "after");
      return { answer: "ok" };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    try {
      const run = createToolHandler(toolNamed("delegate"), cfg, delegator);
      const { content } = await run({ prompt: "x", cwd, dirs: [note], write: true });
      expect(content).toMatchObject([{ text: expect.stringContaining(`M ${note}`) }]);
    } finally {
      delegator.shutdown();
    }
  });

  it("counts towards the limit, and stays out of a report about scratch output", async () => {
    const { cwd, note } = twoRoots();
    writeFileSync(path.join(cwd, "a"), "");
    const limited = await captureFileManifest([cwd, note], { maxFiles: 1 });
    expect([...limited.files.keys()].filter((file) => file === note)).toEqual([]);
    expect(limited.incompleteReason).toBe("more than 1 files in tracked roots");
    const scratchOnly = await captureFileManifest([cwd, note], {
      excludeDirs: [path.dirname(note)],
    });
    expect(scratchOnly.files.has(note)).toBe(false);
    expect(scratchOnly.incompleteReason).toBeUndefined();
  });

  it("leaves git's part of a report out", async () => {
    const { cwd, note } = twoRoots();
    expect(await captureGitBefore(note)).toBeUndefined();
    expect(await repoControl(note)).toEqual({ targets: [] });
    const before = await captureFileManifest([cwd]);
    writeFileSync(path.join(cwd, "new"), "");
    const after = await captureFileManifest([cwd], { previous: before });
    const { changedFiles } = await diffFileManifests(before, after, { cwd: note });
    expect(changedFiles).toMatchObject([{ path: "new", status: "added" }]);
  });

  it.runIf(process.platform !== "win32")("is followed when it is a link", async () => {
    const { cwd, note } = twoRoots();
    const link = path.join(scratch(), "link");
    symlinkSync(note, link);
    const before = await captureFileManifest([cwd, link]);
    writeFileSync(link, "after");
    const after = await captureFileManifest([cwd, link], { previous: before });
    const { changedFiles } = await diffFileManifests(before, after, { cwd });
    expect(changedFiles).toMatchObject([{ path: realpathSync(note), status: "modified" }]);
  });

  it.runIf(process.platform !== "win32").each(["link", "file"])(
    "names the new target of a %s only if the run wrote it",
    async (kind) => {
      const { cwd, note } = twoRoots();
      const [old, fresh] = ["old", "fresh"].map((n) => path.join(scratch(), n));
      writeFileSync(old!, "was there before");
      const root = path.join(scratch(), "root");
      if (kind === "link") symlinkSync(note, root);
      else writeFileSync(root, "");
      const before = await captureFileManifest([cwd, root]);
      const pointAt = async (target: string) => {
        rmSync(root);
        symlinkSync(target, root);
        const after = await captureFileManifest([cwd, root], { previous: before });
        const { changedFiles, reason } = await diffFileManifests(before, after, { cwd });
        // The report cannot be sure about a file outside the workspace, and says so.
        expect(reason).toBe("1 root(s) now lead to a file that was not looked at before the run");
        return changedFiles.map((f) => `${f.status} ${f.path}`).sort();
      };
      expect(await pointAt(old!)).toEqual([`modified ${root}`]);
      writeFileSync(fresh!, "");
      // As `cp -p` does: only the change time tells that the file is new.
      utimesSync(fresh!, 1_000_000_000, 1_000_000_000);
      expect(await pointAt(fresh!)).toEqual([`added ${fresh}`, `modified ${root}`]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "is reported when only a link on the way to its file changes",
    async () => {
      const { cwd } = twoRoots();
      const dir = scratch();
      const at = (...names: string[]) => path.join(dir, ...names);
      for (const version of ["v1", "v2"]) {
        mkdirSync(at(version));
        writeFileSync(at(version, "file"), version);
      }
      const point = (target: string) => {
        rmSync(at("current"), { force: true });
        symlinkSync(target, at("current"));
      };
      point("v1");
      const root = path.join(cwd, "root");
      symlinkSync(at("current", "file"), root);
      const before = await captureFileManifest([cwd, root]);
      const changes = async (from = before) => {
        const after = await captureFileManifest([cwd, root], { previous: from });
        const { changedFiles, reason } = await diffFileManifests(from, after, { cwd });
        return [changedFiles.map((f) => `${f.status} ${f.path}`), reason];
      };
      expect(await changes()).toEqual([[], undefined]);
      point("v2");
      const unseen = "1 root(s) now lead to a file that was not looked at before the run";
      expect(await changes()).toEqual([["modified root"], unseen]);
      point("nowhere");
      expect(await changes()).toEqual([["modified root"], undefined]);
      const broken = await captureFileManifest([cwd, root]);
      point("v2");
      expect(await changes(broken)).toEqual([["modified root"], unseen]);
      // The file itself came or went, and the root still leads to the same place.
      point("v1");
      rmSync(at("v1", "file"));
      expect(await changes()).toEqual([[`deleted ${at("v1", "file")}`], undefined]);
      const empty = await captureFileManifest([cwd, root]);
      writeFileSync(at("v1", "file"), "new");
      expect(await changes(empty)).toEqual([[`added ${at("v1", "file")}`], undefined]);
      // A file that the first scan did look at is no doubt, whatever its folder is called.
      writeFileSync(path.join(cwd, "file"), "");
      point("nowhere");
      const away = await captureFileManifest([cwd, root]);
      point(cwd);
      expect(await changes(away)).toEqual([["modified root"], undefined]);
      const other = path.join(scratch(), "cwd");
      symlinkSync(cwd, other);
      const linked = [other, path.join(other, "root")];
      point("nowhere");
      const from = await captureFileManifest(linked);
      point(cwd);
      const after = await captureFileManifest(linked, { previous: from });
      const summary = await diffFileManifests(from, after, { cwd: other });
      expect(summary.changedFiles).toMatchObject([{ path: "root", status: "modified" }]);
      expect(summary.changedFiles[0]!.afterHash).not.toBe(summary.changedFiles[0]!.beforeHash);
      expect(summary.reason).toBeUndefined();
    },
  );

  it.runIf(process.platform !== "win32").each([
    ["in the workspace", 0],
    ["outside of it", 0],
    ["in a workspace with too many files to hash again", 1_501],
  ])("is reported when it is %s and an untouched link leads elsewhere", async (where, files) => {
    const { cwd } = twoRoots();
    for (let i = 0; i < files; i++) writeFileSync(path.join(cwd, `f${i}`), "");
    const dir = scratch();
    for (const version of ["v1", "v2"]) {
      mkdirSync(path.join(dir, version));
      writeFileSync(path.join(dir, version, "file"), version);
    }
    const current = path.join(dir, "current");
    const base = where === "outside of it" ? scratch() : cwd;
    const [root, back] = ["root", "back"].map((n) => path.join(base, n));
    symlinkSync("v1", current);
    symlinkSync(path.join(current, "file"), root!);
    // This one leads to v1 wherever `current` leads.
    symlinkSync(`${current}/../v1/file`, back!);
    const roots = [cwd, root!, back!];
    const before = await captureFileManifest(roots);
    const changes = async () => {
      const after = await captureFileManifest(roots, { previous: before });
      const { changedFiles } = await diffFileManifests(before, after, { cwd });
      return changedFiles.map((f) => `${f.status} ${path.resolve(cwd, f.path)}`).sort();
    };
    expect(await changes()).toEqual([]);
    for (const target of ["v2", "current"]) {
      rmSync(current);
      symlinkSync(target, current);
      const lost = target === "current" ? [`modified ${back}`] : [];
      expect(await changes(), target).toEqual([...lost, `modified ${root}`]);
    }
  });

  it.runIf(process.platform !== "win32")("adds no doubt about a new file it leads to", async () => {
    const { cwd } = twoRoots();
    const root = path.join(cwd, "root");
    writeFileSync(root, "");
    const before = await captureFileManifest([cwd, root]);
    rmSync(root);
    writeFileSync(path.join(cwd, "new"), "");
    symlinkSync("new", root);
    const after = await captureFileManifest([cwd, root], { previous: before });
    const { changedFiles, reason } = await diffFileManifests(before, after, { cwd });
    expect(changedFiles.map((f) => `${f.status} ${f.path}`)).toEqual([
      "added new",
      "modified root",
    ]);
    expect(reason).toBeUndefined();
  });

  it.runIf(process.platform !== "win32")(
    "is not reported when it leads to scratch output, or when its folder leads nowhere",
    async () => {
      const { cwd } = twoRoots();
      const output = path.join(scratch(), "output");
      const root = path.join(cwd, "root");
      symlinkSync(output, root);
      const opts = { excludeDirs: [path.dirname(output)] };
      const changes = async (act: () => void, roots: string[]) => {
        const before = await captureFileManifest(roots, opts);
        act();
        const after = await captureFileManifest(roots, { ...opts, previous: before });
        const { changedFiles, reason } = await diffFileManifests(before, after, { cwd });
        return [changedFiles.map((f) => `${f.status} ${f.path}`), reason];
      };
      expect(await changes(() => writeFileSync(output, "x"), [cwd, root])).toEqual([[], undefined]);
      const file = path.join(cwd, "dir", "file");
      mkdirSync(path.dirname(file));
      writeFileSync(file, "");
      const loop = () => {
        rmSync(path.dirname(file), { recursive: true });
        symlinkSync("dir", path.dirname(file));
      };
      const lost = ["added dir", `deleted ${path.join("dir", "file")}`];
      expect(await changes(loop, [cwd, file])).toEqual([lost, undefined]);
    },
  );

  it("does not turn off the check of a read-only run", async () => {
    const { cwd, note } = twoRoots();
    const readOnlyRun = async (act: () => void, dirs = [note]) => {
      const agy = fakeAgy(() => {
        act();
        return { answer: "ok" };
      });
      const { delegator } = makeDelegator({ spawn: agy.spawn, snapshot: snapshotTree });
      try {
        const request = { tool: toolNamed("delegate"), args: { prompt: "x" }, timeoutSec: 30 };
        return (await delegator.run({ ...request, cwd, dirs })).wroteInReadOnlyMode;
      } finally {
        delegator.shutdown();
      }
    };
    const write = (file: string) => () => writeFileSync(file, "written by the run");
    expect(await readOnlyRun(() => {})).toBe(false);
    expect(await readOnlyRun(write(path.join(cwd, "new")))).toBe(true);
    expect(await readOnlyRun(write(note))).toBe(true);
    expect(await readOnlyRun(() => rmSync(note))).toBe(true);
    // Nothing is known about a root that is not there, but `cwd` is still looked at.
    expect(await readOnlyRun(() => {})).toBeUndefined();
    expect(await readOnlyRun(write(path.join(cwd, "newer")))).toBe(true);
    expect(await readOnlyRun(write(note))).toBe(true);
    const folder = scratch();
    expect(await readOnlyRun(() => rmSync(folder, { recursive: true }), [folder])).toBe(true);
  });

  it.runIf(process.platform !== "win32")(
    "counts as changed for a read-only run when only its link is left",
    async () => {
      const { note } = twoRoots();
      const link = path.join(scratch(), "link");
      symlinkSync(note, link);
      const before = await snapshotTree(link);
      rmSync(note);
      expect(treeChanged(before, await snapshotTree(link))).toBe(true);
    },
  );

  it("counts as changed only if somebody saw it before and after", () => {
    const seen = { method: "scan" as const, digest: "a" };
    const tooLarge = { method: "none" as const, exists: true };
    const missing = { method: "none" as const, exists: false };
    const locked = { method: "none" as const };
    expect(treeChanged(seen, missing)).toBe(true);
    expect(treeChanged(missing, seen)).toBe(true);
    expect(treeChanged(tooLarge, missing)).toBe(true);
    expect(treeChanged(missing, missing)).toBeUndefined();
    expect(treeChanged(missing, locked)).toBeUndefined();
    expect(treeChanged(locked, missing)).toBeUndefined();
    expect(treeChanged(seen, tooLarge)).toBeUndefined();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "counts as seen when it could not be read, but not below a locked folder",
    async () => {
      const parent = scratch();
      const [dir, missing] = ["dir", "missing"].map((n) => path.join(parent, n));
      mkdirSync(dir!, { mode: 0o000 });
      const [unread, absent] = [await snapshotTree(dir!), await snapshotTree(missing!)];
      expect([unread, absent]).toMatchObject([
        { method: "none", exists: true },
        { method: "none", exists: false },
      ]);
      chmodSync(parent, 0o000);
      try {
        const locked = await snapshotTree(missing!);
        expect(locked.exists).toBeUndefined();
        expect(treeChanged(absent, locked)).toBeUndefined();
      } finally {
        chmodSync(parent, 0o755);
      }
      rmdirSync(dir!);
      expect(treeChanged(unread, await snapshotTree(dir!))).toBe(true);
    },
  );

  it.each([
    ["the working directory is a file", process.execPath],
    ["agy is missing", path.join("no", "such", "agy")],
  ])("leaves no backup behind when %s, so the run never starts", async (_why, agyPath) => {
    const { cwd, note } = twoRoots();
    const cache = scratch();
    vi.stubEnv("XDG_CACHE_HOME", cache);
    writeFileSync(path.join(cwd, "kept"), "content");
    const { delegator } = makeDelegator({ cfg: { ...testConfig, agyPath } });
    try {
      const request = { tool: toolNamed("delegate"), args: { prompt: "x" }, timeoutSec: 30 };
      const at = agyPath === process.execPath ? note : cwd;
      await expect(
        delegator.run({ ...request, cwd: at, write: true, backup: true }),
      ).rejects.toMatchObject({ finishedReason: "not_started" });
    } finally {
      delegator.shutdown();
    }
    expect(readdirSync(path.join(cacheDir(), "backups"))).toEqual([]);
  });

  it.each([
    [true, false],
    [false, true],
  ])("drops the backup of a failed start only without an earlier process", async (ran, never) => {
    const collectWriteSummary = vi.fn(async () => undefined);
    await finalizeFailedDelegation({
      err: Object.assign(new Error("no agy"), { finishedReason: "not_started" }),
      turn1Completed: false,
      childSpawned: ran,
      aborted: false,
      plan: false,
      readOnly: undefined,
      beforeSnap: { method: "none" },
      fingerprint: async () => ({ method: "none" }),
      rollbackSteers: () => {},
      collectSeatbeltDenials: async () => undefined,
      collectWriteSummary,
      outputTarget: undefined,
      writeOutputFile: () => ({}),
      acceptedTurns: [],
      pendingScrubbed: "",
      lastStreamedText: "",
    });
    expect(collectWriteSummary.mock.calls).toEqual([[{ neverRan: never }]]);
  });

  it("is named in the error when it is the working directory", async () => {
    const { note } = twoRoots();
    const { cfg, delegator } = makeDelegator({ cfg: { ...testConfig, agyPath: process.execPath } });
    try {
      const run = createToolHandler(toolNamed("delegate"), cfg, delegator);
      const { content } = await run({ prompt: "x", cwd: note });
      expect(content).toMatchObject([
        { text: expect.stringContaining(`"${note}" is not a directory`) },
      ]);
    } finally {
      delegator.shutdown();
    }
  });

  it("is its own write lock when it took the place of a folder before git started", async () => {
    // The last one waits for a free place, so it is a file when its turn comes.
    const dirs = Array.from({ length: MAX_GIT_PROBES + 1 }, () => realpathSync(scratch()));
    const keys = resolveWriteLockKeys(dirs, undefined, undefined, "repo");
    for (const dir of dirs) {
      rmSync(dir, { recursive: true });
      writeFileSync(dir, "");
    }
    expect(await keys).toEqual([...dirs].sort());
  });

  it("reports a folder that the run turned into a file", async () => {
    const cwd = scratch();
    const extra = path.join(scratch(), "extra");
    mkdirSync(extra);
    writeFileSync(path.join(extra, "a"), "");
    const before = await captureFileManifest([cwd, extra]);
    rmSync(extra, { recursive: true });
    writeFileSync(extra, "");
    const after = await captureFileManifest([cwd, extra], { previous: before });
    const { changedFiles } = await diffFileManifests(before, after, { cwd });
    expect(changedFiles.map((f) => `${f.status} ${f.path}`)).toEqual([
      `added ${extra}`,
      `deleted ${path.join(extra, "a")}`,
    ]);
  });
});

describe("the paths a confined write run must not write", () => {
  it("leaves out a disabled hooks path, and never locks a folder that holds the workspace", async () => {
    const dir = repo();
    const usual = await lockedPaths([dir]);
    expect(usual).toContain(path.join(dir, ".git", "hooks"));
    git(dir, "config", "core.hooksPath", NULL_DEVICE);
    expect(await lockedPaths([dir])).toEqual(usual);
    for (const value of [dir, path.dirname(dir), "."]) {
      git(dir, "config", "core.hooksPath", value);
      const holder = path.resolve(dir, value);
      const extra = (await lockedPaths([dir])).filter((p) => !usual.includes(p));
      expect(extra, value).toContain(path.join(holder, "pre-commit"));
      expect(
        extra.every((p) => path.dirname(p) === holder && !existsSync(p)),
        value,
      ).toBe(true);
    }
    expect(await lockedPaths([scratch()])).toEqual([]);
  });

  it("includes what a link leads to, submodules and included files, but not the user's own files", async () => {
    const dir = repo();
    const base = path.dirname(dir);
    const script = path.join(dir, "src", "check.sh");
    writeFileSync(script, "exit 0\n");
    symlinkSync(script, path.join(dir, ".git", "hooks", "pre-commit"));
    const lib = repo(scratch());
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    git(dir, "config", "include.path", "../shared.gitconfig");
    git(dir, "worktree", "add", "-q", path.join(base, "lane"));
    vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(base, "own"));
    const locked = await lockedPaths([dir]);
    const inGit = (...rest: string[]) => path.join(dir, ".git", ...rest);
    expect(locked).toEqual(
      expect.arrayContaining([
        script,
        inGit("modules", "lib", "config"),
        inGit("modules", "lib", "hooks"),
        path.join(dir, "shared.gitconfig"),
      ]),
    );
    expect(locked).not.toContain(path.join(base, "own"));
    // `git worktree remove` has to delete it.
    expect(locked).not.toContain(inGit("worktrees", "lane", "commondir"));
    const { targets } = await repoControl(dir);
    expect(targets.map((t) => t.path)).toContain(inGit("worktrees", "lane", "commondir"));
  });

  it("opens what the caller named in write_paths, and nothing beside or around it", async () => {
    const dir = repo();
    const all = await controlLock([dir]);
    expect(all.exceptions).toEqual([]);
    expect(await controlLock([dir], [dir])).toEqual(all);
    const hooks = path.join(dir, ".git", "hooks");
    const hook = path.join(hooks, "pre-commit");
    expect(await controlLock([dir], [hook])).toEqual({ ...all, exceptions: [hook] });
    expect(await controlLock([dir], [hooks])).toEqual({
      paths: all.paths.filter((p) => p !== hooks),
      exceptions: [],
    });
    const spec = { scope: "paths" as const, allowedDirs: [], allowedFiles: [hook] };
    expect((await lockGitControl(spec, [dir], [hook])).spec.readonlyExceptions).toEqual([hook]);
    // `reference_dirs` win over `write_paths`.
    const reference = { ...spec, readonlyDirs: [hooks] };
    expect((await lockGitControl(reference, [dir], [hook])).spec).not.toHaveProperty(
      "readonlyExceptions",
    );
    // The caller can reach the same folder through a link.
    const link = path.join(path.dirname(dir), "link");
    symlinkSync(dir, link);
    expect(await lockedPaths([dir], [path.join(link, ".git", "config")])).toEqual(
      all.paths.filter((p) => p !== path.join(dir, ".git", "config")),
    );
  });

  it("cover the submodules of a linked worktree, but not those of another worktree", async () => {
    const dir = repo();
    addSubmodule(dir, "lib");
    const lane = path.join(path.dirname(dir), "lane");
    git(dir, "worktree", "add", "-q", lane);
    git(lane, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    const hooks = path.join(dir, ".git", "worktrees", "lane", "modules", "lib", "hooks");
    expect(await lockedPaths([lane])).toContain(hooks);
    // `git worktree remove` has to delete it.
    expect(await lockedPaths([dir])).not.toContain(hooks);
    expect((await repoControl(dir)).targets.map((t) => t.path)).toContain(hooks);
  });

  it("cover the hooks folder and the include that a submodule configures", async () => {
    const dir = repo();
    addSubmodule(dir, "lib");
    const lib = path.join(dir, "lib");
    git(lib, "config", "core.hooksPath", "../team-hooks");
    git(lib, "config", "include.path", "extra");
    const module = path.join(dir, ".git", "modules", "lib");
    expect(await lockedPaths([dir])).toEqual(
      expect.arrayContaining([path.join(dir, "team-hooks"), path.join(module, "extra")]),
    );
    // Only the names of hooks, or the submodule itself could not be written.
    git(lib, "config", "core.hooksPath", ".");
    const locked = await lockedPaths([dir]);
    expect(locked).toContain(path.join(lib, "pre-commit"));
    expect(locked).not.toContain(lib);
  });

  it("cover a hooks folder that comes with another branch", async () => {
    const dir = repo();
    git(dir, "config", "includeIf.onbranch:topic.path", "../topic.gitconfig");
    git(dir, "config", "-f", path.join(dir, "topic.gitconfig"), "core.hooksPath", "topic-hooks");
    const locked = await lockedPaths([dir]);
    expect(locked).toContain(path.join(dir, "topic.gitconfig"));
    expect(locked).toContain(path.join(dir, "topic-hooks"));
  });

  it("use one lock for the submodules when there are too many to lock each", async () => {
    const dir = repo();
    const modules = path.join(dir, ".git", "modules");
    const add = (i: number) => {
      mkdirSync(path.join(modules, `m${i}`), { recursive: true });
      writeFileSync(path.join(modules, `m${i}`, "HEAD"), "ref: refs/heads/main\n");
    };
    for (let i = 1; i <= 100; i++) add(i);
    const each = await lockedPaths([dir]);
    expect(each).toContain(path.join(modules, "m100", "hooks"));
    expect(each).not.toContain(modules);
    add(101);
    const one = await controlLock([dir], [path.join(modules, "m7"), path.join(modules, "m8", "x")]);
    expect(one.paths.filter((p) => p.startsWith(modules))).toEqual([modules]);
    expect(one.exceptions).toEqual([path.join(modules, "m8", "x")]);
    const reported = (await repoControl(dir)).targets.map((t) => t.path);
    expect(reported).toContain(path.join(modules, "m101", "hooks"));
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "say when a path can be missing, and refuse the run when confinement is required",
    async () => {
      const dir = repo();
      const hooks = path.join(dir, ".git", "hooks");
      const agy = fakeAgy({ answer: "ok" });
      const run = async (writeConfinement: "workspace" | "require") => {
        const { delegator } = makeDelegator({
          spawn: agy.spawn,
          cfg: { ...testConfig, writeConfinement },
          timing: FAST_TIMING,
          confinement: {
            available: true,
            wrap: (file, args) => ({ file, args }),
            wrapWrite: (file, args) => ({ file, args }),
          },
        });
        const args = { prompt: "x" };
        try {
          return await delegator.run({
            tool: toolNamed("delegate"),
            args,
            cwd: dir,
            write: true,
            timeoutSec: 30,
          });
        } finally {
          delegator.shutdown();
        }
      };
      expect((await run("require")).writeSummary?.scope).toBe("enforced (workspace)");
      expect(agy.runs).toHaveLength(1);
      chmodSync(hooks, 0o000);
      try {
        expect((await run("workspace")).writeSummary?.scope).toBe(
          "enforced (workspace); git hooks and configuration locked only in part " +
            "(a folder of git hooks or submodules could not be read)",
        );
        await expect(run("require")).rejects.toMatchObject({
          message: expect.stringMatching(/AGY_WRITE_CONFINEMENT=require .* only in part/),
          finishedReason: "not_started",
        });
        expect(agy.runs).toHaveLength(2);
      } finally {
        chmodSync(hooks, 0o755);
      }
    },
  );

  it("reaches the sandbox of a write run", async () => {
    const dir = repo();
    const specs: WriteConfinementSpec[] = [];
    const { delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "ok" }).spawn,
      cfg: { ...testConfig, writeConfinement: "workspace" },
      timing: FAST_TIMING,
      confinement: {
        available: true,
        wrap: (file, args) => ({ file, args }),
        wrapWrite: (file, args, spec) => {
          specs.push(spec);
          return { file, args };
        },
      },
    });
    try {
      await delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "x" },
        cwd: dir,
        write: true,
        referenceDirs: [path.join(dir, "src")],
        timeoutSec: 30,
      });
    } finally {
      delegator.shutdown();
    }
    expect(specs).toHaveLength(1);
    expect(specs[0]!.readonlyDirs).toEqual([path.join(dir, "src"), ...(await lockedPaths([dir]))]);
  });

  it.runIf(process.platform === "darwin" && existsSync(SANDBOX_EXEC))(
    "holds in the real macOS sandbox, while a commit still works",
    async () => {
      const dir = repo();
      const confinement = sandboxConfinement([], { writableDirs: [] });
      const spec = { scope: "workspace" as const, allowedDirs: [dir], allowedFiles: [] };
      const sh = (script: string, readonlyDirs?: string[], readonlyExceptions?: string[]) => {
        const cmd = confinement.wrapWrite!("/bin/sh", ["-c", script], {
          ...spec,
          ...(readonlyDirs ? { readonlyDirs } : {}),
          ...(readonlyExceptions ? { readonlyExceptions } : {}),
        });
        return spawnSync(cmd.file, cmd.args, { cwd: dir, env: gitEnv, encoding: "utf8" });
      };
      const attacks = {
        hook: "echo x > .git/hooks/pre-commit",
        config: "git config alias.st '!echo planted'",
        redirect: "echo ../evil > .git/commondir",
        swap: "mv .git .git-old",
        swapHooks: "mv .git/hooks .git/hooks-old",
      };
      const locked = await lockedPaths([dir]);
      for (const [name, script] of Object.entries(attacks)) {
        expect(sh(script, locked).status, `${name} with the lock`).not.toBe(0);
      }
      expect(existsSync(path.join(dir, ".git", "hooks", "pre-commit"))).toBe(false);
      expect(existsSync(path.join(dir, ".git", "commondir"))).toBe(false);

      const commit = sh(
        "echo two >> src/a.txt && git add src/a.txt && git commit -q -m second && git switch -q -c topic",
        locked,
      );
      expect(commit.stderr).toBe("");
      expect(commit.status).toBe(0);
      expect(git(dir, "log", "-1", "--format=%s")).toBe("second");

      // The README tells a caller to name these two files for `git config`.
      const named = [".git/config", ".git/config.lock"].map((p) => path.join(dir, p));
      expect(sh(attacks.config, await lockedPaths([dir], named)).status).toBe(0);
      expect(git(dir, "config", "alias.st")).toBe("!echo planted");

      // One hook that the caller named opens neither another hook nor the folder.
      const hook = await controlLock([dir], [path.join(dir, ".git", "hooks", "pre-push")]);
      const plant = (name: string) => `echo x > .git/hooks/${name}`;
      expect(sh(plant("pre-push"), hook.paths, hook.exceptions).status).toBe(0);
      expect(sh(plant("pre-commit"), hook.paths, hook.exceptions).status).not.toBe(0);
      expect(sh(attacks.swapHooks, hook.paths, hook.exceptions).status).not.toBe(0);

      // Without the lock each attack lands, so the refusals above come from it.
      for (const [name, script] of Object.entries(attacks)) {
        expect(sh(script).status, `${name} without the lock`).toBe(0);
        if (name === "swap") renameSync(path.join(dir, ".git-old"), path.join(dir, ".git"));
        if (name === "redirect") rmSync(path.join(dir, ".git", "commondir"));
      }
    },
  );
});
