import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { progressReporter } from "../src/progress.js";
import { snapshotTree, treeChanged } from "../src/worktree.js";
import { fakeAgy, fixtureGit, makeDelegator, toolNamed } from "./support.js";

/** Defects that were fixed once and could return without a red test. */
describe("default admission lanes", () => {
  // No AGY_MAX_WRITE_CONCURRENCY here: the default itself must keep one slot for reads.
  it("a read-only call runs at once while write runs saturate the default lanes", async () => {
    const dirs = [0, 1].map(() => realpathSync(mkdtempSync(path.join(tmpdir(), "agy-lane-"))));
    const releases: (() => void)[] = [];
    const agy = fakeAgy((args: string[]) =>
      args.join(" ").includes("read-me")
        ? { answer: "read ok" }
        : { answer: "ok", hold: new Promise<void>((r) => releases.push(r)) },
    );
    const { delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 2 } });
    const writes = dirs.map((cwd, i) =>
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "write " + i },
        cwd,
        write: true,
        timeoutSec: 60,
      }),
    );
    try {
      await expect.poll(() => releases.length, { timeout: 5_000 }).toBeGreaterThan(0);
      await new Promise((r) => setTimeout(r, 200));
      const read = delegator.run({
        tool: toolNamed("deep_search"),
        args: { query: "read-me" },
        cwd: dirs[0]!,
        timeoutSec: 60,
      });
      const first = await Promise.race([
        read.then((r) => r.output),
        new Promise((r) => setTimeout(() => r("still queued behind the write runs"), 3_000)),
      ]);
      expect(first).toBe("read ok");
    } finally {
      const pump = setInterval(() => {
        for (const r of releases.splice(0)) r();
      }, 10);
      await Promise.allSettled(writes);
      clearInterval(pump);
      delegator.shutdown();
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe("a tree entry that vanishes during the snapshot", () => {
  // A directory with mode r-- lists its names but refuses lstat: the same state, without a race.
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) {
      chmodSync(path.join(d, "cache"), 0o700);
      rmSync(d, { recursive: true, force: true });
    }
  });

  function tree(git: boolean): string {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-van-")));
    dirs.push(dir);
    mkdirSync(path.join(dir, "cache"));
    writeFileSync(path.join(dir, "cache", "scratch.tmp"), "x");
    if (git) {
      fixtureGit(dir, ["init", "-q"]);
      writeFileSync(path.join(dir, ".gitignore"), "cache/\n");
    }
    return dir;
  }

  it.skipIf(process.getuid?.() === 0).each([
    ["git", true],
    ["scan", false],
  ] as const)(
    "%s: an entry that cannot be read back makes the snapshot uncovered",
    async (_n, git) => {
      const dir = tree(git);
      chmodSync(path.join(dir, "cache"), 0o400);
      const before = await snapshotTree(dir);
      chmodSync(path.join(dir, "cache"), 0o700);
      rmSync(path.join(dir, "cache", "scratch.tmp"));
      // Nothing the run did: coverage is unknown, and "changed" would be a false accusation.
      expect(treeChanged(before, await snapshotTree(dir))).toBeUndefined();
    },
  );
});

describe("progress heartbeat", () => {
  afterEach(() => vi.useRealTimers());

  it("a heartbeat timer that fires 1 ms early still sends its beat", () => {
    vi.useFakeTimers();
    const sent: string[] = [];
    const ctx = {
      mcpReq: {
        _meta: { progressToken: "t" },
        notify: async (n: { params: { message: string } }) => void sent.push(n.params.message),
      },
    };
    const reporter = progressReporter(ctx as never, true, 1_000);
    vi.setSystemTime(Date.now() - 1); // the wall clock reads 1 ms short when the interval fires
    vi.advanceTimersByTime(1_000);
    expect(sent).toHaveLength(1);
    reporter?.stop();
  });
});
