// Regressions for the PR #106 review findings fixed after it merged.
import { afterEach, describe, expect, it } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bridgeSpend } from "../src/bridge-spend.js";
import { Admission } from "../src/concurrency.js";
import { raceWithAbort } from "../src/delegation-policy.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { redact } from "../src/egress.js";
import { completedFromRunRecord } from "../src/live-runs.js";
import { structuredOfRecord } from "../src/render.js";
import { RunManager } from "../src/run-manager.js";
import { FileRunStore, MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { resolveWriteLockKeys } from "../src/write-lock.js";
import { captureFileManifest } from "../src/write-tracker.js";

const tempDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rec(over: Partial<RunRecord>): RunRecord {
  return {
    runId: "run_followup0001",
    pid: process.pid,
    state: "completed",
    tool: "delegate",
    lane: "read",
    priority: "normal",
    cwd: "/w",
    timeoutSec: 60,
    enqueuedAt: Date.now() - 5000,
    finishedAt: Date.now() - 1000,
    ...over,
  } as RunRecord;
}

// A passphrase-shaped value, built at run time so no fixture looks like a secret.
const PHRASE = ["correct", "horse", "battery", "staple"].join(" ");

describe("C21: a prose key is one that ends in a prose word", () => {
  it("redacts a secret key that merely contains a prose word", () => {
    for (const key of ["TEXTBOOK_PASSWORD", "MESSAGE_TOKEN", "HELPER_SECRET"]) {
      expect(redact(`${key}="${PHRASE}"`).text).not.toContain(PHRASE);
    }
  });

  it("keeps a prose value under a key named for prose", () => {
    expect(redact(`PASSWORD_HINT="${PHRASE}"`).text).toContain(PHRASE);
  });
});

describe("C22: an escaped quote does not end a quoted secret", () => {
  it("redacts the whole value around an escaped quote", () => {
    const tails = ["ijkl mnop", "kl mnop qrst", "qrst"];
    const values = [
      `ab\\"cdefgh ${tails[0]}`,
      `abcdefghij\\"${tails[1]}`,
      `abcdefghijklmnop\\"${tails[2]}`,
    ];
    values.forEach((value, i) => {
      const out = redact(`{"password": "${value}"}`).text;
      expect(out).not.toContain(tails[i]);
      expect(out).toContain("[redacted]");
    });
  });
});

describe("C12: every consumer reads usage the same way", () => {
  it("a failed run with no usageKnown counts as unknown everywhere", () => {
    const r = rec({
      state: "failed",
      usage: { ...EMPTY_USAGE, totalTokens: 500 },
      structuredOutput: { a: 1 },
    });
    expect(structuredOfRecord(r)?.usage_known).toBe(false);
    expect(completedFromRunRecord(r).usageKnown).toBe(false);
    const spend = bridgeSpend([r], { pid: process.pid, bootId: "x" }, Date.now());
    expect(spend[0]?.unknownRuns).toBe(1);
  });

  it("a completed run with no usageKnown counts as known", () => {
    const r = rec({ usage: { ...EMPTY_USAGE, totalTokens: 500 }, structuredOutput: { a: 1 } });
    expect(structuredOfRecord(r)?.usage_known).toBe(true);
    expect(completedFromRunRecord(r).usageKnown).toBe(true);
  });
});

describe("C23: a timed-out run's structured result is not presented as its answer", () => {
  it("omits result for timed_out, as for the other unfinished states", () => {
    const s = structuredOfRecord(
      rec({ state: "timed_out", timedOut: true, structuredOutput: { a: 1 } }),
    );
    expect(s).toBeDefined();
    expect(s).not.toHaveProperty("result");
  });
});

describe("C14: a fan-out parent saved before fanoutParent existed", () => {
  it("replays for a delegate_many retry and not for a single delegate", () => {
    const store = new MemoryRunStore();
    store.save(
      rec({
        runId: "run_legacy000001",
        tool: "delegate_many",
        idempotencyKey: "k1",
        fanout: { total: 2, completed: 2, answered: 2, legs: [] },
      }),
    );
    const rm = new RunManager(store);
    expect(
      rm.checkDuplicate({ idempotencyKey: "k1", lane: "read", fanoutParent: true }),
    ).toMatchObject({
      kind: "reuse-saved",
    });
    expect(rm.checkDuplicate({ idempotencyKey: "k1", lane: "read" })).toBeNull();
  });
});

describe("C20: a shutdown settles the fan-out legs with the parent", () => {
  it("lists no live leg under a cancelled parent", async () => {
    const store = new MemoryRunStore();
    const rm = new RunManager(store);
    const h = rm.start(
      {
        tool: "delegate_many",
        lane: "read",
        priority: "normal",
        cwd: "/w",
        timeoutSec: 60,
        fanoutParent: true,
      } as never,
      async (ctx) => {
        ctx.markRunning();
        ctx.onFanout({
          total: 2,
          completed: 0,
          answered: 0,
          legs: [
            { label: "a", state: "running" },
            { label: "b", state: "queued" },
          ],
        } as never);
        await new Promise((_, reject) =>
          ctx.signal.addEventListener("abort", () => reject(new Error("aborted"))),
        );
        throw new Error("unreachable");
      },
    );
    h.promise.catch(() => {});
    await new Promise((r) => setTimeout(r, 10));
    rm.shutdown();
    await new Promise((r) => setTimeout(r, 20));
    const saved = store.get(h.runId)!;
    expect(saved.state).toBe("cancelled");
    expect(saved.fanout?.legs.map((l) => l.state)).toEqual(["failed", "failed"]);
    expect(saved.fanout?.completed).toBe(2);
  });
});

describe("C24: waiting on a run another server owns", () => {
  it("rereads the shared store until the run settles", async () => {
    const store = new MemoryRunStore();
    // The parent process stands in for another live server sharing the store.
    const foreign = rec({ runId: "run_foreign00001", pid: process.ppid, state: "running" });
    delete (foreign as Partial<RunRecord>).finishedAt;
    store.save(foreign);
    const rm = new RunManager(store, undefined, undefined, 20);
    setTimeout(() => store.save({ ...foreign, state: "completed", finishedAt: Date.now() }), 80);
    const waited = await rm.waitFor(foreign.runId, 5);
    expect(waited.done).toBe(true);
    expect(waited.record.state).toBe("completed");
  });

  it("returns the live state at the end of the wait", async () => {
    const store = new MemoryRunStore();
    const foreign = rec({ runId: "run_foreign00002", pid: process.ppid, state: "running" });
    delete (foreign as Partial<RunRecord>).finishedAt;
    store.save(foreign);
    const rm = new RunManager(store, undefined, undefined, 20);
    const waited = await rm.waitFor(foreign.runId, 0.1);
    expect(waited.done).toBe(false);
  });
});

describe("C10: one abort race for both dispatch waits", () => {
  it("rejects on abort and settles with the promise otherwise", async () => {
    const ac = new AbortController();
    const pending = raceWithAbort(new Promise(() => {}), ac.signal);
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(raceWithAbort(Promise.resolve(7), new AbortController().signal)).resolves.toBe(7);
  });
});

describe("C3: a late slot reports the same queue-wait context as the timer", () => {
  it("names the configured wait, not a different count", async () => {
    const admission = new Admission(1);
    let release!: () => void;
    const holder = admission.run(
      "read",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const waiter = admission.run("read", async () => "ran", { queueWaitTimeoutMs: 1_000 });
    await expect(waiter).rejects.toMatchObject({ name: "QueueWaitTimeoutError" });
    release();
    await holder;
  });
});

describe("C5: git toplevel probes", () => {
  function fakeGit(printRoot: string) {
    const bin = tempDir("agy-fu-git-");
    const log = path.join(tempDir("agy-fu-log-"), "calls.log");
    writeFileSync(log, "");
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\necho + >> "${log}"\nsleep 0.2\necho "${printRoot}"\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    return { bin, log };
  }

  async function withPath<T>(bin: string, fn: () => Promise<T>): Promise<T> {
    const old = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${old ?? ""}`;
    try {
      return await fn();
    } finally {
      process.env.PATH = old;
    }
  }

  it("probes once for targets inside one repository", async () => {
    const repo = tempDir("agy-fu-repo-");
    const nested = [path.join(repo, "a"), path.join(repo, "a", "b"), path.join(repo, "c")];
    for (const d of nested) mkdirSync(d, { recursive: true });
    const { bin, log } = fakeGit(repo);
    const keys = await withPath(bin, () =>
      resolveWriteLockKeys([repo, ...nested], undefined, undefined, "repo"),
    );
    expect(keys).toHaveLength(1);
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  }, 20_000);

  it("stops when the caller cancels", async () => {
    const dirs = Array.from({ length: 24 }, () => tempDir("agy-fu-dir-"));
    const { bin } = fakeGit("/nowhere");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const started = Date.now();
    await withPath(bin, async () => {
      await expect(
        resolveWriteLockKeys(dirs, undefined, undefined, "repo", ac.signal),
      ).rejects.toBeDefined();
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  }, 20_000);
});

describe("C4: an include-only manifest", () => {
  it("falls back to the roots when nothing is included", async () => {
    const root = tempDir("agy-fu-manifest-");
    writeFileSync(path.join(root, "a.txt"), "a");
    const m = await captureFileManifest([root], { includeOnly: true, includePaths: [] });
    expect([...m.files.keys()]).toEqual([path.join(root, "a.txt")]);
  });

  it("anchors a relative include at the primary root", async () => {
    const root = tempDir("agy-fu-manifest-");
    mkdirSync(path.join(root, "sub"));
    writeFileSync(path.join(root, "sub", "b.txt"), "b");
    writeFileSync(path.join(root, "other.txt"), "o");
    const m = await captureFileManifest([root], { includeOnly: true, includePaths: ["sub"] });
    expect([...m.files.keys()]).toEqual([path.join(root, "sub", "b.txt")]);
  });
});

describe("PR #112 review", () => {
  it("R2: redacts a quoted secret cut after a lone backslash", () => {
    const value = ["abcd", "efgh", "ijkl"].join("");
    for (const q of ['"', "'"]) {
      for (const end of ["", "\n", "\r\n"]) {
        const out = redact(`PASSWORD=${q}${value}\\${end}`).text;
        expect(out).not.toContain(value);
      }
    }
    // An escaped quote still stays inside the value.
    expect(redact(`PASSWORD="${value}\\"tail end"`).text).not.toContain("tail end");
  });

  it("R4: nested targets outside git resolve instead of waiting on themselves", async () => {
    const root = tempDir("agy-fu-nogit-");
    const nested = [path.join(root, "a"), path.join(root, "a", "b")];
    for (const d of nested) mkdirSync(d, { recursive: true });
    const bin = tempDir("agy-fu-nogit-bin-");
    writeFileSync(path.join(bin, "git"), "#!/bin/sh\nsleep 0.1\nexit 128\n");
    chmodSync(path.join(bin, "git"), 0o755);
    const old = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${old ?? ""}`;
    try {
      const keys = await Promise.race([
        resolveWriteLockKeys([root, ...nested], undefined, undefined, "repo"),
        new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 5_000)),
      ]);
      expect(keys).not.toBe("hung");
      expect(keys).toHaveLength(1);
    } finally {
      process.env.PATH = old;
    }
  }, 20_000);

  it("R3: a save whose temporary file was reaped writes it again", () => {
    const dir = tempDir("agy-fu-reaped-");
    let first = true;
    const store = new FileRunStore(dir, {
      renameOpts: {
        rename: (from: string, to: string) => {
          if (first) {
            first = false;
            rmSync(from);
            throw Object.assign(new Error("gone"), { code: "ENOENT" });
          }
          renameSync(from, to);
        },
      },
    });
    store.save(rec({ runId: "run_reaped000001" }));
    expect(store.get("run_reaped000001")?.state).toBe("completed");
  });
});
