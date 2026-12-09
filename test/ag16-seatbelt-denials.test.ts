// AG-16: macOS Seatbelt denial tagging, log capture, diagnostic rendering,
// privacy-safe FaultLog recording, and `sockets` capability profile.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SANDBOX_EXEC, sandboxConfinement } from "../src/confine.js";
import type { Delegator } from "../src/delegation.js";
import type { FaultEntry, FaultLog } from "../src/fault-log.js";
import { MemoryRunStore } from "../src/run-store.js";
import { makeDenialTag, parseSeatbeltLog, querySeatbeltDenials } from "../src/sandbox-denials.js";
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
    "macOS E2E: captures a real sandbox-exec write denial via per-run DENIAL_TAG and /usr/bin/log",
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

      expect(() =>
        execFileSync(wrapped.file, wrapped.args, { cwd: allowed, stdio: "pipe" }),
      ).toThrow();

      const denials = await querySeatbeltDenials(tag, startedAt);
      expect(
        denials.some((d) => d.path === forbidden && d.operation.startsWith("file-write")),
      ).toBe(true);
    },
  );
});
