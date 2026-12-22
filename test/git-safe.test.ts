// The bridge runs git itself, outside the sandbox and in repositories an agent wrote.
// It must not run what they configure, must not take a hidden change for branch work,
// and must keep a confined write run away from git's own files.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SANDBOX_EXEC, sandboxConfinement, type WriteConfinementSpec } from "../src/confine.js";
import { gitConfigState, lockedControlPaths, repoControl } from "../src/git-control.js";
import { withoutRepositoryFilters } from "../src/git-safe.js";
import { captureGitAfter, captureGitBefore } from "../src/git-truth.js";
import { snapshotTree } from "../src/worktree.js";
import { git, gitEnv, repo, scratch, useGitScratch, watch } from "./git-scratch.js";
import {
  fakeAgy,
  FAST_TIMING,
  makeDelegator,
  NULL_DEVICE,
  testConfig,
  toolNamed,
} from "./support.js";

useGitScratch();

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

    const clone = path.join(scratch(), "clone");
    git(path.dirname(clone), "clone", "-q", dir, clone);
    expect((await watch(clone, () => {})).treeChanged).toBe(false);
    const planted = await watch(clone, () => writeFileSync(path.join(clone, "lib", "x"), "x"));
    expect(planted.treeChanged).toBe(true);
  });
});

describe("the paths a confined write run must not write", () => {
  it("leaves out a disabled hooks path, and never locks a folder that holds the workspace", async () => {
    const dir = repo();
    const usual = await lockedControlPaths([dir]);
    expect(usual).toContain(path.join(dir, ".git", "hooks"));
    git(dir, "config", "core.hooksPath", NULL_DEVICE);
    expect(await lockedControlPaths([dir])).toEqual(usual);
    for (const value of [dir, path.dirname(dir), "."]) {
      git(dir, "config", "core.hooksPath", value);
      const holder = path.resolve(dir, value);
      const extra = (await lockedControlPaths([dir])).filter((p) => !usual.includes(p));
      expect(extra, value).toContain(path.join(holder, "pre-commit"));
      expect(
        extra.every((p) => path.dirname(p) === holder && !existsSync(p)),
        value,
      ).toBe(true);
    }
    expect(await lockedControlPaths([scratch()])).toEqual([]);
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
    const locked = await lockedControlPaths([dir]);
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

  it("leaves out what the caller named in write_paths, but not for a whole workspace", async () => {
    const dir = repo();
    const all = await lockedControlPaths([dir]);
    expect(await lockedControlPaths([dir], [dir])).toEqual(all);
    const hooks = path.join(dir, ".git", "hooks");
    expect(await lockedControlPaths([dir], [path.join(hooks, "pre-commit")])).toEqual(
      all.filter((p) => p !== hooks),
    );
    // The caller can reach the same folder through a link.
    const link = path.join(path.dirname(dir), "link");
    symlinkSync(dir, link);
    expect(await lockedControlPaths([dir], [path.join(link, ".git", "config")])).toEqual(
      all.filter((p) => p !== path.join(dir, ".git", "config")),
    );
  });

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
    expect(specs[0]!.readonlyDirs).toEqual([
      path.join(dir, "src"),
      ...(await lockedControlPaths([dir])),
    ]);
  });

  it.runIf(process.platform === "darwin" && existsSync(SANDBOX_EXEC))(
    "holds in the real macOS sandbox, while a commit still works",
    async () => {
      const dir = repo();
      const confinement = sandboxConfinement([], { writableDirs: [] });
      const spec = { scope: "workspace" as const, allowedDirs: [dir], allowedFiles: [] };
      const sh = (script: string, readonlyDirs?: string[]) => {
        const cmd = confinement.wrapWrite!("/bin/sh", ["-c", script], {
          ...spec,
          ...(readonlyDirs ? { readonlyDirs } : {}),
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
      const locked = await lockedControlPaths([dir]);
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
      expect(sh(attacks.config, await lockedControlPaths([dir], named)).status).toBe(0);
      expect(git(dir, "config", "alias.st")).toBe("!echo planted");

      // Without the lock each attack lands, so the refusals above come from it.
      for (const [name, script] of Object.entries(attacks)) {
        expect(sh(script).status, `${name} without the lock`).toBe(0);
        if (name === "swap") renameSync(path.join(dir, ".git-old"), path.join(dir, ".git"));
        if (name === "redirect") rmSync(path.join(dir, ".git", "commondir"));
      }
    },
  );
});
