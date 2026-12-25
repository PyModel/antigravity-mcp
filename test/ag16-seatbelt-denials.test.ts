// AG-16: macOS Seatbelt denial tagging, log capture, diagnostic rendering,
// privacy-safe FaultLog recording, and `sockets` capability profile.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_EXEC, sandboxConfinement } from "../src/confine.js";
import type { Delegator } from "../src/delegation.js";
import type { FaultEntry, FaultLog } from "../src/fault-log.js";
import {
  collectRunSeatbeltDenials,
  FAILED_RUN_DENIAL_SETTLE_MS,
  seatbeltDenialCollector,
} from "../src/delegation-helpers.js";
import { MemoryRunStore, type SeatbeltDenial } from "../src/run-store.js";
import {
  makeDenialTag,
  mergeSeatbeltDenials,
  parseSeatbeltLog,
  pollSeatbeltDenials,
  querySeatbeltLog,
  seatbeltLogPredicate,
  startSeatbeltLogStream,
} from "../src/sandbox-denials.js";
import { resolveWriteProfileCarveOuts } from "../src/sandbox-profiles.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const live: Delegator[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const d of live.splice(0)) d.shutdown();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const asCall = (r: ToolResponse) => r as CallToolResult;
const textOf = (r: ToolResponse) =>
  (asCall(r).content ?? []).map((c) => ("text" in c ? c.text : "")).join("\n");
const SECRET = "ghp_1234567890abcdefghij1234567890";
/**
 * The real-log test checks that a denial is captured, not how fast macOS logs it. A loaded
 * hosted runner can lag for seconds. A denial ends the wait at once.
 */
const E2E_SETTLE_MS = 15_000;

function memoryFaultLog(): FaultLog & { entries: FaultEntry[] } {
  const entries: FaultEntry[] = [];
  return {
    entries,
    record(input) {
      entries.push({ ...input, at: Date.now(), lastAt: Date.now(), count: 1 });
      return true;
    },
    recent(limit = 10) {
      return entries.slice(-limit);
    },
  };
}

