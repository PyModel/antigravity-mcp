import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  unavailableConfinement,
  type Confinement,
  type WriteConfinementSpec,
} from "../src/confine.js";
import { ConfigError, loadConfig, type Config } from "../src/config.js";
import type { Delegator } from "../src/delegation.js";
import { canonical } from "../src/egress.js";
import { MAX_GIT_PROBES, resolveWriteLockKeys } from "../src/write-lock.js";
import { fakeAgy, FAST_TIMING, fixtureGit, makeDelegator, toolNamed } from "./support.js";

const temps: string[] = [];
function tempDir(prefix = "agy-write-lock-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function initGitRepo(prefix = "agy-write-lock-repo-"): string {
  const repo = tempDir(prefix);
  fixtureGit(repo, ["init", "-q"]);
  return repo;
}

function fakeEnforcedConfinement(wrappedSpecs?: WriteConfinementSpec[]): Confinement {
  return {
    available: true,
    mode: "workspace",
    wrap(file, args) {
      return { file, args };
    },
    wrapWrite(file, args, spec) {
      wrappedSpecs?.push(spec);
      return { file, args };
    },
  };
}

const liveDelegators: Delegator[] = [];
afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface RunSpec {
  cwd: string;
  prompt: string;
  dirs?: string[];
  writePaths?: string[];
  writableDirs?: string[];
  writeScope?: "workspace" | "paths" | "unrestricted";
}

async function measurePeakWriteConcurrency(
  runs: [RunSpec, RunSpec],
  opts: {
    confinement?: Confinement;
    cfg?: Partial<Config>;
    expectConcurrent?: boolean;
  } = {},
): Promise<number> {
  let active = 0;
  let peak = 0;
  let releaseBoth!: () => void;
  const bothStarted = new Promise<void>((r) => (releaseBoth = r));

  const agy = fakeAgy(() => {
    active++;
    peak = Math.max(peak, active);
    if (active >= 2) releaseBoth();
    const hold = opts.expectConcurrent
      ? Promise.race([bothStarted, new Promise<void>((r) => setTimeout(r, 3_000))]).finally(() => {
          active--;
        })
      : new Promise<void>((r) =>
          setTimeout(() => {
            active--;
            r();
          }, 60),
        );
    return { answer: "ok", hold };
  });

  const { delegator } = makeDelegator({
    spawn: agy.spawn,
    confinement: opts.confinement,
    cfg: { maxConcurrency: 4, maxWriteConcurrency: 4, ...opts.cfg },
  });
  liveDelegators.push(delegator);

  await Promise.all(
    runs.map((r) =>
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: r.prompt },
        cwd: r.cwd,
        ...(r.dirs ? { dirs: r.dirs } : {}),
        ...(r.writePaths ? { writePaths: r.writePaths } : {}),
        ...(r.writableDirs ? { writableDirs: r.writableDirs } : {}),
        ...(r.writeScope ? { writeScope: r.writeScope } : {}),
        write: true,
        timeoutSec: 60,
      }),
    ),
  );
  return peak;
}

