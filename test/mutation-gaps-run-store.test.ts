// Closes mutation gaps in src/run-store.ts: file privacy, failed saves, pruning, healing,
// and the rules that decide which record a retry or resume reuses.
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProcessStartLookup } from "../src/process-identity.js";
import {
  FileRunStore,
  isReusableForIdempotency,
  isValidRunId,
  MemoryRunStore,
  modelOfSession,
  recordUsageKnown,
  type RunRecord,
  type RunStore,
} from "../src/run-store.js";
import type { SteerRecord } from "../src/steering.js";

const DEAD_PID = 999_999_999;
const POSIX = process.platform !== "win32";
const temps: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const T0 = 1_800_000_000_000;
const rec = (over: Partial<RunRecord> = {}): RunRecord => ({
  runId: "run_gap_0001",
  pid: process.pid,
  state: "completed",
  tool: "delegate",
  lane: "write",
  priority: "normal",
  cwd: "/repo",
  timeoutSec: 60,
  enqueuedAt: T0,
  finishedAt: T0,
  ...over,
});
/** A run some other server process owns. */
const orphan = (over: Partial<RunRecord>): RunRecord =>
  rec({ pid: DEAD_PID, state: "running", finishedAt: undefined, ...over });
const steer = (status: SteerRecord["status"]): SteerRecord => ({ at: T0, text: "m", status });
const idsOf = (store: RunStore) => store.list(100).map((r) => r.runId);

/** Both implementations of the store must follow one policy. */
const STORES: [string, (opts?: { maxRecords?: number }) => RunStore][] = [
  ["FileRunStore", (opts) => new FileRunStore(tempDir("agy-gap-store-"), opts)],
  ["MemoryRunStore", (opts) => new MemoryRunStore(opts)],
];

describe("files on disk", () => {
  it.runIf(POSIX)("are 0600 in a directory tightened to 0700", () => {
    const dir = path.join(tempDir("agy-gap-mode-"), "runs");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const old = process.umask(0);
    try {
      expect(new FileRunStore(dir).save(rec())).toBe(true);
    } finally {
      process.umask(old);
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(path.join(dir, "run_gap_0001.json")).mode & 0o777).toBe(0o600);
  });

  it("are replaced whole, so a reader never sees half a record", () => {
    const dir = tempDir("agy-gap-atomic-");
    const file = path.join(dir, "run_gap_0001.json");
    const seen: string[] = [];
    const rename = (from: string, to: string) => {
      seen.push(readFileSync(file, "utf8"));
      renameSync(from, to);
    };
    const store = new FileRunStore(dir, { renameOpts: { platform: "linux", rename } });
    writeFileSync(file, JSON.stringify(rec({ output: "old" })));
    store.save(rec({ output: "new" }));
    expect(seen).toHaveLength(1);
    expect(JSON.parse(seen[0]!)).toMatchObject({ output: "old" });
    expect(store.get("run_gap_0001")?.output).toBe("new");
  });

  it("survive a failed save, which leaves no temp file and is reported once per outage", () => {
    const dir = tempDir("agy-gap-fail-");
    let broken = false;
    const outages: string[] = [];
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const rename = (from: string, to: string) => {
      if (broken) throw Object.assign(new Error("full"), { code: "ENOSPC" });
      renameSync(from, to);
    };
    const store = new FileRunStore(dir, {
      onSaveError: (code) => outages.push(code),
      renameOpts: { platform: "linux", rename },
    });
    expect(store.save(rec({ output: "first" }))).toBe(true);
    broken = true;
    expect(store.save(rec({ output: "second" }))).toBe(false);
    expect(store.save(rec({ output: "third" }))).toBe(false);
    expect(readdirSync(dir)).toEqual(["run_gap_0001.json"]);
    expect(store.get("run_gap_0001")?.output).toBe("first");
    expect(store.health()).toMatchObject({
      failedWrites: 2,
      lastError: "ENOSPC",
      lastFailedAt: expect.any(Number) as number,
    });
    expect(outages).toEqual(["ENOSPC"]);
    broken = false;
    expect(store.save(rec({ output: "fourth" }))).toBe(true);
    broken = true;
    expect(store.save(rec({ output: "fifth" }))).toBe(false);
    expect(outages).toEqual(["ENOSPC", "ENOSPC"]);
    expect(log).toHaveBeenCalledTimes(2);
  });

  it("cannot be named outside the store directory", () => {
    const parent = tempDir("agy-gap-ids-");
    const store = new FileRunStore(path.join(parent, "runs"));
    for (const id of ["../run_abcd", "run_abcd/../../x", "run_abcd.json", "run_abc", "abcd_run"]) {
      expect(isValidRunId(id), id).toBe(false);
      expect(store.save(rec({ runId: id })), id).toBe(false);
      expect(store.get(id), id).toBeNull();
    }
    expect(readdirSync(parent)).toEqual([]);
    expect(isValidRunId("run_mxxuoddx_5f0d22ee")).toBe(true);
  });

  it("count only under the run id they hold", () => {
    const dir = tempDir("agy-gap-foreign-");
    const store = new FileRunStore(dir);
    store.save(rec());
    writeFileSync(path.join(dir, "run_copy_0001.json"), JSON.stringify(rec()));
    writeFileSync(path.join(dir, "run_torn_0001.json"), '{"runId":"run_torn');
    writeFileSync(path.join(dir, "run_null_0001.json"), "null");
    for (const id of ["run_copy_0001", "run_torn_0001", "run_null_0001"])
      expect(store.get(id), id).toBeNull();
    expect(idsOf(store)).toEqual(["run_gap_0001"]);
    expect(new FileRunStore(path.join(dir, "missing")).list(10)).toEqual([]);
  });

  it("are read again when the content changes under the same inode", () => {
    // Linux reuses a freed inode number, so two saves by another server can bring the old one back.
    const dir = tempDir("agy-gap-inode-");
    const store = new FileRunStore(dir);
    store.save(rec({ output: "old" }));
    expect(store.list(1)[0]?.output).toBe("old");
    const file = path.join(dir, "run_gap_0001.json");
    const inode = statSync(file).ino;
    writeFileSync(file, JSON.stringify(rec({ output: "newer" })));
    expect(statSync(file).ino).toBe(inode);
    expect(store.list(1)[0]?.output).toBe("newer");
  });

  it("are never rewritten by a server that only reads another live server's run", () => {
    const dir = tempDir("agy-gap-live-");
    const file = path.join(dir, "run_gap_0001.json");
    new FileRunStore(dir, { bootId: "owner" }).save(orphan({ pid: process.ppid, bootId: "owner" }));
    const before = statSync(file).ino;
    const reader = new FileRunStore(dir, { bootId: "reader" });
    expect(reader.get("run_gap_0001")?.state).toBe("running");
    expect(reader.list(5)[0]?.state).toBe("running");
    // A write back is a new inode, and could undo what the owner saved in the meantime.
    expect(statSync(file).ino).toBe(before);
  });
});