describe("AG-16: Seatbelt denial tagging, parsing, and reporting", () => {
  it("parses compact macOS sandbox log entries by per-run tag, aggregating duplicates and dropping /dev/dtracehelper", () => {
    const tag = "agy_sb_run123_deadbeef";
    const sample = [
      "Timestamp               Ty Process[PID:TID]",
      "2026-12-09 18:44:39.150 E  kernel[0:1] [com.apple.sandbox.reporting:violation] Sandbox: go(100) deny(1) file-write-data /dev/dtracehelper",
      tag,
      "2026-12-09 18:44:39.160 E  kernel[0:2] [com.apple.sandbox.reporting:violation] Sandbox: go(101) deny(1) file-write-create /Users/me/Library/Caches/go-build/ab/cd",
      tag,
      "2026-12-09 18:44:39.170 E  kernel[0:3] [com.apple.sandbox.reporting:violation] 3 duplicate reports for Sandbox: go(101) deny(1) file-write-create /Users/me/Library/Caches/go-build/ab/cd",
      tag,
      "2026-12-09 18:44:39.180 E  kernel[0:4] [com.apple.sandbox.reporting:violation] Sandbox: psql(102) deny(1) file-write-data /var/run/postgresql/.s.PGSQL.5432",
      tag,
      "2026-12-09 18:44:39.190 E  kernel[0:5] [com.apple.sandbox.reporting:violation] Sandbox: other(103) deny(1) file-write-create /unrelated/path",
      "agy_sb_other_tag",
    ].join("\n");

    const denials = parseSeatbeltLog(sample, tag);
    expect(denials).toEqual([
      {
        process: "go",
        operation: "file-write-create",
        path: "/Users/me/Library/Caches/go-build/ab/cd",
        count: 4,
      },
      {
        process: "psql",
        operation: "file-write-data",
        path: "/var/run/postgresql/.s.PGSQL.5432",
        count: 1,
      },
    ]);
  });

  it("parses kernel-emitted (Sandbox) reports with an empty subsystem from log show and log stream", () => {
    const tag = "agy_sb_e2e_0badf00d";
    const forbidden = "/private/tmp/agy ag16/forbidden.txt";
    const showOutput = [
      "Timestamp               Ty Process[PID:TID]",
      `2026-12-11 10:00:00.123 E  kernel[0:1a2b3] (Sandbox) Sandbox: bash(47409) deny(1) file-write-create ${forbidden}`,
      tag,
    ].join("\n");
    const streamOutput = [
      `Filtering the log data using "eventMessage CONTAINS \\"${tag}\\""`,
      "Timestamp               Ty Process[PID:TID]",
      `2026-12-11 10:00:00.123 E  kernel[0:1a2b3] (Sandbox) Sandbox: bash(47409) deny(1) file-write-create ${forbidden}`,
      tag,
      `2026-12-11 10:00:00.124 E  kernel[0:1a2b4] [com.apple.sandbox.reporting:violation] Sandbox: sh(47410) deny(1) file-write-data /etc/hosts ${tag}`,
      `2026-12-11 10:00:00.125 E  kernel[0:1a2b5] (Sandbox) Sandbox: sh(47411) deny(1) file-write-data /etc/other`,
      "agy_sb_e2e_ffffffff",
    ].join("\r\n");
    const created = { process: "bash", operation: "file-write-create", path: forbidden, count: 1 };
    expect(parseSeatbeltLog(showOutput, tag)).toEqual([created]);
    expect(parseSeatbeltLog(streamOutput, tag)).toEqual([
      created,
      { process: "sh", operation: "file-write-data", path: "/etc/hosts", count: 1 },
    ]);
  });

  it("queries both the sandbox reporting subsystem and kernel Sandbox sender for the tag", () => {
    const predicate = seatbeltLogPredicate("agy_sb_run_1234abcd");
    expect(predicate).toBe(
      '(subsystem == "com.apple.sandbox.reporting" OR senderImagePath ENDSWITH "Sandbox") AND eventMessage CONTAINS "agy_sb_run_1234abcd"',
    );
    expect(() => seatbeltLogPredicate('x" OR 1 == 1')).toThrow(/invalid/);
  });

  it("polls a lagging log query until the denial appears, and gives up at the deadline", async () => {
    const denial: SeatbeltDenial = {
      process: "sh",
      operation: "file-write-create",
      path: "/tmp/x",
      count: 1,
    };
    let clock = 1_000;
    const sleeps: number[] = [];
    const timing = {
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    };
    const answers: SeatbeltDenial[][] = [[], [], [denial]];
    const calls: [string, number][] = [];
    const lagging = async (tag: string, startedAt: number) => {
      calls.push([tag, startedAt]);
      return answers.shift() ?? [];
    };
    await expect(
      pollSeatbeltDenials(lagging, "agy_sb_t_1", 500, { timeoutMs: 10_000, ...timing }),
    ).resolves.toEqual([denial]);
    expect(calls).toEqual([
      ["agy_sb_t_1", 500],
      ["agy_sb_t_1", 500],
      ["agy_sb_t_1", 500],
    ]);
    expect(sleeps).toEqual([500, 1_000]);

    sleeps.length = 0;
    let emptyCalls = 0;
    const never = async () => {
      emptyCalls++;
      if (emptyCalls === 2) throw new Error("log show timed out");
      return [];
    };
    await expect(
      pollSeatbeltDenials(never, "agy_sb_t_1", 500, { timeoutMs: 1_200, ...timing }),
    ).resolves.toEqual([]);
    expect(sleeps).toEqual([500, 700]);
    expect(emptyCalls).toBe(3);

    emptyCalls = 0;
    sleeps.length = 0;
    await pollSeatbeltDenials(never, "agy_sb_t_1", 500, { timeoutMs: 0, ...timing });
    expect(emptyCalls).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it("asks again after the budget when slow or failed queries used it up", async () => {
    const denial: SeatbeltDenial = {
      process: "sh",
      operation: "file-write-create",
      path: "/tmp/late",
      count: 1,
    };
    let clock = 0;
    const timing = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
    };
    // `log show` takes 3 s here, and the log ingests the report after 2.5 s.
    const starts: number[] = [];
    const slow = (fails: boolean) => async () => {
      const askedAt = clock;
      starts.push(askedAt);
      clock += 3_000;
      if (fails) throw new Error("log show timed out");
      return askedAt >= 2_500 ? [denial] : [];
    };
    await expect(
      pollSeatbeltDenials(slow(false), "agy_sb_t_1", 0, { timeoutMs: 2_000, ...timing }),
    ).resolves.toEqual([denial]);
    expect(starts).toEqual([0, 3_000]);

    // An unreadable log is an error, not an empty answer, and the retries still end.
    clock = 0;
    starts.length = 0;
    await expect(
      pollSeatbeltDenials(slow(true), "agy_sb_t_1", 0, { timeoutMs: 2_000, ...timing }),
    ).rejects.toThrow("log show timed out");
    expect(starts).toEqual([0, 3_000]);
  });

  it("records a fault when a failed run's log cannot be read and the live stream saw nothing", async () => {
    const denial: SeatbeltDenial = {
      process: "sh",
      operation: "file-write-create",
      path: "/tmp/private-name",
      count: 1,
    };
    const collect = async (streamed: SeatbeltDenial[], settleMs: number) => {
      const faults = memoryFaultLog();
      const result = await collectRunSeatbeltDenials(
        {
          faultLog: faults,
          querySeatbeltDenials: async () => {
            throw new Error("log show failed for /tmp/private-name");
          },
        },
        "agy_sb_t_4",
        0,
        settleMs,
        { ready: async () => {}, denials: () => [], stop: async () => streamed },
      );
      return { result, faults: faults.entries };
    };

    const unread = await collect([], 1);
    expect(unread.result).toBeUndefined();
    expect(unread.faults).toMatchObject([
      { category: "sandbox_log_error", component: "confine", code: "seatbelt_log_unreadable" },
    ]);
    expect(unread.faults[0]!.summary).not.toContain("private-name");

    // A clean run is not missing an explanation.
    expect((await collect([], 0)).faults).toEqual([]);

    const streamed = await collect([denial], 1);
    expect(streamed.result).toEqual([denial]);
    expect(streamed.faults.map((f) => f.category)).toEqual(["sandbox_denied"]);
  });

  it("queries once for a clean run and retries a lagging log only when settle time is given", async () => {
    const denial: SeatbeltDenial = {
      process: "sh",
      operation: "file-write-data",
      path: "/tmp/y",
      count: 1,
    };
    let calls = 0;
    const clean = {
      querySeatbeltDenials: async (): Promise<SeatbeltDenial[]> => {
        calls++;
        return [];
      },
    };
    await expect(collectRunSeatbeltDenials(clean, "agy_sb_t_2", 0)).resolves.toBeUndefined();
    expect(calls).toBe(1);

    calls = 0;
    const faults = memoryFaultLog();
    const lagging = {
      faultLog: faults,
      querySeatbeltDenials: async () => (++calls >= 2 ? [denial] : []),
    };
    await expect(collectRunSeatbeltDenials(lagging, "agy_sb_t_2", 0, 5_000)).resolves.toEqual([
      denial,
    ]);
    expect(calls).toBe(2);
    expect(faults.entries[0]?.category).toBe("sandbox_denied");
    expect(FAILED_RUN_DENIAL_SETTLE_MS).toBeGreaterThan(0);
  });

  it("reads the run's live log stream first, merges it with log show, and always stops it", async () => {
    const write = (count: number): SeatbeltDenial => ({
      process: "sh",
      operation: "file-write-create",
      path: "/tmp/blocked.txt",
      count,
    });
    const fakeStream = (seen: SeatbeltDenial[], final: SeatbeltDenial[] = seen) => {
      let stops = 0;
      return {
        ready: async () => {},
        denials: () => seen,
        stop: async () => {
          stops++;
          return final;
        },
        stops: () => stops,
      };
    };

    // A denial the stream already holds needs no `log show` call.
    let logShowCalls = 0;
    const deps = {
      querySeatbeltDenials: async (): Promise<SeatbeltDenial[]> => {
        logShowCalls++;
        return [];
      },
    };
    const caught = fakeStream([write(1)], [write(3)]);
    await expect(collectRunSeatbeltDenials(deps, "agy_sb_t_3", 0, 0, caught)).resolves.toEqual([
      write(3),
    ]);
    expect(logShowCalls).toBe(0);
    expect(caught.stops()).toBe(1);

    // An empty stream falls back to `log show` and is still stopped.
    const quiet = fakeStream([]);
    await expect(
      collectRunSeatbeltDenials(deps, "agy_sb_t_3", 0, 0, quiet),
    ).resolves.toBeUndefined();
    expect(logShowCalls).toBe(1);
    expect(quiet.stops()).toBe(1);

    // The collector starts the stream once, at the first spawn, and release stops it.
    let starts = 0;
    const released = fakeStream([]);
    const collector = seatbeltDenialCollector(
      {
        ...deps,
        startSeatbeltLogStream: () => {
          starts++;
          return released;
        },
      },
      "agy_sb_t_3",
      0,
      60_000,
    );
    collector.start();
    collector.start();
    collector.release();
    expect(starts).toBe(1);
    expect(released.stops()).toBe(1);

    expect(mergeSeatbeltDenials([write(2)], [write(5), { ...write(1), path: "/tmp/b" }])).toEqual([
      write(5),
      { ...write(1), path: "/tmp/b" },
    ]);
  });

  it("surfaces Seatbelt denials on RunRecord, failed replies, and privacy-safe FaultLog while redacting secret paths", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag16-")));
    dirs.push(dir);
    let capturedTag: string | undefined;

    const agy = fakeAgy({
      envelope: {
        status: "ERROR",
        error: "fixture teardown failed",
        response: "partial test output",
      },
      exitCode: 1,
    });
    const store = new MemoryRunStore();
    const faults = memoryFaultLog();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      confinement: sandboxConfinement(),
      faultLog: faults,
      querySeatbeltDenials: async (tag) => {
        capturedTag = tag;
        return [
          {
            process: "go",
            operation: "file-write-create",
            path: `/tmp/secret-${SECRET}/fixture.pid`,
            count: 2,
          },
        ];
      },
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const res = await delegate({
      prompt: "run integration fixture",
      cwd: dir,
      write: true,
      write_scope: "workspace",
    });
    expect(capturedTag).toMatch(/^agy_sb_/);
    expect(asCall(res).isError).toBe(true);
    const txt = textOf(res);
    expect(txt).toContain("SEATBELT WRITE DENIALS");
    expect(txt).toContain("go: file-write-create");
    expect(txt).toContain("(x2)");
    expect(txt).not.toContain(SECRET);
    expect(txt).toContain("[redacted github token]");

    // Persisted record and get_run also carry redacted denials.
    const rec = store.list(5)[0]!;
    expect(rec.seatbeltDenials?.[0]?.path).not.toContain(SECRET);
    expect(textOf(await getRun({ run_id: rec.runId }))).toContain("SEATBELT WRITE DENIALS");

    // FaultLog records privacy-safe summary without raw paths or secrets.
    expect(faults.entries).toHaveLength(1);
    expect(faults.entries[0]?.category).toBe("sandbox_denied");
    expect(faults.entries[0]?.component).toBe("confine");
    expect(faults.entries[0]?.summary).toContain("proc=go");
    expect(faults.entries[0]?.summary).not.toContain("fixture.pid");
    expect(faults.entries[0]?.summary).not.toContain(SECRET);
  });

  it("re-queries Seatbelt denials after a failed confined run until the lagging log reports them", async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag16-lag-")));
    dirs.push(dir);
    let queries = 0;
    const { cfg, delegator } = makeDelegator({
      spawn: fakeAgy({ envelope: { status: "ERROR", error: "write failed" }, exitCode: 1 }).spawn,
      runStore: new MemoryRunStore(),
      confinement: sandboxConfinement(),
      querySeatbeltDenials: async () =>
        ++queries < 2
          ? []
          : [{ process: "sh", operation: "file-write-create", path: "/tmp/late", count: 1 }],
    });
    live.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = await delegate({
      prompt: "write",
      cwd: dir,
      write: true,
      write_scope: "workspace",
    });
    expect(asCall(res).isError).toBe(true);
    expect(textOf(res)).toContain("SEATBELT WRITE DENIALS");
    expect(textOf(res)).toContain("sh: file-write-create");
    expect(queries).toBe(2);
  });

  it("sockets profile includes Docker and Postgres/runtime socket directories", () => {
    const carves = resolveWriteProfileCarveOuts(
      ["sockets"],
      { PGHOST: "/custom/pg-sock", XDG_RUNTIME_DIR: "/custom/xdg-run" },
      "/Users/tester",
    );
    expect(carves.files).toContain("/var/run/docker.sock");
    expect(carves.dirs).toContain("/var/run/postgresql");
    expect(carves.dirs).toContain("/custom/pg-sock");
    expect(carves.dirs).toContain("/custom/xdg-run");
    expect(carves.dirs).toContain("/Users/tester/Library/Application Support/Postgres");
  });

  it.skipIf(
    process.platform !== "darwin" || !existsSync(SANDBOX_EXEC) || !existsSync("/usr/bin/log"),
  )(
    "macOS E2E: captures a real sandbox-exec write denial via the run's log stream and /usr/bin/log",
    async () => {
      const base = realpathSync(mkdtempSync(path.join(tmpdir(), "agy-ag16-e2e-")));
      dirs.push(base);
      const allowed = path.join(base, "allowed");
      const forbidden = path.join(base, "forbidden-file.txt");
      mkdirSync(allowed, { recursive: true });

      const tag = makeDenialTag("e2e");
      const startedAt = Date.now();
      const confinement = sandboxConfinement([], { writableDirs: [] });
      const wrapped = confinement.wrapWrite!("/bin/sh", ["-c", `echo blocked > "${forbidden}"`], {
        scope: "workspace",
        allowedDirs: [allowed],
        allowedFiles: [],
        denialTag: tag,
      });

      // The product path: the run's own live stream (AG-27), then `log show`.
      const runStream = startSeatbeltLogStream(tag, 60_000);
      expect(runStream, "log stream could not start").toBeDefined();
      await runStream!.ready();
      // Diagnostic only: an independent raw stream tells "logged" from "never logged".
      const stream = await startLogStream(seatbeltLogPredicate(tag));
      let sandboxFailure = "";
      try {
        expect(() => {
          try {
            execFileSync(wrapped.file, wrapped.args, { cwd: allowed, stdio: "pipe" });
          } catch (err) {
            const e = err as { status?: number | null; stderr?: Buffer | string };
            sandboxFailure = `exit=${e.status ?? "?"} stderr=${String(e.stderr ?? "").trim() || "(empty)"}`;
            throw err;
          }
        }).toThrow();

        const denials =
          (await collectRunSeatbeltDenials({}, tag, startedAt, E2E_SETTLE_MS, runStream)) ?? [];
        const isForbidden = (d: SeatbeltDenial) =>
          d.path === forbidden && d.operation.startsWith("file-write");
        if (denials.some(isForbidden)) return;

        const streamOut = await stream.stop();
        const lastQuery = await querySeatbeltLog(tag, startedAt);
        const streamSaw = parseSeatbeltLog(streamOut, tag).some(isForbidden);
        const logSaw = lastQuery.denials.some(isForbidden);
        // A blocked write prints "Operation not permitted" when the sandbox works;
        // only `sandbox_apply` means the profile itself failed to load.
        const diagnosis = [
          `verdict: ${
            /sandbox_apply/.test(sandboxFailure)
              ? "sandbox not applied"
              : streamSaw
                ? "logged (seen by a raw log stream) but missed by the run's stream and log show"
                : logSaw
                  ? "logged late (log show found it after the collector gave up)"
                  : lastQuery.error
                    ? "log show failed and log stream saw no tagged denial"
                    : "not logged (log stream saw no tagged denial)"
          }`,
          `tag=${tag} forbidden=${forbidden}`,
          `sandbox-exec: ${sandboxFailure}`,
          `last log show error: ${lastQuery.error ?? "(none)"}`,
          `last log show output:\n${tail(lastQuery.raw)}`,
          `log stream output:\n${tail(streamOut)}`,
        ].join("\n");
        expect(denials.some(isForbidden), diagnosis).toBe(true);
      } finally {
        await stream.stop();
        await runStream?.stop();
      }
    },
    45_000,
  );

  it.skipIf(process.platform !== "darwin" || !existsSync("/usr/bin/log"))(
    "macOS E2E: a run's log stream does not outlive a bridge killed by SIGKILL",
    async () => {
      const fixture = path.join(import.meta.dirname, "fixtures", "seatbelt-stream-orphan.mts");
      // The fixture ends itself with SIGKILL, so read its stdout rather than its status.
      const out = spawnSync(process.execPath, [fixture], {
        encoding: "utf8",
        timeout: 15_000,
      }).stdout.trim();
      const [tag, alive] = out.split(" ");
      expect(alive, `fixture output: ${out}`).toBe("alive=true");
      const running = () => {
        try {
          execFileSync("/usr/bin/pgrep", ["-f", `log stream.*${tag}`]);
          return true;
        } catch {
          return false;
        }
      };
      const deadline = Date.now() + 5_000;
      while (running() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(running(), `log stream for ${tag} outlived its parent`).toBe(false);
    },
    30_000,
  );
});

const tail = (s: string, max = 4_000) => (s.length > max ? `...${s.slice(-max)}` : s || "(empty)");

/** Starts `log stream` and resolves once it prints its header (or after 3 s). */
async function startLogStream(predicate: string): Promise<{ stop: () => Promise<string> }> {
  const child = spawn("/usr/bin/log", ["stream", "--style", "compact", "--predicate", predicate], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("error", (err) => {
    out += `log stream spawn error: ${err.message}\n`;
  });
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (out += d.toString()));
  await Promise.race([
    new Promise<void>((resolve) => child.stdout.once("data", () => resolve())),
    closed,
    new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
  ]);
  return {
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGINT");
      await Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      return out;
    },
  };
}
