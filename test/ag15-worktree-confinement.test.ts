// AG-15: write_scope: "workspace" automatically carves out linked git worktree
// metadata (without exposing hooks/config or serializing parallel worktree locks),
// supports opt-in build-cache/socket write_profiles, and supports external report
// folders via scratch_dir/writable_dirs.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";
import { SANDBOX_EXEC, sandboxConfinement } from "../src/confine.js";
import { writeConfinementPlanFor } from "../src/delegation-policy.js";
import {
  resolveLinkedWorktreeCarveOuts,
  resolveWriteProfileCarveOuts,
} from "../src/sandbox-profiles.js";
import { resolveWriteLockKeys } from "../src/write-lock.js";
import { NULL_DEVICE, testConfig, toolNamed } from "./support.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

// The host's git config must not leak in: a global `commit.gpgsign = true` makes
// `git commit` write a signing buffer to $TMPDIR, which the confined E2E denies.
const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
}

function makeMainAndWorktrees() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag15-")));
  dirs.push(base);
  const mainRepo = path.join(base, "main");
  const wt1 = path.join(base, "wt1");
  const wt2 = path.join(base, "wt2");
  mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, ["init", "-b", "main"]);
  writeFileSync(path.join(mainRepo, "a.txt"), "init\n");
  git(mainRepo, ["add", "a.txt"]);
  git(mainRepo, ["commit", "-m", "initial"]);
  git(mainRepo, ["worktree", "add", "-b", "lane-1", wt1]);
  git(mainRepo, ["worktree", "add", "-b", "lane-2", wt2]);
  return { base, mainRepo, wt1: realpathSync(wt1), wt2: realpathSync(wt2) };
}