describe("pruning", () => {
  it("runs from save, so a long-lived server does not keep every record", () => {
    const dir = tempDir("agy-gap-auto-");
    const store = new FileRunStore(dir, { maxRecords: 3 });
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      const at = now - 30_000 + i;
      store.save(rec({ runId: `run_auto_${100 + i}`, enqueuedAt: at, finishedAt: at }));
    }
    const left = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(left.length).toBeLessThanOrEqual(3 + 24);
    expect(left).toContain("run_auto_129.json");
    expect(left).not.toContain("run_auto_100.json");
  });

  it("deletes the checkpoint of a record it drops, and no other", () => {
    const store = new FileRunStore(tempDir("agy-gap-ckpt-"), { retentionHours: 1 });
    const now = Date.now();
    const old = now - 2 * 3_600_000;
    store.save(rec({ runId: "run_old_0001", enqueuedAt: old, finishedAt: old }));
    store.save(rec({ runId: "run_new_0001", enqueuedAt: old, finishedAt: now }));
    mkdirSync(store.checkpointDir());
    for (const id of ["run_old_0001", "run_new_0001"])
      writeFileSync(path.join(store.checkpointDir(), `${id}.json`), "{}");
    store.prune(now);
    expect(readdirSync(store.checkpointDir())).toEqual(["run_new_0001.json"]);
    expect(idsOf(store)).toEqual(["run_new_0001"]);
  });

  it.each(STORES)("%s keeps a paused run nobody resumed past the record cap", (_name, make) => {
    const store = make({ maxRecords: 1 });
    const now = Date.now();
    const at = (ago: number) => ({ enqueuedAt: now - ago, finishedAt: now });
    store.save(rec({ runId: "run_paused_1", state: "paused", ...at(4) }));
    store.save(rec({ runId: "run_resumed_1", state: "paused", resumedByRunId: "x", ...at(3) }));
    store.save(rec({ runId: "run_newer_1", ...at(2) }));
    store.save(rec({ runId: "run_newer_2", ...at(1) }));
    store.prune(now);
    expect(idsOf(store)).toEqual(["run_newer_2", "run_paused_1"]);
    // Nor does a paused run use up the cap and push out a finished one.
    store.save(rec({ runId: "run_paused_2", state: "paused", ...at(0) }));
    store.prune(now);
    expect(idsOf(store)).toEqual(["run_paused_2", "run_newer_2", "run_paused_1"]);
  });

  it("still runs from save after the server healed another server's run", () => {
    const dir = tempDir("agy-gap-heal-prune-");
    const store = new FileRunStore(dir, { maxRecords: 1 });
    const now = Date.now();
    store.save(orphan({ runId: "run_orphan_1", enqueuedAt: now - 9_000 }));
    expect(store.get("run_orphan_1")?.state).toBe("interrupted");
    for (let i = 0; i < 25; i++)
      store.save(rec({ runId: `run_later_${100 + i}`, enqueuedAt: now + i, finishedAt: now }));
    expect(readdirSync(dir)).not.toContain("run_orphan_1.json");
  });
});

