// Closes mutation gaps in src/sandbox-profiles.ts: which directories each write profile
// opens, and which forged git metadata a linked-worktree carve-out must refuse.
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  resolveLinkedWorktreeCarveOuts,
  resolveWriteProfileCarveOuts,
  type WriteProfile,
} from "../src/sandbox-profiles.js";
import { NULL_DEVICE } from "./support.js";

const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const HOME = "/Users/tester";
const NONE = { dirs: [], files: [] };
const sorted = (c: { dirs: string[]; files: string[] }) => ({
  dirs: [...c.dirs].sort(),
  files: [...c.files].sort(),
});

/** Everything a profile opens with no environment overrides. Wider is an escape, narrower breaks builds. */
const DEFAULTS: Record<"go" | "node" | "rust" | "python" | "docker", typeof NONE | object> = {
  go: {
    dirs: [`${HOME}/.cache/go-build`, `${HOME}/Library/Caches/go-build`, `${HOME}/go/pkg`],
    files: [],
  },
  node: {
    dirs: [
      `${HOME}/.bun/install/cache`,
      `${HOME}/.cache/node`,
      `${HOME}/.npm`,
      `${HOME}/.pnpm-store`,
      `${HOME}/Library/Caches/Yarn`,
      `${HOME}/Library/Caches/pnpm`,
    ],
    files: [],
  },
  rust: {
    dirs: [`${HOME}/.cargo/git`, `${HOME}/.cargo/registry`],
    files: [`${HOME}/.cargo/.package-cache`, `${HOME}/.cargo/.package-cache-lock`],
  },
  python: {
    dirs: [
      `${HOME}/.cache/pip`,
      `${HOME}/.cache/uv`,
      `${HOME}/Library/Caches/pip`,
      `${HOME}/Library/Caches/uv`,
    ],
    files: [],
  },
  docker: {
    dirs: [`${HOME}/.colima`, `${HOME}/.docker`, `${HOME}/.orbstack/run`],
    files: ["/private/var/run/docker.sock", "/var/run/docker.sock"],
  },
};

describe("write profiles open exactly their own caches", () => {
  it.each(Object.entries(DEFAULTS))("%s", (profile, want) => {
    expect(sorted(resolveWriteProfileCarveOuts([profile as WriteProfile], {}, HOME))).toEqual(want);
  });

  it("caches never opens a daemon socket, and no profile opens nothing", () => {
    const caches = resolveWriteProfileCarveOuts(["caches"], {}, HOME);
    expect(caches.files.filter((f) => f.endsWith(".sock"))).toEqual([]);
    expect(caches.dirs).not.toContain(`${HOME}/.docker`);
    expect(resolveWriteProfileCarveOuts([], {}, HOME)).toEqual(NONE);
  });

  it("sockets adds PostgreSQL to docker, and ignores a PGHOST that is a host name", () => {
    const got = resolveWriteProfileCarveOuts(["sockets"], { PGHOST: "db.example.com" }, HOME);
    expect([...got.dirs].sort()).toEqual(
      [
        "/private/var/run/postgresql",
        `${HOME}/.colima`,
        `${HOME}/.docker`,
        `${HOME}/.orbstack/run`,
        `${HOME}/Library/Application Support/Postgres`,
        "/var/run/postgresql",
      ].sort(),
    );
  });

  it("honours each tool's own cache variable", () => {
    const env = {
      GOMODCACHE: "/c/gomod",
      GOPATH: "/c/gopath",
      npm_config_cache: "/c/npm-lower",
      NPM_CONFIG_CACHE: "/c/npm-upper",
      PNPM_HOME: "/c/pnpm",
      YARN_CACHE_FOLDER: "/c/yarn",
      UV_CACHE_DIR: "/c/uv",
      PIP_CACHE_DIR: "/c/pip",
      CARGO_HOME: "/c/cargo",
    };
    const custom = resolveWriteProfileCarveOuts(["caches"], env, HOME).dirs.filter((d) =>
      d.startsWith("/c/"),
    );
    expect(custom.sort()).toEqual([
      "/c/cargo/git",
      "/c/cargo/registry",
      "/c/gomod",
      "/c/gopath/pkg",
      "/c/npm-lower",
      "/c/npm-upper",
      "/c/pip",
      "/c/pnpm",
      "/c/uv",
      "/c/yarn",
    ]);
  });

  it("never lets a variable open the filesystem root or the home directory, in either spelling", () => {
    const base = tempDir("agy-home-");
    const realHome = path.join(base, "real");
    const home = path.join(base, "home");
    mkdirSync(realHome);
    symlinkSync(realHome, home);
    for (const bad of ["/", home, realHome, `${home}/`, " "]) {
      const env = Object.fromEntries(
        ["GOCACHE", "GOMODCACHE", "GOPATH", "npm_config_cache", "PNPM_HOME", "CARGO_HOME"]
          .concat(["UV_CACHE_DIR", "PIP_CACHE_DIR", "PGHOST", "XDG_RUNTIME_DIR"])
          .map((k) => [k, bad]),
      );
      const got = resolveWriteProfileCarveOuts(["caches", "sockets"], env, home);
      const clean = resolveWriteProfileCarveOuts(["caches", "sockets"], {}, home);
      expect(sorted(got), bad).toEqual(sorted(clean));
    }
  });

  it("opens only an absolute unix DOCKER_HOST socket, plus its real path", () => {
    const base = tempDir("agy-dock-");
    const real = path.join(base, "real.sock");
    const link = path.join(base, "docker.sock");
    writeFileSync(real, "");
    symlinkSync(real, link);
    const files = (DOCKER_HOST: string) =>
      resolveWriteProfileCarveOuts(["docker"], { DOCKER_HOST }, HOME).files.filter(
        (f) => !f.endsWith("/var/run/docker.sock"),
      );
    expect(files(` unix://${link} `).sort()).toEqual([link, real].sort());
    expect(files("unix:///no/such.sock")).toEqual(["/no/such.sock"]);
    for (const bad of ["tcp://10.0.0.1:2375/x", "ssh://u//etc", "unix://relative.sock", "unix:///"])
      expect(files(bad), bad).toEqual([]);
  });
});

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
const git = (cwd: string, args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, stdio: "pipe" });