describe("write lock overlap and confinement scoping", () => {
  it("runs disjoint write_paths in the same git repo concurrently under enforced confinement", async () => {
    const repo = initGitRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "export const b = 2;\n");

    const specs: WriteConfinementSpec[] = [];
    const peak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit a", writePaths: ["src/a.ts"] },
        { cwd: repo, prompt: "edit b", writePaths: ["src/b.ts"] },
      ],
      { confinement: fakeEnforcedConfinement(specs), expectConcurrent: true },
    );

    expect(specs.map((s) => s.scope)).toEqual(["paths", "paths"]);
    expect(peak).toBe(2);
  });

  it("serializes overlapping write_paths (dir and dir/file) under enforced confinement", async () => {
    const repo = initGitRepo();
    mkdirSync(path.join(repo, "dir"), { recursive: true });
    writeFileSync(path.join(repo, "dir", "file.ts"), "export const x = 1;\n");

    const peak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit dir", writePaths: ["dir"] },
        { cwd: repo, prompt: "edit file", writePaths: ["dir/file.ts"] },
      ],
      { confinement: fakeEnforcedConfinement() },
    );

    expect(peak).toBe(1);
  });

  it("serializes disjoint write_paths when they share a writable_dirs scratch directory", async () => {
    const repo = initGitRepo();
    const scratch = tempDir("agy-shared-scratch-");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "a\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "b\n");

    const peak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit a", writePaths: ["src/a.ts"], writableDirs: [scratch] },
        { cwd: repo, prompt: "edit b", writePaths: ["src/b.ts"], writableDirs: [scratch] },
      ],
      { confinement: fakeEnforcedConfinement() },
    );

    expect(peak).toBe(1);
  });

  it("runs disjoint workspace cwd subfolders in the same git repo concurrently when enforced", async () => {
    const repo = initGitRepo();
    const subA = path.join(repo, "pkg-a");
    const subB = path.join(repo, "pkg-b");
    mkdirSync(subA);
    mkdirSync(subB);

    const specs: WriteConfinementSpec[] = [];
    const peak = await measurePeakWriteConcurrency(
      [
        { cwd: subA, prompt: "work in pkg-a", writeScope: "workspace" },
        { cwd: subB, prompt: "work in pkg-b", writeScope: "workspace" },
      ],
      { confinement: fakeEnforcedConfinement(specs), expectConcurrent: true },
    );

    expect(specs.map((s) => s.scope)).toEqual(["workspace", "workspace"]);
    expect(peak).toBe(2);

    const nestedPeak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "work in repo root", writeScope: "workspace" },
        { cwd: subA, prompt: "work in pkg-a", writeScope: "workspace" },
      ],
      { confinement: fakeEnforcedConfinement() },
    );
    expect(nestedPeak).toBe(1);
  });

  it("serializes same-repo writes via git toplevel when confinement is unavailable or unrestricted", async () => {
    const repo = initGitRepo();
    const subA = path.join(repo, "pkg-a");
    const subB = path.join(repo, "pkg-b");
    mkdirSync(subA);
    mkdirSync(subB);
    writeFileSync(path.join(subA, "a.ts"), "a\n");
    writeFileSync(path.join(subB, "b.ts"), "b\n");

    const unavailable = unavailableConfinement("sandbox unavailable on Linux");

    const pathsUnenforcedPeak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit a", writePaths: ["pkg-a/a.ts"] },
        { cwd: repo, prompt: "edit b", writePaths: ["pkg-b/b.ts"] },
      ],
      { confinement: unavailable },
    );
    expect(pathsUnenforcedPeak).toBe(1);

    const workspaceUnenforcedPeak = await measurePeakWriteConcurrency(
      [
        { cwd: subA, prompt: "work in a", writeScope: "workspace" },
        { cwd: subB, prompt: "work in b", writeScope: "workspace" },
      ],
      { confinement: unavailable },
    );
    expect(workspaceUnenforcedPeak).toBe(1);

    // Even with confinement available, unrestricted runs fall back to git-toplevel locking.
    const unrestrictedPeak = await measurePeakWriteConcurrency(
      [
        { cwd: subA, prompt: "unrestricted a", writeScope: "unrestricted" },
        { cwd: subB, prompt: "unrestricted b", writeScope: "unrestricted" },
      ],
      { confinement: fakeEnforcedConfinement() },
    );
    expect(unrestrictedPeak).toBe(1);

    // A confined write and an unrestricted write in the same repo still serialize.
    const mixedPeak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "confined a", writePaths: ["pkg-a/a.ts"] },
        { cwd: subB, prompt: "unrestricted b", writeScope: "unrestricted" },
      ],
      { confinement: fakeEnforcedConfinement() },
    );
    expect(mixedPeak).toBe(1);
  });

  it("honors AGY_WRITE_LOCK=repo (serializes disjoint paths) and AGY_WRITE_LOCK=off (allows identical paths)", async () => {
    const repo = initGitRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "a\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "b\n");

    const repoModePeak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit a", writePaths: ["src/a.ts"] },
        { cwd: repo, prompt: "edit b", writePaths: ["src/b.ts"] },
      ],
      {
        confinement: fakeEnforcedConfinement(),
        cfg: { writeLock: "repo" },
      },
    );
    expect(repoModePeak).toBe(1);

    const offModePeak = await measurePeakWriteConcurrency(
      [
        { cwd: repo, prompt: "edit same 1", writePaths: ["src/a.ts"] },
        { cwd: repo, prompt: "edit same 2", writePaths: ["src/a.ts"] },
      ],
      {
        confinement: fakeEnforcedConfinement(),
        cfg: { writeLock: "off" },
        expectConcurrent: true,
      },
    );
    expect(offModePeak).toBe(2);
  });

  it("does not count write-lock wait time against the waiting run's timeout_sec", async () => {
    const repo = initGitRepo();
    writeFileSync(path.join(repo, "shared.ts"), "export const v = 0;\n");

    let markRun1Started!: () => void;
    const run1Started = new Promise<void>((r) => (markRun1Started = r));
    let releaseRun1!: () => void;
    const holdRun1 = new Promise<void>((r) => (releaseRun1 = r));
    let run2SpawnedAt: number | undefined;

    const agy = fakeAgy((args) => {
      const promptArg = args.find((a) => a.startsWith("--print=")) ?? "";
      if (promptArg.includes("first writer")) {
        markRun1Started();
        return { answer: "run 1 ok", hold: holdRun1 };
      }
      run2SpawnedAt = Date.now();
      return {
        answer: "run 2 ok",
        hold: new Promise<void>((r) => setTimeout(r, 15)),
      };
    });

    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      confinement: fakeEnforcedConfinement(),
      cfg: { maxConcurrency: 4, maxWriteConcurrency: 4 },
    });
    liveDelegators.push(delegator);

    const run1 = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "first writer" },
      cwd: repo,
      write: true,
      writePaths: ["shared.ts"],
      timeoutSec: 60,
    });
    await run1Started;

    // Run 2's full execution budget including runner graceMs is 50ms + 20ms = 70ms.
    const run2TimeoutSec = 0.05;
    const run2BudgetMs = run2TimeoutSec * 1000 + FAST_TIMING.graceMs;
    const run2DispatchedAt = Date.now();
    const run2 = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "second writer" },
      cwd: repo,
      write: true,
      writePaths: ["shared.ts"],
      timeoutSec: run2TimeoutSec,
    });

    // Wait until run 2 is queued behind run 1's write lock, then keep holding the lock
    // well past run 2's own timeout_sec + graceMs before releasing run 1.
    const queueDeadline = Date.now() + 2000;
    while (delegator.status().queued < 1 && Date.now() < queueDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(delegator.status().queued).toBe(1);
    expect(run2SpawnedAt).toBeUndefined();

    await new Promise((r) => setTimeout(r, run2BudgetMs + 100));
    expect(run2SpawnedAt).toBeUndefined();
    releaseRun1();

    const [res1, res2] = await Promise.all([run1, run2]);
    expect(res1.output).toBe("run 1 ok");
    expect(res2.output).toBe("run 2 ok");
    expect(res2.timedOut).toBe(false);
    expect(run2SpawnedAt).toBeDefined();
    expect(run2SpawnedAt! - run2DispatchedAt).toBeGreaterThan(run2BudgetMs);
  });
});

