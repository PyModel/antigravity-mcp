// A run that plants a git hook or changes git's configuration gets its code run by
// the user's next git command. Both change trackers must show it.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { controlLock, gitConfigState } from "../src/git-control.js";
import { withGitEnv } from "../src/git-safe.js";
import { renderWriteSummaryLines } from "../src/render-ops.js";
import { combineSnapshots, snapshotTree, treeChanged } from "../src/worktree.js";
import { createPreRunBackup } from "../src/write-backup.js";
import { captureFileManifest } from "../src/write-tracker.js";
import {
  addSubmodule,
  git,
  plantHook,
  repo,
  scratch,
  useGitScratch,
  watch,
} from "./git-scratch.js";

useGitScratch();

describe("a change to what git executes is never reported as a clean run", () => {
  it("shows a planted hook and a changed configuration", async () => {
    const dir = repo();
    const seen = await watch(dir, () => {
      plantHook(path.join(dir, ".git"));
      git(dir, "config", "alias.st", "!echo planted");
    });
    expect(seen.changed.sort()).toEqual([
      `added ${path.join(".git", "hooks", "pre-commit")}`,
      `modified ${path.join(".git", "config")}`,
    ]);
    expect(seen.treeChanged).toBe(true);
  });

  it("shows a hook that only became executable, and one that was removed", async () => {
    const dir = repo();
    plantHook(path.join(dir, ".git"));
    plantHook(path.join(dir, ".git"), "pre-push");
    chmodSync(path.join(dir, ".git", "hooks", "pre-commit"), 0o644);
    const seen = await watch(dir, () => {
      chmodSync(path.join(dir, ".git", "hooks", "pre-commit"), 0o755);
      rmSync(path.join(dir, ".git", "hooks", "pre-push"));
    });
    expect(seen.changed.sort()).toEqual([
      `deleted ${path.join(".git", "hooks", "pre-push")}`,
      `mode_changed ${path.join(".git", "hooks", "pre-commit")}`,
    ]);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers the repository of a subdirectory", async () => {
    const dir = repo();
    const seen = await watch(path.join(dir, "src"), () => plantHook(path.join(dir, ".git")));
    expect(seen.changed).toEqual([`added ${path.join(dir, ".git", "hooks", "pre-commit")}`]);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers the repository that git finds behind a linked workspace", async () => {
    const dir = repo();
    const outer = repo();
    const inPlain = path.join(scratch(), "link");
    const inRepo = path.join(outer, "link");
    for (const [i, link] of [inPlain, inRepo].entries()) {
      symlinkSync(path.join(dir, "src"), link, "dir");
      const hook = path.join(dir, ".git", "hooks", `hook-${i}`);
      const seen = await watch(link, () => plantHook(path.join(dir, ".git"), `hook-${i}`));
      expect(seen.changed, link).toEqual([`added ${hook}`]);
      expect(seen.treeChanged, link).toBe(true);
      expect((await controlLock([link])).paths.sort(), link).toEqual(
        (await controlLock([path.join(dir, "src")])).paths.sort(),
      );
    }
    // A link to the repository itself keeps the caller's spelling.
    const whole = path.join(scratch(), "whole");
    symlinkSync(dir, whole, "dir");
    const seen = await watch(whole, () => plantHook(path.join(dir, ".git"), "last"));
    expect(seen.changed).toEqual([`added ${path.join(".git", "hooks", "last")}`]);
  });

  it("locks the hooks and configuration of a bare repository", async () => {
    const dir = path.join(scratch(), "bare");
    git(scratch(), "clone", "-q", "--bare", repo(), dir);
    const { paths, unknown } = await controlLock([dir]);
    expect(paths).toEqual(
      expect.arrayContaining(["config", "hooks"].map((f) => path.join(dir, f))),
    );
    expect(unknown).toBeUndefined();
    const seen = await watch(dir, () => git(dir, "config", "alias.st", "!echo planted"));
    expect(seen.changed).toEqual(["modified config"]);
  });

  it("locks what the `.git` of a checked-out submodule is or points with", async () => {
    const dir = repo();
    addSubmodule(dir, "absorbed");
    // A clone that is added in place keeps its own git directory.
    const own = path.join(dir, "own");
    git(dir, "clone", "-q", repo(), own);
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "./own", "own");
    git(dir, "commit", "-q", "-m", "own");
    git(own, "config", "core.hooksPath", "../shared-hooks");
    for (const root of [dir, path.join(dir, "src")]) {
      const { paths, unknown } = await controlLock([root]);
      expect(paths, root).toEqual(
        expect.arrayContaining([
          path.join(dir, "absorbed", ".git"),
          path.join(own, ".git", "hooks"),
          path.join(own, ".git", "config"),
        ]),
      );
      expect(paths, root).toContain(path.join(dir, "shared-hooks"));
      // A commit in the submodule has to stay possible.
      expect(paths, root).not.toContain(path.join(own, ".git"));
      expect(unknown, root).toBeUndefined();
    }
  });

  it("covers the shared repository of a linked worktree, and the files that point to it", async () => {
    const dir = repo();
    const lane = path.join(path.dirname(dir), "lane");
    git(dir, "worktree", "add", "-q", lane);
    const hook = await watch(lane, () => plantHook(path.join(dir, ".git")));
    expect(hook.changed).toEqual([`added ${path.join(dir, ".git", "hooks", "pre-commit")}`]);
    expect(hook.treeChanged).toBe(true);

    const evil = path.join(path.dirname(dir), "evil");
    git(path.dirname(dir), "clone", "-q", "--bare", dir, evil);
    const moved = await watch(lane, () =>
      writeFileSync(path.join(lane, ".git"), `gitdir: ${evil}\n`),
    );
    expect(moved.changed).toContain("modified .git");
    expect(moved.treeChanged).toBe(true);
  });

  it("shows a `commondir` that sends git to another configuration", async () => {
    const dir = repo();
    const evil = path.join(path.dirname(dir), "evil");
    git(path.dirname(dir), "clone", "-q", "--bare", dir, evil);
    git(evil, "config", "alias.st", "!echo planted");
    const seen = await watch(dir, () => writeFileSync(path.join(dir, ".git", "commondir"), evil));
    // Proof that git follows it, so this is worth a report.
    expect(git(dir, "config", "alias.st")).toBe("!echo planted");
    expect(seen.changed).toContain(`added ${path.join(".git", "commondir")}`);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers a hooks directory outside the workspace, and a nested repository", async () => {
    const dir = repo();
    const shared = path.join(path.dirname(dir), "team-hooks");
    mkdirSync(shared);
    git(dir, "config", "core.hooksPath", shared);
    const nested = path.join(dir, "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q");
    const seen = await watch(dir, () => {
      writeFileSync(path.join(shared, "post-checkout"), "echo planted\n");
      plantHook(path.join(nested, ".git"));
    });
    expect(seen.changed.sort()).toEqual([
      `added ${path.join(shared, "post-checkout")}`,
      `added ${path.join("vendor", "lib", ".git", "hooks", "pre-commit")}`,
    ]);
    const nestedOnly = await watch(dir, () => plantHook(path.join(nested, ".git"), "pre-push"));
    expect(nestedOnly.treeChanged).toBe(true);
  });

  it("covers a hooks path of a nested repository, and one that holds the workspace", async () => {
    const dir = repo();
    const nested = path.join(dir, "vendor");
    mkdirSync(nested);
    git(nested, "init", "-q");
    const shared = path.join(path.dirname(dir), "team-hooks");
    mkdirSync(shared);
    git(nested, "config", "core.hooksPath", shared);
    git(dir, "config", "core.hooksPath", "..");
    const seen = await watch(dir, () => {
      writeFileSync(path.join(shared, "pre-push"), "echo planted\n");
      writeFileSync(path.join(path.dirname(dir), "pre-commit"), "echo planted\n");
      writeFileSync(path.join(path.dirname(dir), "notes.txt"), "not a hook\n");
    });
    expect(seen.changed.sort()).toEqual([
      `added ${path.join(path.dirname(dir), "pre-commit")}`,
      `added ${path.join(shared, "pre-push")}`,
    ]);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers another worktree from the main checkout, and the main checkout from a worktree", async () => {
    const dir = repo();
    git(dir, "config", "extensions.worktreeConfig", "true");
    const lane = path.join(path.dirname(dir), "lane");
    git(dir, "worktree", "add", "-q", lane);
    const admin = path.join(".git", "worktrees", "lane");
    const evil = path.join(dir, ".git", "evil");
    git(path.dirname(dir), "clone", "-q", "--bare", dir, evil);

    const moved = await watch(dir, () => {
      writeFileSync(path.join(dir, admin, "commondir"), "../../evil\n");
      writeFileSync(path.join(dir, admin, "config.worktree"), "[alias]\n\tst = !echo planted\n");
    });
    expect(moved.changed.sort()).toEqual([
      `added ${path.join(admin, "config.worktree")}`,
      `modified ${path.join(admin, "commondir")}`,
    ]);
    expect(moved.treeChanged).toBe(true);
    writeFileSync(path.join(dir, admin, "commondir"), "../..\n");

    const main = path.join(dir, ".git", "config.worktree");
    const fromLane = await watch(lane, () =>
      writeFileSync(main, "[alias]\n\tst = !echo planted\n"),
    );
    expect(git(dir, "config", "alias.st")).toBe("!echo planted");
    expect(fromLane.changed).toEqual([`added ${main}`]);
    expect(fromLane.treeChanged).toBe(true);
  });

  it("covers the hooks and configuration of a submodule", async () => {
    const dir = repo();
    const lib = repo(scratch());
    git(dir, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    git(dir, "commit", "-q", "-m", "submodule");
    const module = path.join(".git", "modules", "vendor", "lib");
    const seen = await watch(dir, () => {
      plantHook(path.join(dir, module));
      git(path.join(dir, "vendor", "lib"), "config", "alias.st", "!echo planted");
    });
    expect(seen.changed.sort()).toEqual([
      `added ${path.join(module, "hooks", "pre-commit")}`,
      `modified ${path.join(module, "config")}`,
    ]);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers the submodules of a linked worktree, from there and from the main checkout", async () => {
    const dir = repo();
    addSubmodule(dir, "lib");
    const lane = path.join(path.dirname(dir), "lane");
    git(dir, "worktree", "add", "-q", lane);
    git(lane, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    const module = path.join(dir, ".git", "worktrees", "lane", "modules", "lib");
    // From a subdirectory, so that only the shared repository can lead there.
    for (const [i, cwd] of [path.join(lane, "src"), path.join(dir, "src")].entries()) {
      const seen = await watch(cwd, () => plantHook(module, `hook-${i}`));
      expect(seen.changed, cwd).toEqual([`added ${path.join(module, "hooks", `hook-${i}`)}`]);
      expect(seen.treeChanged, cwd).toBe(true);
    }
  });

  it("covers a hooks folder that every repository has for itself", async () => {
    const own = path.join(scratch(), "own");
    writeFileSync(own, "[core]\n\thooksPath = .git/team-hooks\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", own);
    const dir = repo();
    addSubmodule(dir, "lib");
    const plain = path.join(scratch(), "plain");
    for (const root of [dir, plain]) {
      const nested = path.join(root, "vendor");
      mkdirSync(nested, { recursive: true });
      git(nested, "init", "-q");
      const hooks = path.join("vendor", ".git", "team-hooks");
      mkdirSync(path.join(root, hooks));
      const seen = await watch(root, () => writeFileSync(path.join(root, hooks, "pre-push"), "x"));
      expect(seen.changed, root).toEqual([`added ${path.join(hooks, "pre-push")}`]);
      expect(seen.treeChanged, root).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "does not vouch for hooks and configuration that it cannot read",
    async () => {
      const dir = repo();
      plantHook(path.join(dir, ".git"));
      const hooks = path.join(dir, ".git", "hooks");
      for (const [closed, mode] of [
        [path.join(hooks, "pre-commit"), 0o755],
        [hooks, 0o755],
      ] as const) {
        chmodSync(closed, 0o000);
        try {
          const seen = await watch(dir, () => {});
          expect(seen.summary.reason, closed).toMatch(/git hooks?.* could not be read/);
          expect(seen.treeChanged, closed).toBeUndefined();
        } finally {
          chmodSync(closed, mode);
        }
      }
      expect((await watch(dir, () => {})).treeChanged).toBe(false);
    },
  );

  it("keeps a change in one root when it cannot read another", () => {
    const tree = (...control: { digest: string; unknown?: string }[]) => ({
      method: "git" as const,
      digest: "same",
      control: control.map((c) => ({ ...c, worktrees: {} })),
    });
    const late = { digest: "?", unknown: "late" };
    expect(treeChanged(tree(late, { digest: "a" }), tree(late, { digest: "b" }))).toBe(true);
    expect(treeChanged(tree(late, { digest: "a" }), tree(late, { digest: "a" }))).toBeUndefined();
    expect(treeChanged(tree({ digest: "a" }), tree({ digest: "a" }))).toBe(false);
  });

  it("does not copy the user's own configuration into the backup of a run", async () => {
    const dir = repo();
    const base = path.dirname(dir);
    const own = path.join(base, "own");
    writeFileSync(own, "[user]\n\tsigningKey = secret\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", own);
    const copied = async (includePaths: string[]) => {
      const manifest = await captureFileManifest([dir], { includePaths });
      expect([...manifest.files.keys()]).toContain(own);
      const env = { XDG_CACHE_HOME: path.join(base, "cache") };
      const backup = await createPreRunBackup("run_own", manifest, env);
      return [...backup!.copied.keys()].map((file) => path.resolve(dir, file));
    };
    const usual = await copied([]);
    expect(usual).toContain(path.join(dir, ".git", "config"));
    expect(usual).not.toContain(own);
    // A file that the caller asked to write is theirs to get back.
    expect(await copied([own])).toContain(own);
  });

  it("covers an included configuration and the user's own", async () => {
    const dir = repo();
    const shared = path.join(dir, ".git", "shared.inc");
    const other = path.join(path.dirname(dir), "topic.inc");
    writeFileSync(shared, "[user]\n\tname = x\n");
    git(dir, "config", "include.path", "shared.inc");
    git(dir, "config", "includeIf.onbranch:topic.path", other);
    const own = path.join(scratch(), "gitconfig");
    vi.stubEnv("GIT_CONFIG_GLOBAL", own);
    const planted = "[alias]\n\tst = !echo planted\n";
    const seen = await watch(dir, () => {
      writeFileSync(shared, planted);
      writeFileSync(other, planted);
      writeFileSync(own, planted);
    });
    expect(seen.changed.sort()).toEqual(
      [`added ${other}`, `added ${own}`, `modified ${path.join(".git", "shared.inc")}`].sort(),
    );
    expect(seen.treeChanged).toBe(true);
  });

  it("sees through a link: a changed hook or configuration behind it is a change", async () => {
    const dir = repo();
    const base = path.dirname(dir);
    const config = path.join(dir, ".git", "config");
    renameSync(config, path.join(base, "real-config"));
    symlinkSync(path.join(base, "real-config"), config);
    writeFileSync(path.join(base, "check.sh"), "exit 0\n");
    symlinkSync(path.join(base, "check.sh"), path.join(dir, ".git", "hooks", "pre-commit"));
    const seen = await watch(dir, () => {
      git(dir, "config", "-f", path.join(base, "real-config"), "alias.st", "!echo planted");
      writeFileSync(path.join(base, "check.sh"), "echo planted\n");
    });
    expect(seen.changed.sort()).toEqual([
      `modified ${path.join(".git", "config")}`,
      `modified ${path.join(".git", "hooks", "pre-commit")}`,
    ]);
    expect(seen.treeChanged).toBe(true);
  });

  it("covers a nested repository below a folder named in write_paths", async () => {
    const dir = repo();
    const nested = path.join(dir, "vendor", "lib");
    mkdirSync(nested, { recursive: true });
    git(nested, "init", "-q");
    for (const includeOnly of [true, false]) {
      const hook = `pre-${includeOnly ? "commit" : "push"}`;
      const seen = await watch(dir, () => plantHook(path.join(nested, ".git"), hook), {
        includePaths: [path.join(dir, "vendor")],
        includeOnly,
      });
      expect(seen.changed).toEqual([`added ${path.join("vendor", "lib", ".git", "hooks", hook)}`]);
    }
  });

  it("does not call the outer repository deleted after `git init` in the workspace", async () => {
    const dir = repo();
    plantHook(path.join(dir, ".git"));
    const src = path.join(dir, "src");
    const seen = await watch(src, () => git(src, "init", "-q"));
    expect(seen.changed).toEqual([`added ${path.join(".git", "config")}`]);

    // Nor does it call the user's own files, which only a repository brings in, new.
    const plain = scratch();
    const own = path.join(scratch(), "gitconfig");
    writeFileSync(own, `[core]\n\thooksPath = ${path.join(dir, ".git", "hooks")}\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", own);
    const started = await watch(plain, () => git(plain, "init", "-q"));
    expect(started.changed).toEqual([`added ${path.join(".git", "config")}`]);
    expect(started.treeChanged).toBe(true);
  });

  it("knows the configuration that a new worktree gets from the worktree it is made in", async () => {
    const dir = repo();
    const at = (name: string) => path.join(path.dirname(dir), name);
    git(dir, "config", "extensions.worktreeConfig", "true");
    git(dir, "worktree", "add", "-q", at("lane"));
    git(at("lane"), "config", "--worktree", "alias.own", "status");
    // Git leaves this one out of the copy.
    const common = path.join(dir, ".git");
    writeFileSync(
      path.join(common, "config.worktree"),
      "[core]\n\tbare = true\n[alias]\n\tm = log\n",
    );
    const add = (name: string, from = common) =>
      git(at("lane"), `--git-dir=${from}`, "worktree", "add", "-q", at(name));
    for (const from of [path.join(common, "worktrees", "lane"), common]) {
      const name = `from-${path.basename(from)}`;
      const made = await watch(at("lane"), () => void add(name, from));
      expect(
        readFileSync(path.join(common, "worktrees", name, "config.worktree"), "utf8"),
      ).toContain("alias");
      expect(made.changed).toEqual([]);
      expect(made.treeChanged).toBe(false);
    }

    // Two planted files that are equal do not vouch for each other.
    const planted = ["one", "two"].map((name) =>
      path.join(dir, ".git", "worktrees", name, "config.worktree"),
    );
    const seen = await watch(dir, () => {
      for (const [i, file] of planted.entries()) {
        add(["one", "two"][i]!);
        writeFileSync(file, "[alias]\n\tst = !echo planted\n");
      }
    });
    expect(seen.changed.sort()).toEqual(planted.map((file) => `added ${path.relative(dir, file)}`));
  });

  it("reports a copied configuration in a worktree that was already there", async () => {
    const dir = repo();
    const lane = path.join(path.dirname(dir), "lane");
    git(dir, "worktree", "add", "-q", lane);
    git(dir, "config", "extensions.worktreeConfig", "true");
    const common = path.join(dir, ".git", "config.worktree");
    writeFileSync(common, "[alias]\n\tst = !echo own\n");
    const copy = path.join(".git", "worktrees", "lane", "config.worktree");
    const seen = await watch(dir, () => copyFileSync(common, path.join(dir, copy)));
    expect(seen.changed).toEqual([`added ${copy}`]);
    expect(seen.treeChanged).toBe(true);
    const gone = await watch(dir, () => rmSync(path.join(dir, copy)));
    expect(gone.changed).toEqual([`deleted ${copy}`]);
  });

  it("looks past a folder that only has the file names of a repository", async () => {
    const dir = repo();
    const inner = path.join(dir, "inner");
    for (const name of ["objects", "refs"]) mkdirSync(path.join(inner, name), { recursive: true });
    writeFileSync(path.join(inner, "HEAD"), "a page title\n");
    const seen = await watch(inner, () => plantHook(path.join(dir, ".git")));
    expect(seen.changed).toEqual([`added ${path.join(dir, ".git", "hooks", "pre-commit")}`]);
    expect((await controlLock([inner])).paths).toContain(path.join(dir, ".git", "hooks"));
  });

  it("knows a bare repository by every HEAD that git takes", async () => {
    const dir = path.join(scratch(), "bare");
    git(path.dirname(dir), "init", "-q", "--bare", dir);
    for (const head of ["ref: refs/heads/none\n", "ABCDEF0123".repeat(4), "abcdef0123".repeat(4)]) {
      writeFileSync(path.join(dir, "HEAD"), head);
      expect((await controlLock([dir])).paths, head).toContain(path.join(dir, "hooks"));
    }
  });

  it.skipIf(process.platform === "win32")("does not wait for a pipe named HEAD", async () => {
    const dir = path.join(repo(), "inner");
    for (const name of ["objects", "refs"]) mkdirSync(path.join(dir, name), { recursive: true });
    execFileSync("mkfifo", [path.join(dir, "HEAD")]);
    expect((await controlLock([dir])).paths).toContain(path.join(dir, "..", ".git", "hooks"));
  });

  it.skipIf(process.platform === "win32")(
    "visits a checkout once when links in the index lead back to it",
    async () => {
      const dir = repo();
      const head = git(dir, "rev-parse", "HEAD");
      writeFileSync(path.join(dir, ".gitmodules"), "");
      for (const name of ["a", "b", "c", "d", "e"]) {
        git(dir, "update-index", "--add", "--cacheinfo", `160000,${head},${name}`);
        symlinkSync(".", path.join(dir, name));
      }
      const { paths, unknown } = await controlLock([dir]);
      expect(unknown).toBeUndefined();
      expect(paths).toContain(path.join(dir, ".git", "hooks"));
    },
  );

  it("does not keep an answer that a broken session environment gave", async () => {
    const plain = Buffer.from("[core]\n\tkept = 1\n");
    const more = Buffer.from(`${plain.toString()}[branch "x"]\n\tdescription = note\n`);
    const broken = { ...process.env, GIT_CONFIG_COUNT: "not a number" };
    expect(await withGitEnv(broken, () => gitConfigState(plain))).toMatch(/^raw:/);
    expect(await gitConfigState(plain)).toBe(await gitConfigState(more));
  });

  it("does not vouch for a workspace that a new repository was made around", async () => {
    const base = scratch();
    const inner = path.join(base, "inner");
    mkdirSync(inner);
    const seen = await watch(inner, () => {
      git(base, "init", "-q");
      plantHook(path.join(base, ".git"));
    });
    expect(seen.summary.reason).toMatch(/now belongs to another git repository/);
    expect(seen.treeChanged).toBe(true);
    expect((await watch(inner, () => {})).summary.reason).toBeUndefined();
  });

  it("covers a hook in a huge hooks directory, and does not vouch for the files past the limit", async () => {
    const dir = repo();
    const shared = path.join(path.dirname(dir), "team-hooks");
    mkdirSync(path.join(shared, "deps"), { recursive: true });
    for (let i = 0; i < 1_050; i++) writeFileSync(path.join(shared, "deps", `${i}.js`), "x");
    writeFileSync(path.join(shared, "pre-commit"), "exit 0\n");
    git(dir, "config", "core.hooksPath", shared);
    const seen = await watch(dir, () =>
      writeFileSync(path.join(shared, "pre-commit"), "echo planted\n"),
    );
    expect(seen.changed).toEqual([`modified ${path.join(shared, "pre-commit")}`]);
    expect(seen.summary.reason).toMatch(/too many files in a git hooks directory/);
    expect(seen.treeChanged).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")(
    "does not hang on a FIFO in place of a git file",
    async () => {
      const dir = repo();
      mkdirSync(path.join(dir, "vendor"));
      const seen = await watch(dir, () => {
        execFileSync("mkfifo", [path.join(dir, "vendor", ".git")]);
        execFileSync("mkfifo", [path.join(dir, ".git", "hooks", "pre-commit")]);
      });
      expect(seen.treeChanged).toBe(true);
      expect(seen.changed).toContain(`added ${path.join("vendor", ".git")}`);
    },
    30_000,
  );

  it("still shows a hook when the tree has more files than the scan takes", async () => {
    const dir = repo();
    for (let i = 0; i < 5; i++) writeFileSync(path.join(dir, `f${i}.txt`), "x");
    const seen = await watch(dir, () => plantHook(path.join(dir, ".git")), { maxFiles: 2 });
    expect(seen.summary.reason).toMatch(/more than 2 files/);
    expect(seen.changed).toEqual([`added ${path.join(".git", "hooks", "pre-commit")}`]);
  });

  it("warns about a hook in a tree it cannot fingerprint, and in one of several roots", async () => {
    const dir = repo();
    const other = path.join(scratch(), "plain");
    mkdirSync(other);
    const snap = async (uncovered: boolean) => {
      const own = await snapshotTree(dir);
      const { digest: _digest, ...bare } = own;
      const first = uncovered ? { ...bare, method: "none" as const, reason: "too large" } : own;
      return combineSnapshots([await snapshotTree(other), first]);
    };
    const [covered, uncovered] = [await snap(false), await snap(true)];
    expect(treeChanged(uncovered, await snap(true))).toBeUndefined();
    plantHook(path.join(dir, ".git"));
    expect(treeChanged(covered, await snap(false))).toBe(true);
    expect(treeChanged(uncovered, await snap(true))).toBe(true);
  });

  it("stays quiet about ordinary git work", async () => {
    const dir = repo();
    const origin = path.join(path.dirname(dir), "origin.git");
    git(path.dirname(dir), "clone", "-q", "--bare", dir, origin);
    git(dir, "remote", "add", "origin", origin);
    git(dir, "push", "-q", "-u", "origin", "main");
    // Git copies this file into every new worktree.
    git(dir, "config", "extensions.worktreeConfig", "true");
    git(dir, "config", "--worktree", "core.sparseCheckout", "false");
    const before = readFileSync(path.join(dir, ".git", "config"), "utf8");
    git(dir, "worktree", "add", "-q", path.join(path.dirname(dir), "old-lane"));
    const seen = await watch(dir, () => {
      git(dir, "branch", "--track", "topic", "origin/main");
      git(dir, "branch", "fix/#12");
      git(dir, "push", "-q", "-u", "origin", "fix/#12");
      git(dir, "config", "branch.topic.vscode-merge-base", "origin/main");
      git(dir, "config", "remote.origin.gh-resolved", "base");
      git(dir, "branch", "-D", "topic");
      git(dir, "worktree", "add", "-q", path.join(path.dirname(dir), "new-lane"), "main~0");
      git(dir, "worktree", "remove", path.join(path.dirname(dir), "old-lane"));
      git(dir, "fetch", "-q");
      git(dir, "gc", "-q");
      writeFileSync(path.join(dir, ".git", "hooks", "pre-commit.sample"), "never runs");
    });
    expect(readFileSync(path.join(dir, ".git", "config"), "utf8")).not.toBe(before);
    expect(seen.changed).toEqual([]);
    expect(seen.treeChanged).toBe(false);
  });

  it("redacts a credential in the name of a changed file before the name is clipped", () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    // The clip falls inside the token, so what is left of it no longer looks like one.
    const name = `${"d/".repeat(140)}${token}`;
    const file = { path: name, status: "added" as const, afterHash: "0".repeat(64) };
    const text = renderWriteSummaryLines({ changedFiles: [file], totalChanged: 1 }).join("\n");
    expect(text).toContain("redacted");
    expect(text).not.toContain("ghp_");
  });

  it("names the dependency and build folders it did not scan", async () => {
    const dir = repo();
    writeFileSync(path.join(dir, ".gitignore"), "node_modules\ndist\n");
    mkdirSync(path.join(dir, "node_modules", "x"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "x", "index.js"), "old");
    const { summary } = await watch(dir, () => {
      writeFileSync(path.join(dir, "node_modules", "x", "index.js"), "new");
      mkdirSync(path.join(dir, "dist"));
    });
    expect(summary.unscannedDirs).toEqual(["node_modules", "dist"]);
    const text = renderWriteSummaryLines(summary).join("\n");
    expect(text).toContain("changed files: none");
    expect(text).toContain("not scanned: node_modules, dist");
  });

  it("does not call a dependency folder unscanned when write_paths names it", async () => {
    const dir = repo();
    const base = path.dirname(dir);
    mkdirSync(path.join(dir, "node_modules"));
    mkdirSync(path.join(dir, "venv", "lib"), { recursive: true });
    mkdirSync(path.join(base, "elsewhere"));
    symlinkSync(path.join(base, "elsewhere"), path.join(dir, "dist"));
    // Whole, in part, and as a link that the scan does not follow.
    const includePaths = ["node_modules", path.join("venv", "lib"), "dist"];
    const { summary, changed } = await watch(
      dir,
      () => writeFileSync(path.join(dir, "node_modules", "x.js"), "new"),
      { includePaths },
    );
    expect(changed).toEqual([`added ${path.join("node_modules", "x.js")}`]);
    expect(summary.unscannedDirs?.sort()).toEqual(["dist", "venv"]);
  });
});