/** Someone else's repository with a linked worktree: valid git metadata the workspace must not reach. */
function victimRepo() {
  const base = tempDir("agy-victim-");
  const repo = path.join(base, "repo");
  const wt = path.join(base, "wt");
  mkdirSync(repo);
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", "init"]);
  git(repo, ["worktree", "add", "-q", "-b", "lane", wt]);
  const common = path.join(repo, ".git");
  return {
    base,
    repo,
    wt,
    common,
    admin: path.join(common, "worktrees", "wt"),
  };
}

describe("linked-worktree carve-outs refuse another repository's metadata", () => {
  it("refuses a .git file that names another worktree's admin dir", () => {
    const v = victimRepo();
    const ws = tempDir("agy-ws-");
    writeFileSync(path.join(ws, ".git"), `gitdir: ${v.admin}\n`);
    expect(resolveLinkedWorktreeCarveOuts([ws])).toEqual(NONE);
    // Control: the same metadata is accepted from the worktree it belongs to.
    expect(resolveLinkedWorktreeCarveOuts([v.wt]).dirs).toContain(v.admin);
  });

  it("refuses a .git symlink to another worktree's .git file", () => {
    const v = victimRepo();
    const ws = tempDir("agy-ws-");
    symlinkSync(path.join(v.wt, ".git"), path.join(ws, ".git"));
    expect(resolveLinkedWorktreeCarveOuts([ws])).toEqual(NONE);
  });

  it("refuses a workspace-made admin dir whose commondir names another repository", () => {
    const v = victimRepo();
    const ws = tempDir("agy-ws-");
    const admin = path.join(ws, "worktrees", "fake");
    cpSync(v.admin, admin, { recursive: true });
    writeFileSync(path.join(ws, ".git"), `gitdir: ${admin}\n`);
    writeFileSync(path.join(admin, "gitdir"), `${path.join(ws, ".git")}\n`);
    writeFileSync(path.join(admin, "commondir"), `${v.common}\n`);
    const got = resolveLinkedWorktreeCarveOuts([ws]);
    expect(got.files).toEqual([]);
    expect(got.dirs.filter((d) => !d.startsWith(ws))).toEqual([]);
  });

  it("opens logs/refs but not the rest of logs, hooks, or config", () => {
    const v = victimRepo();
    const got = resolveLinkedWorktreeCarveOuts([v.wt]);
    expect(sorted(got)).toEqual({
      dirs: [
        v.admin,
        ...["logs/refs", "objects", "refs"].map((d) => path.join(v.common, d)),
      ].sort(),
      files: ["packed-refs", "packed-refs.lock"].map((f) => path.join(v.common, f)),
    });
  });

  it("keeps packed-refs writable once it exists, unless it is a symlink out of the repository", () => {
    const v = victimRepo();
    const packed = path.join(v.common, "packed-refs");
    git(v.repo, ["pack-refs", "--all"]);
    expect(resolveLinkedWorktreeCarveOuts([v.wt]).files).toContain(packed);
    rmSync(packed);
    symlinkSync(path.join(v.base, "elsewhere"), packed);
    expect(resolveLinkedWorktreeCarveOuts([v.wt]).files).not.toContain(packed);
  });

  it("finds the worktree from a subdirectory, so a run started there can still commit", () => {
    const v = victimRepo();
    const sub = path.join(v.wt, "packages", "a");
    mkdirSync(sub, { recursive: true });
    const want = resolveLinkedWorktreeCarveOuts([v.wt]);
    expect(want.dirs).not.toEqual([]);
    expect(resolveLinkedWorktreeCarveOuts([sub])).toEqual(want);
    const link = path.join(path.dirname(v.wt), "link-to-package");
    symlinkSync(sub, link);
    expect(resolveLinkedWorktreeCarveOuts([link])).toEqual(want);
  });
});