describe("healing a run whose server died", () => {
  it("keeps the recorded error and never finishes before the run started", () => {
    const store = new FileRunStore(tempDir("agy-gap-heal-"));
    const startedAt = Date.now() + 60_000;
    store.save(orphan({ error: "disk full", startedAt }));
    const healed = store.get("run_gap_0001")!;
    expect(healed).toMatchObject({ state: "interrupted", error: "disk full" });
    expect(healed.finishedAt).toBeGreaterThanOrEqual(startedAt);
  });

  it("reports a steer that was being sent as uncertain, and an unsent one as dropped", () => {
    const store = new FileRunStore(tempDir("agy-gap-steer-"));
    store.save(orphan({ steering: [steer("delivered"), steer("sending"), steer("pending")] }));
    const statuses = store.get("run_gap_0001")?.steering?.map((s) => s.status);
    expect(statuses).toEqual(["delivered", "uncertain", "dropped"]);
  });

  it("calls a live PID recycled only when its start time proves it", () => {
    const dir = tempDir("agy-gap-pid-");
    const stateWith = (token: ProcessStartLookup, runId: string, pidStart?: string) => {
      const store = new FileRunStore(dir, { readProcessStart: () => token });
      store.save(orphan({ runId, pid: process.ppid, pidStart }));
      return store.get(runId)?.state;
    };
    expect(stateWith("start-1", "run_pid_same", "start-1")).toBe("running");
    expect(stateWith("start-2", "run_pid_other", "start-1")).toBe("interrupted");
    expect(stateWith("gone", "run_pid_gone", "start-1")).toBe("interrupted");
    // An unreadable start time, or a record from before it was kept, fails safe.
    expect(stateWith(undefined, "run_pid_unknown", "start-1")).toBe("running");
    expect(stateWith("start-2", "run_pid_legacy")).toBe("running");
    expect(stateWith("start-2", "run_pid_empty", "")).toBe("running");
  });

  it("notices a recycled PID that it had already checked while the owner was alive", () => {
    let token = "start-1";
    const store = new FileRunStore(tempDir("agy-gap-recycled-"), { readProcessStart: () => token });
    store.save(orphan({ pid: process.ppid, pidStart: "start-1" }));
    expect(store.get("run_gap_0001")?.state).toBe("running");
    token = "start-2";
    const later = Date.now() + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(store.get("run_gap_0001")?.state).toBe("interrupted");
  });

  it.runIf(POSIX)(
    "treats an owner this user may not signal as alive, and a bad PID as dead",
    () => {
      const store = new FileRunStore(tempDir("agy-gap-eperm-"));
      // PID 1 always exists and refuses signal 0 from an ordinary user with EPERM.
      store.save(orphan({ runId: "run_pid_init", pid: 1 }));
      expect(store.get("run_pid_init")?.state).toBe("running");
      // kill(0) and kill(-1) address process groups, so they would always look alive.
      for (const pid of [0, -1]) {
        store.save(orphan({ runId: "run_pid_bad", pid }));
        expect(store.get("run_pid_bad")?.state, String(pid)).toBe("interrupted");
      }
    },
  );
});