describe("AG-15: linked worktree carve-outs and write_profiles", () => {
  it("resolves linked worktree gitdir and scoped common-dir write targets without exposing hooks or sibling worktrees", () => {
    const { mainRepo, wt1, wt2 } = makeMainAndWorktrees();
    const commonDir = realpathSync(path.join(mainRepo, ".git"));
    const wt1GitDir = realpathSync(path.join(commonDir, "worktrees", "wt1"));
    const wt2GitDir = realpathSync(path.join(commonDir, "worktrees", "wt2"));

    const carves = resolveLinkedWorktreeCarveOuts([wt1]);
    expect(carves.dirs).toContain(wt1GitDir);
    expect(carves.dirs).toContain(path.join(commonDir, "objects"));
    expect(carves.dirs).toContain(path.join(commonDir, "refs"));
    expect(carves.dirs).toContain(path.join(commonDir, "logs", "refs"));
    expect(carves.files).toContain(path.join(commonDir, "packed-refs"));
    expect(carves.files).toContain(path.join(commonDir, "packed-refs.lock"));

    // Must never carve out hooks, config, main working tree, or another lane's worktree gitdir.
    expect(carves.dirs).not.toContain(commonDir);
    expect(carves.dirs).not.toContain(path.join(commonDir, "hooks"));
    expect(carves.dirs).not.toContain(wt2GitDir);
    expect(carves.dirs).not.toContain(mainRepo);
    expect(wt2).not.toBe(wt1);
  });

  it("keeps parallel linked worktree write-lock keys disjoint even with gitdir and build-cache carve-outs", async () => {
    const { wt1, wt2 } = makeMainAndWorktrees();
    const confinement = sandboxConfinement();

    const plan1 = writeConfinementPlanFor(
      {
        tool: toolNamed("delegate"),
        args: { prompt: "lane 1" },
        cwd: wt1,
        write: true,
        writeScope: "workspace",
        writeProfiles: ["go"],
        timeoutSec: 60,
      },
      [wt1],
      testConfig,
      confinement,
    );
    const plan2 = writeConfinementPlanFor(
      {
        tool: toolNamed("delegate"),
        args: { prompt: "lane 2" },
        cwd: wt2,
        write: true,
        writeScope: "workspace",
        writeProfiles: ["go"],
        timeoutSec: 60,
      },
      [wt2],
      testConfig,
      confinement,
    );

    expect(plan1.label).toBe("enforced (workspace; profiles: go)");
    expect(plan1.spec?.allowedDirs.some((d) => d.endsWith(path.join("worktrees", "wt1")))).toBe(
      true,
    );
    expect(plan1.spec?.allowedDirs.some((d) => d.includes("go-build"))).toBe(true);

    // Write locks come strictly from allowedPaths (not shared .git/objects or GOCACHE).
    const keys1 = await resolveWriteLockKeys([wt1], undefined, plan1, "overlap");
    const keys2 = await resolveWriteLockKeys([wt2], undefined, plan2, "overlap");
    expect(keys1).toEqual([wt1]);
    expect(keys2).toEqual([wt2]);
  });

  it("resolves a relative cache path of the session where agy runs, not where the bridge does", () => {
    const { wt1 } = makeMainAndWorktrees();
    const env = { GOCACHE: "cache", GOPATH: path.join("..", "gopath"), CARGO_HOME: "cargo" };
    const plan = writeConfinementPlanFor(
      {
        tool: toolNamed("delegate"),
        args: { prompt: "build" },
        cwd: wt1,
        write: true,
        writeScope: "workspace",
        writeProfiles: ["go", "rust"],
        timeoutSec: 60,
        client: { env },
      },
      [wt1],
      testConfig,
      sandboxConfinement(),
    );
    expect(plan.spec?.allowedDirs).toEqual(
      expect.arrayContaining([
        path.join(wt1, "cache"),
        path.join(path.dirname(wt1), "gopath", "pkg"),
        path.join(wt1, "cargo", "registry"),
      ]),
    );
    const fromBridge = plan.spec?.allowedDirs.filter((d) => d.startsWith(process.cwd() + path.sep));
    expect(fromBridge).toEqual([]);
  });

  it("parses AGY_WRITE_PROFILES and rejects unknown profile names", () => {
    const cfg = loadConfig({ AGY_WRITE_PROFILES: "go, node, docker" });
    expect(cfg.writeProfiles).toEqual(["go", "node", "docker"]);
    expect(() => loadConfig({ AGY_WRITE_PROFILES: "go,bogus" })).toThrow(ConfigError);

    const carves = resolveWriteProfileCarveOuts(
      ["caches", "docker"],
      { GOCACHE: "/custom/go-cache", DOCKER_HOST: "unix:///custom/docker.sock" },
      "/Users/tester",
    );
    expect(carves.dirs).toContain("/custom/go-cache");
    expect(carves.dirs).toContain("/Users/tester/.npm");
    expect(carves.dirs).toContain("/Users/tester/.cargo/registry");
    expect(carves.dirs).toContain("/Users/tester/.cache/uv");
    expect(carves.files).toContain("/custom/docker.sock");
    expect(carves.files).toContain("/var/run/docker.sock");
    // Dangerous env values (root or bare home) must be ignored.
    const unsafe = resolveWriteProfileCarveOuts(
      ["go"],
      { GOCACHE: "/", GOMODCACHE: "/Users/tester" },
      "/Users/tester",
    );
    expect(unsafe.dirs).not.toContain("/");
    expect(unsafe.dirs).not.toContain("/Users/tester");
  });

  it.skipIf(process.platform !== "darwin" || !existsSync(SANDBOX_EXEC))(
    "macOS E2E: confined linked worktree allows git add/commit and external report dir while blocking .git/hooks and main repo",
    () => {
      const { base, mainRepo, wt1 } = makeMainAndWorktrees();
      const reportsDir = path.join(base, "external-reports");
      mkdirSync(reportsDir, { recursive: true });

      // Exclude tmpdir from baseWritableDirs so Seatbelt denies writes outside wt1/reportsDir/carve-outs!
      const confinement = sandboxConfinement([], { writableDirs: [] });
      const plan = writeConfinementPlanFor(
        {
          tool: toolNamed("delegate"),
          args: { prompt: "commit in worktree" },
          cwd: wt1,
          writableDirs: [reportsDir],
          write: true,
          writeScope: "workspace",
          timeoutSec: 60,
        },
        [wt1],
        testConfig,
        confinement,
      );
      expect(plan.spec).toBeDefined();

      // 1. Edit inside worktree, write external report, git add, and git commit ALL succeed under Seatbelt.
      const okCmd = confinement.wrapWrite!(
        "/bin/sh",
        [
          "-c",
          `echo "updated" > "${path.join(wt1, "a.txt")}" && ` +
            `echo "report ok" > "${path.join(reportsDir, "lane1.md")}" && ` +
            `git add a.txt && git commit -m "confined worktree commit"`,
        ],
        plan.spec!,
      );
      execFileSync(okCmd.file, okCmd.args, { cwd: wt1, env: gitEnv, stdio: "pipe" });
      expect(git(wt1, ["log", "-1", "--format=%s"])).toBe("confined worktree commit");
      expect(existsSync(path.join(reportsDir, "lane1.md"))).toBe(true);

      // 2. Writing into mainRepo/.git/hooks or mainRepo/a.txt is STILL blocked by Seatbelt.
      const hookAttempt = confinement.wrapWrite!(
        "/bin/sh",
        ["-c", `echo bad > "${path.join(mainRepo, ".git", "hooks", "pwn")}"`],
        plan.spec!,
      );
      expect(() =>
        execFileSync(hookAttempt.file, hookAttempt.args, { cwd: wt1, stdio: "pipe" }),
      ).toThrow();

      const mainAttempt = confinement.wrapWrite!(
        "/bin/sh",
        ["-c", `echo bad > "${path.join(mainRepo, "a.txt")}"`],
        plan.spec!,
      );
      expect(() =>
        execFileSync(mainAttempt.file, mainAttempt.args, { cwd: wt1, stdio: "pipe" }),
      ).toThrow();
    },
  );
});
