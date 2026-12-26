import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import vitestConfig from "../vitest.config.js";
import {
  collectDescendants,
  findTaggedPids,
  parseProcessTable,
  parseRunnerArgs,
  runWithWatchdog,
  signalProcessTree,
  snapshotProcessTree,
} from "../scripts/run-ci-tests.mjs";
import { killLeftover, readPid } from "./support.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const temps: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntilDead(pid: number, maxMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(25);
  }
  return !isAlive(pid);
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("scripts/run-ci-tests.mjs", () => {
  it("parses runner arguments and rejects invalid timeout values", () => {
    expect(
      parseRunnerArgs(["--timeout-ms", "120000", "--grace-ms", "2000", "test/a.test.ts"]),
    ).toEqual({
      timeoutMs: 120_000,
      graceMs: 2_000,
      command: null,
      args: ["test/a.test.ts"],
    });
    expect(parseRunnerArgs(["--command", "/bin/echo", "--", "--timeout-ms", "literal"])).toEqual({
      timeoutMs: 300_000,
      graceMs: 5_000,
      command: "/bin/echo",
      args: ["--timeout-ms", "literal"],
    });
    expect(() => parseRunnerArgs(["--timeout-ms", "0"])).toThrow(/integer >= 1/);
    expect(() => parseRunnerArgs(["--grace-ms", "-1"])).toThrow(/integer >= 0/);
    expect(() => parseRunnerArgs(["--command"])).toThrow(/requires an executable/);
  });

  it("collects process-group and detached descendant trees without including unrelated processes", () => {
    const table = parseProcessTable(
      [
        "  100    1   100 S    01:00 node runner.mjs",
        "  200  100   200 S    00:10 node vitest.mjs run",
        "  201  200   200 S    00:09 node vitest-worker",
        "  202  201   202 S    00:08 node detached-agy",
        "  203  202   202 S    00:08 node detached-grandchild",
        "  999    1   999 S    05:00 unrelated-daemon",
      ].join("\n"),
    );
    const descendants = collectDescendants(table, 200);
    expect(descendants.map((p) => p.pid)).toEqual([200, 201, 202, 203]);

    const killed: Array<[number, string]> = [];
    const groups: Array<[number, string]> = [];
    signalProcessTree(
      { pid: 200, exitCode: null, signalCode: null, kill: () => true },
      { descendants, selfPgid: 100 },
      "SIGKILL",
      {
        platform: "linux",
        selfPid: 100,
        killGroup: (pid, sig) => groups.push([pid, sig]),
        killPid: (pid, sig) => killed.push([pid, sig]),
      },
    );
    expect(groups).toEqual([[200, "SIGKILL"]]);
    expect(killed).toContainEqual([-202, "SIGKILL"]);
    expect(killed).toContainEqual([203, "SIGKILL"]);
    expect(killed.some(([pid]) => pid === 100 || pid === -100 || pid === 999)).toBe(false);
  });

  it("retains reparented detached survivors by pid/pgid/command while ignoring reused pids", () => {
    const prior = parseProcessTable(
      [
        "  202  201   202 S    00:08 node detached-agy",
        "  204  201   204 S    00:08 node short-lived",
      ].join("\n"),
    );
    const snap = snapshotProcessTree(200, {
      platform: "linux",
      selfPid: 100,
      priorDescendants: prior,
      runPs: () => ({
        status: 0,
        stdout: [
          "  100    1   100 S    01:00 node runner.mjs",
          "  202    1   202 S    00:10 node detached-agy",
          "  204    1   204 S    00:01 unrelated-reused-pid",
        ].join("\n"),
      }),
    });
    expect(snap.selfPgid).toBe(100);
    expect(snap.descendants.map((p) => p.pid)).toEqual([202]);
  });

  it("reports process snapshot overflow without logging the environment or partial output", () => {
    const messages: string[] = [];
    const failed = () => ({
      status: null,
      stdout: "private",
      error: { code: "ENOBUFS", message: "private" },
    });
    const deps = {
      platform: "darwin" as const,
      runPs: failed,
      runPsEnv: failed,
      onStderr: (s: string) => messages.push(s),
    };
    expect(snapshotProcessTree(200, deps).descendants).toEqual([]);
    expect(findTaggedPids("tok123", deps)).toEqual([]);
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toContain("ENOBUFS");
      expect(message).not.toMatch(/private|tok123/);
    }
  });

  it("finds env-tagged reparented helpers on Linux (/proc) and macOS (ps -E)", () => {
    expect(
      findTaggedPids("tok123", {
        platform: "linux",
        selfPid: 100,
        readProcDir: () => ["1", "100", "205", "206", "self"],
        readProcEnviron: (pid) =>
          pid === 205 ? "PATH=/usr/bin\0CI_WATCHDOG_TOKEN=tok123\0HOME=/root\0" : "PATH=/usr/bin\0",
      }),
    ).toEqual([205]);

    expect(
      findTaggedPids("tok123", {
        platform: "darwin",
        selfPid: 100,
        runPsEnv: () => ({
          status: 0,
          stdout: [
            "  100 node runner.mjs CI_WATCHDOG_TOKEN=tok123",
            "  205 node helper.mjs PATH=/usr/bin CI_WATCHDOG_TOKEN=tok123 HOME=/tmp",
            "  206 node other.mjs CI_WATCHDOG_TOKEN=tok1234",
          ].join("\n"),
        }),
      }),
    ).toEqual([205]);

    const snap = snapshotProcessTree(200, {
      platform: "linux",
      selfPid: 100,
      runToken: "tok123",
      runPs: () => ({
        status: 0,
        stdout: [
          "  100    1   100 S    01:00 node runner.mjs",
          "  200  100   200 S    00:10 node leader.mjs",
          "  505    1   505 S    00:09 node reparented-detached-helper",
        ].join("\n"),
      }),
      readProcDir: () => ["100", "200", "505"],
      readProcEnviron: (pid) => (pid === 505 ? "CI_WATCHDOG_TOKEN=tok123\0" : ""),
    });
    expect(snap.descendants.map((p) => p.pid)).toEqual([200, 505]);
  });

  it("returns exit code 0 and forwards stdout/stderr for a passing command", async () => {
    let stdout = "";
    let stderr = "";
    const res = await runWithWatchdog({
      command: process.execPath,
      args: ["-e", "console.log('ok-out'); console.error('ok-err');"],
      timeoutMs: 10_000,
      graceMs: 500,
      onStdout: (c) => (stdout += c.toString()),
      onStderr: (c) => (stderr += c.toString()),
    });
    expect(res.exitCode).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(stdout).toContain("ok-out");
    expect(stderr).toContain("ok-err");
  });

  it.skipIf(process.platform === "win32")(
    "dumps process tree, escalates to SIGKILL, reaps SIGTERM-ignoring detached grandchildren, and exits 124 on timeout",
    async () => {
      const dir = tempDir("agy-watchdog-");
      const grandchildPidFile = path.join(dir, "grandchild.pid");
      const readyFile = path.join(dir, "ready");
      const leaderScript = path.join(dir, "hung-leader.mjs");
      writeFileSync(
        leaderScript,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          `const gc = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('GC_READY'); setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 60_000);"], { detached: true, stdio: ["ignore", "pipe", "inherit"] });`,
          "gc.stdout.once('data', () => {",
          "  gc.stdout.destroy();",
          `  writeFileSync(${JSON.stringify(grandchildPidFile)}, String(gc.pid));`,
          `  writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
          "});",
          "setInterval(() => {}, 1000);",
          "setTimeout(() => process.exit(1), 60_000);",
        ].join("\n"),
      );

      let stderr = "";
      const started = Date.now();
      const res = await runWithWatchdog({
        command: process.execPath,
        args: [leaderScript],
        cwd: dir,
        timeoutMs: 2_000,
        graceMs: 300,
        onStdout: () => {},
        onStderr: (c) => (stderr += c.toString()),
      });
      const elapsed = Date.now() - started;

      expect(res.exitCode).toBe(124);
      expect(res.timedOut).toBe(true);
      expect(elapsed).toBeLessThan(10_000);
      expect(stderr).toContain("[ci-watchdog]");
      expect(stderr).toContain("Escalating to SIGKILL");
      expect(existsSync(readyFile)).toBe(true);

      const gcPid = await readPid(grandchildPidFile);
      try {
        expect(await waitUntilDead(gcPid)).toBe(true);
      } finally {
        killLeftover(gcPid, { group: true });
      }
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "reaps a detached helper whose intermediate parent exited before the timeout snapshot",
    async () => {
      const dir = tempDir("agy-watchdog-reparented-");
      const helperPidFile = path.join(dir, "helper.pid");
      const readyFile = path.join(dir, "ready");
      const intermediateScript = path.join(dir, "intermediate.mjs");
      const leaderScript = path.join(dir, "leader.mjs");
      writeFileSync(
        intermediateScript,
        [
          'import { spawn } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          `const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('OK'); setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 60_000);"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });`,
          "helper.stdout.once('data', () => {",
          "  helper.stdout.destroy();",
          "  helper.unref();",
          `  writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid));`,
          "  process.exit(0);",
          "});",
        ].join("\n"),
      );
      writeFileSync(
        leaderScript,
        [
          'import { spawnSync } from "node:child_process";',
          'import { writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          `spawnSync(process.execPath, [${JSON.stringify(intermediateScript)}], { stdio: "ignore", timeout: 5_000 });`,
          `writeFileSync(${JSON.stringify(readyFile)}, "ready");`,
          "setInterval(() => {}, 1000);",
          "setTimeout(() => process.exit(1), 60_000);",
        ].join("\n"),
      );

      const res = await runWithWatchdog({
        command: process.execPath,
        args: [leaderScript],
        cwd: dir,
        timeoutMs: 2_000,
        graceMs: 300,
        onStdout: () => {},
        onStderr: () => {},
      });

      expect(res.exitCode).toBe(124);
      expect(res.timedOut).toBe(true);
      expect(existsSync(readyFile)).toBe(true);
      const helperPid = await readPid(helperPidFile);
      try {
        expect(await waitUntilDead(helperPid)).toBe(true);
      } finally {
        killLeftover(helperPid, { group: true });
      }
    },
    15_000,
  );

  it("removes forwarders when spawn rejects its arguments synchronously", async () => {
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    const listeners = () => signals.map((signal) => process.listeners(signal));
    const before = listeners();
    await expect(runWithWatchdog({ command: "invalid\0command" })).rejects.toMatchObject({
      code: "ERR_INVALID_ARG_VALUE",
    });
    expect(listeners()).toEqual(before);
  });

  it.skipIf(process.platform === "win32")(
    "handles SIGTERM during child launch before spawn returns",
    async () => {
      // Deliver the signal inside an isolated watchdog process at the first
      // instant its child can be running, independent of scheduler timing.
      const dir = tempDir("agy-watchdog-launch-");
      const preload = path.join(dir, "signal-at-launch.mjs");
      writeFileSync(
        preload,
        [
          'import { ChildProcess } from "node:child_process";',
          "const spawn = ChildProcess.prototype.spawn;",
          "ChildProcess.prototype.spawn = function (options) {",
          "  ChildProcess.prototype.spawn = spawn;",
          "  const result = spawn.call(this, options);",
          '  process.kill(process.pid, "SIGTERM");',
          "  return result;",
          "};",
        ].join("\n"),
      );
      const runner = spawn(
        process.execPath,
        [
          "--import",
          preload,
          path.join(REPO_ROOT, "scripts", "run-ci-tests.mjs"),
          "--command",
          process.execPath,
          "--",
          "-e",
          "setTimeout(() => {}, 1000)",
        ],
        { stdio: ["ignore", "ignore", "pipe"], detached: true },
      );
      let stderr = "";
      runner.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const result = await new Promise((resolve, reject) => {
        runner.once("error", reject);
        runner.once("close", (code, signal) => resolve({ code, signal }));
      });
      expect(result).toEqual({ code: 143, signal: null });
      expect(stderr).toContain("Received SIGTERM");
    },
  );

  it.skipIf(process.platform === "win32")(
    "external SIGTERM escalates to SIGKILL after graceMs before settling with exit code 143",
    async () => {
      const dir = tempDir("agy-watchdog-sigterm-");
      const childPidFile = path.join(dir, "child.pid");
      const stubScript = path.join(dir, "ignore-sigterm.mjs");
      writeFileSync(
        stubScript,
        [
          'import { writeFileSync } from "node:fs";',
          'process.on("SIGTERM", () => {});',
          `writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
          "setInterval(() => {}, 1000);",
          "setTimeout(() => process.exit(1), 60_000);",
        ].join("\n"),
      );

      const runner = spawn(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts", "run-ci-tests.mjs"),
          "--timeout-ms",
          "30000",
          "--grace-ms",
          "300",
          "--command",
          process.execPath,
          "--",
          stubScript,
        ],
        { stdio: ["ignore", "ignore", "pipe"], detached: true },
      );
      let stderr = "";
      runner.stderr.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      const runnerExited = new Promise<number | null>((resolve) =>
        runner.once("close", (code) => resolve(code)),
      );

      let leftover: number | undefined;
      try {
        const childPid = await readPid(childPidFile);
        leftover = childPid;

        const sentAt = Date.now();
        runner.kill("SIGTERM");
        const exitCode = await runnerExited;
        const elapsed = Date.now() - sentAt;

        expect(exitCode).toBe(143);
        expect(elapsed).toBeGreaterThanOrEqual(200);
        expect(stderr).toContain("Received SIGTERM");
        expect(stderr).toContain("Escalating to SIGKILL");
        expect(await waitUntilDead(childPid)).toBe(true);
      } finally {
        killLeftover(runner.pid, { group: true });
        killLeftover(leftover, { group: true });
      }
    },
    15_000,
  );
});

describe("CI and upstream-sync workflow invariants", () => {
  it("vitest.config.ts preserves github-actions reporter when GITHUB_ACTIONS is true", () => {
    const cfg = readFileSync(path.join(REPO_ROOT, "vitest.config.ts"), "utf8");
    expect(cfg).toContain("hanging-process");
    expect(cfg).toContain("github-actions");
    expect(cfg).toContain("GITHUB_ACTIONS");
    expect(cfg).toContain("testTimeout:");
  });
  it("dist/ is built once before the workers start, never from inside a test file", () => {
    const { globalSetup, projects = [] } = vitestConfig.test ?? {};
    expect(globalSetup).not.toContain("test/global-build.ts");
    const building = projects.flatMap((p) =>
      typeof p === "object" && "test" in p && p.test?.globalSetup?.includes("test/global-build.ts")
        ? [p.test.include]
        : [],
    );
    // A unit-only run selects no file here, so it leaves an existing dist/ alone.
    expect(building).toEqual([["test/e2e-*.test.ts"]]);
    const testDir = path.join(REPO_ROOT, "test");
    const builders = readdirSync(testDir)
      .filter((f) => f.endsWith(".test.ts"))
      .filter((f) =>
        /\[\s*"run",\s*"build"\s*\]/.test(readFileSync(path.join(testDir, f), "utf8")),
      );
    expect(builders).toEqual([]);
  });

  it("ci.yml runs check.sh, which builds before running tests through run-ci-tests.mjs", () => {
    const ci = readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toMatch(/^ +- run: scripts\/check\.sh$/m);
    const checks = readFileSync(path.join(REPO_ROOT, "scripts/check.sh"), "utf8");
    const buildIdx = checks.indexOf("check npm run build");
    const runTestsIdx = checks.indexOf("check node scripts/run-ci-tests.mjs");
    expect(buildIdx).toBeGreaterThan(-1);
    expect(runTestsIdx).toBeGreaterThan(buildIdx);
    expect(checks).toContain("export AGY_E2E_SKIP_BUILD=1");
  });

  it.skipIf(process.platform === "win32")(
    "check.sh does not install through a linked node_modules",
    () => {
      const base = tempDir("agy-check-link-");
      const [shared, lane, bin] = ["shared", "lane", "bin"].map((name) => path.join(base, name));
      for (const dir of [shared!, path.join(lane!, "scripts"), bin!]) {
        mkdirSync(dir, { recursive: true });
      }
      writeFileSync(path.join(shared!, "dep.js"), "used by another checkout");
      symlinkSync(shared!, path.join(lane!, "node_modules"));
      copyFileSync(
        path.join(REPO_ROOT, "scripts/check.sh"),
        path.join(lane!, "scripts", "check.sh"),
      );
      // As npm does: it empties the folder behind the path, then installs there.
      const npm = '[ "$1" != ci ] || { rm -rf node_modules/*; mkdir -p node_modules; }';
      for (const [name, body] of [
        ["npm", npm],
        ["node", "exit 0"],
      ] as const) {
        writeFileSync(path.join(bin!, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      }
      const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
      execFileSync("bash", ["scripts/check.sh"], { cwd: lane!, env, stdio: "pipe" });
      expect(readdirSync(shared!)).toEqual(["dep.js"]);
      expect(lstatSync(path.join(lane!, "node_modules")).isSymbolicLink()).toBe(false);
    },
  );

  it("sync-agy-upstream.yml formats synced files before checking git status", () => {
    const sync = readFileSync(
      path.join(REPO_ROOT, ".github/workflows/sync-agy-upstream.yml"),
      "utf8",
    );
    const formatIdx = sync.indexOf("prettier --write");
    const statusIdx = sync.indexOf("git status --porcelain");
    expect(formatIdx).toBeGreaterThan(-1);
    expect(statusIdx).toBeGreaterThan(formatIdx);
    expect(sync).toContain("scripts/run-ci-tests.mjs");
    expect(sync).toContain("npm run check:release");
  });
});