describe.each(STORES)("%s lookups", (_name, make) => {
  it("order attempts by number, not by run id", () => {
    const store = make();
    for (const attempt of [1, 2, 3])
      store.save(rec({ runId: `run_try_${9 - attempt}`, idempotencyKey: "k", attempt }));
    expect(idsOf(store)).toEqual(["run_try_6", "run_try_7", "run_try_8"]);
  });

  it("prefer the newest attempt, and the higher attempt within one millisecond", () => {
    const store = make();
    for (const attempt of [1, 3, 2])
      store.save(rec({ runId: `run_try_${attempt}`, idempotencyKey: "k", attempt }));
    expect(store.findByIdempotencyKey("k")?.runId).toBe("run_try_3");
    expect(idsOf(store)).toEqual(["run_try_3", "run_try_2", "run_try_1"]);
    store.save(rec({ runId: "run_try_4", idempotencyKey: "k", attempt: 1, enqueuedAt: T0 + 1 }));
    expect(store.findByIdempotencyKey("k")?.runId).toBe("run_try_4");
    expect(store.findByIdempotencyKey("other")).toBeNull();
  });

  it("skip a refused run and never answer for a fan-out parent with one of its legs", () => {
    const store = make();
    const key = { idempotencyKey: "k", tool: "delegate_many" };
    store.save(rec({ runId: "run_leg_1", ...key }));
    expect(store.findByIdempotencyKey("k", true)).toBeNull();
    store.save(rec({ runId: "run_parent_1", ...key, fanoutParent: true, enqueuedAt: T0 + 1 }));
    const refused = { state: "failed", finishedReason: "not_started" } as const;
    store.save(rec({ runId: "run_refused_1", ...key, ...refused, enqueuedAt: T0 + 2 }));
    expect(store.findByIdempotencyKey("k", true)?.runId).toBe("run_parent_1");
    expect(store.findByIdempotencyKey("k")?.runId).toBe("run_leg_1");
    // Saved before `fanoutParent` existed: only a parent carries a fan-out summary.
    const fanout = { total: 1, completed: 1, answered: 1, legs: [] };
    store.save(rec({ runId: "run_parent_0", ...key, idempotencyKey: "old", fanout }));
    expect(store.findByIdempotencyKey("old", true)?.runId).toBe("run_parent_0");
    expect(store.findByIdempotencyKey("old")).toBeNull();
  });

  it("restore a session's model only from a turn that ran in that session", () => {
    const store = make();
    store.save(rec({ runId: "run_real_1", sessionId: "s", model: "good" }));
    const lost = { state: "failed", failureKind: "session_not_found" } as const;
    store.save(
      rec({ runId: "run_lost_1", sessionId: "s", model: "bad", ...lost, enqueuedAt: T0 + 1 }),
    );
    expect(store.findModelBySession("s")).toBe("good");
    expect(store.findModelBySession("another")).toBeUndefined();
  });

  it("hand out data a caller cannot use to change the stored record", () => {
    const store = make();
    store.save(rec({ output: "kept", steering: [steer("pending")] }));
    store.get("run_gap_0001")!.output = "changed";
    store.list(1)[0]!.output = "changed";
    try {
      store.list(1)[0]!.steering!.push(steer("dropped"));
    } catch {
      // FileRunStore freezes nested data; MemoryRunStore hands out a clone.
    }
    expect(store.get("run_gap_0001")).toMatchObject({ output: "kept" });
    expect(store.list(1)[0]?.output).toBe("kept");
    expect(store.list(1)[0]?.steering).toHaveLength(1);
  });

  it("honour the list limit, newest first", () => {
    const store = make();
    for (let i = 0; i < 4; i++) store.save(rec({ runId: `run_lim_${i}`, enqueuedAt: T0 + i }));
    expect(store.list(2).map((r) => r.runId)).toEqual(["run_lim_3", "run_lim_2"]);
    expect(store.list(0)).toHaveLength(1);
  });
});

describe("record rules", () => {
  const usage = {
    inputTokens: 9,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 9,
  };

  it("replay a cancelled write that may have edited files, and nothing that never ran", () => {
    const cancelled = rec({ state: "cancelled", startedAt: T0 });
    expect(isReusableForIdempotency(cancelled)).toBe(true);
    expect(isReusableForIdempotency({ ...cancelled, lane: "read" })).toBe(false);
    expect(isReusableForIdempotency({ ...cancelled, startedAt: undefined })).toBe(false);
    const refused = rec({ state: "failed", finishedReason: "not_started" });
    expect(isReusableForIdempotency(refused)).toBe(false);
    expect(modelOfSession({ ...refused, sessionId: "s", model: "m" }, "s")).toBeUndefined();
  });

  it.each([{ lastStep: 2 }, { liveSteps: 1 }, { liveUsage: usage }])(
    "count %j as evidence that a turn ran",
    (seen) => {
      expect(isReusableForIdempotency(rec({ state: "cancelled", ...seen }))).toBe(true);
    },
  );

  it("call usage complete only when the record can know it", () => {
    expect(recordUsageKnown(rec({ state: "completed" }))).toBe(true);
    expect(recordUsageKnown(rec({ state: "running" }))).toBe(true);
    expect(recordUsageKnown(rec({ state: "failed" }))).toBe(false);
    expect(recordUsageKnown(rec({ state: "timed_out" }))).toBe(false);
    expect(recordUsageKnown(rec({ state: "completed", usageKnown: false }))).toBe(false);
  });
});