describe("resolveWriteLockKeys and AGY_WRITE_LOCK config parsing", () => {
  it("parses AGY_WRITE_LOCK case-insensitively and rejects invalid values", () => {
    expect(loadConfig({}).writeLock).toBe("overlap");
    expect(loadConfig({ AGY_WRITE_LOCK: "" }).writeLock).toBe("overlap");
    expect(loadConfig({ AGY_WRITE_LOCK: "overlap" }).writeLock).toBe("overlap");
    expect(loadConfig({ AGY_WRITE_LOCK: " REPO " }).writeLock).toBe("repo");
    expect(loadConfig({ AGY_WRITE_LOCK: "OFF" }).writeLock).toBe("off");

    for (const bad of ["always", "true", "none", "workspace"]) {
      try {
        loadConfig({ AGY_WRITE_LOCK: bad });
        expect.unreachable(`expected AGY_WRITE_LOCK=${bad} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(ConfigError);
        expect((err as ConfigError).variable).toBe("AGY_WRITE_LOCK");
        expect((err as ConfigError).value).toBe(bad);
      }
    }
  });

  it("derives minimal canonical keys from enforced plans and drops strictly enclosed keys", async () => {
    const repo = initGitRepo();
    const dir = path.join(repo, "pkg");
    const nested = path.join(dir, "nested.ts");
    const scratch = tempDir("agy-lock-scratch-");
    mkdirSync(dir);
    writeFileSync(nested, "x\n");

    // Enforced paths: canonical allowedPaths without git expansion, nested path dropped.
    const pathsKeys = await resolveWriteLockKeys(
      [repo],
      [dir, nested],
      {
        spec: {
          scope: "paths",
          denyRoots: [repo],
          allowedDirs: [dir, scratch],
          allowedFiles: [nested],
        },
        allowedPaths: [dir, nested, scratch],
      },
      "overlap",
    );
    expect(pathsKeys).toEqual([canonical(dir), canonical(scratch)].sort());

    // Enforced workspace: canonical roots + writable_dirs without git expansion.
    const workspaceKeys = await resolveWriteLockKeys(
      [dir],
      undefined,
      {
        spec: { scope: "workspace", allowedDirs: [dir, scratch], allowedFiles: [] },
        allowedPaths: [dir, scratch],
      },
      "overlap",
    );
    expect(workspaceKeys).toEqual([canonical(dir), canonical(scratch)].sort());

    // Repo mode: expands repo paths back to canonical git toplevel even with enforced plan.
    const repoKeys = await resolveWriteLockKeys(
      [repo],
      [nested],
      {
        spec: { scope: "paths", denyRoots: [repo], allowedDirs: [], allowedFiles: [nested] },
        allowedPaths: [nested],
      },
      "repo",
    );
    expect(repoKeys).toEqual([canonical(repo)]);

    // Off mode: empty key set (no lock).
    expect(await resolveWriteLockKeys([repo], [nested], undefined, "off")).toEqual([]);
  });
});

describe("PR #102 review: write lock and tracking", () => {
  it("M6: parallel enforced path writers report only their own changes", async () => {
    const repo = initGitRepo();
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "a\n");
    writeFileSync(path.join(repo, "src", "b.ts"), "b\n");
    let started = 0;
    let wrote = 0;
    let bothStarted!: () => void;
    let bothWrote!: () => void;
    const startedP = new Promise<void>((r) => (bothStarted = r));
    const wroteP = new Promise<void>((r) => (bothWrote = r));
    const agy = fakeAgy((args) => {
      const file = args.join(" ").includes("edit a") ? "a.ts" : "b.ts";
      if (++started === 2) bothStarted();
      const hold = startedP.then(() => {
        writeFileSync(path.join(repo, "src", file), `changed ${file}\n`);
        if (++wrote === 2) bothWrote();
        return wroteP;
      });
      return { answer: "ok", hold };
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      confinement: fakeEnforcedConfinement(),
      cfg: { maxConcurrency: 4, maxWriteConcurrency: 4 },
    });
    liveDelegators.push(delegator);
    const run = (prompt: string, writePath: string) =>
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt },
        cwd: repo,
        writePaths: [writePath],
        write: true,
        backup: true,
        timeoutSec: 60,
      });
    const [a, b] = await Promise.all([run("edit a", "src/a.ts"), run("edit b", "src/b.ts")]);
    const names = (d: typeof a) => d.writeSummary?.changedFiles.map((f) => path.basename(f.path));
    expect(names(a)).toEqual(["a.ts"]);
    expect(names(b)).toEqual(["b.ts"]);
    expect(a.writeSummary?.scopeViolations ?? []).toEqual([]);
    expect(b.writeSummary?.scopeViolations ?? []).toEqual([]);
  });

  it("m7: unrestricted writers in separate repos that share writable_dirs serialize", async () => {
    const repoA = initGitRepo();
    const repoB = initGitRepo();
    const scratch = tempDir("agy-shared-scratch-");
    const peak = await measurePeakWriteConcurrency(
      [
        { cwd: repoA, prompt: "a", writeScope: "unrestricted", writableDirs: [scratch] },
        { cwd: repoB, prompt: "b", writeScope: "unrestricted", writableDirs: [scratch] },
      ],
      { confinement: fakeEnforcedConfinement() },
    );
    expect(peak).toBe(1);
  });

  it.skipIf(process.platform === "win32")(
    "M12: git toplevel probes are capped server-wide",
    async () => {
      const bin = tempDir("agy-fake-git-");
      const log = path.join(tempDir("agy-probe-log-"), "probes.log");
      writeFileSync(log, "");
      const fakeGit = path.join(bin, "git");
      writeFileSync(fakeGit, `#!/bin/sh\necho + >> "${log}"\nsleep 0.2\necho - >> "${log}"\npwd\n`);
      chmodSync(fakeGit, 0o755);
      const dirs = Array.from({ length: MAX_GIT_PROBES * 3 }, () => tempDir("agy-probe-dir-"));
      const oldPath = process.env.PATH;
      process.env.PATH = `${bin}${path.delimiter}${oldPath ?? ""}`;
      try {
        await resolveWriteLockKeys(dirs, undefined, undefined, "repo");
      } finally {
        process.env.PATH = oldPath;
      }
      let running = 0;
      let peak = 0;
      for (const line of readFileSync(log, "utf8").split("\n")) {
        if (line === "+") peak = Math.max(peak, ++running);
        if (line === "-") running--;
      }
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(MAX_GIT_PROBES);
    },
    20_000,
  );
});
