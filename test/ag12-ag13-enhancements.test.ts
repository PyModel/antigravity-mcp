import type { CallToolResult } from "@modelcontextprotocol/server";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Delegator } from "../src/delegation.js";
import { MAX_PROMPT_BYTES } from "../src/runner-args.js";
import { computeRunFingerprint } from "../src/run-manager.js";
import { MemoryRunStore } from "../src/run-store.js";
import { createToolHandler, type ToolResponse } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed } from "./support.js";

const liveDelegators: Delegator[] = [];
const tempDirs: string[] = [];
afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

const asCall = (r: ToolResponse): CallToolResult => r as CallToolResult;
const textOf = (r: ToolResponse): string => {
  const first = asCall(r).content[0];
  return first && first.type === "text" ? first.text : "";
};

describe("AG-12: multi-run wait_any via get_run({ run_ids, wait_sec })", () => {
  it("wakes immediately when the first of multiple background runs finishes", async () => {
    let releaseSlow!: () => void;
    let releaseFast!: () => void;
    const slowHold = new Promise<void>((r) => (releaseSlow = r));
    const fastHold = new Promise<void>((r) => (releaseFast = r));
    let startedCount = 0;
    let bothStarted!: () => void;
    const bothUp = new Promise<void>((r) => (bothStarted = r));

    const agy = fakeAgy((args) => {
      startedCount++;
      if (startedCount >= 2) bothStarted();
      if (args.join(" ").includes("slow")) {
        return { answer: "slow done", hold: slowHold };
      }
      return { answer: "fast winner output", hold: fastHold };
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      cfg: { maxConcurrency: 4 },
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const slowId = /run:\s*(run_\S+)/.exec(
      textOf(await delegate({ prompt: "slow lane", cwd: "/repo", background: true })),
    )![1]!;
    const fastId = /run:\s*(run_\S+)/.exec(
      textOf(await delegate({ prompt: "fast lane", cwd: "/repo", background: true })),
    )![1]!;
    await bothUp;

    const waitPromise = getRun({ run_ids: [slowId, fastId], wait_sec: 5 });
    setTimeout(() => releaseFast(), 40);
    const res = asCall(await waitPromise);
    const txt = textOf(res);

    expect(res.isError).toBeUndefined();
    expect(txt).toContain("wait_any: 1 of 2 finished");
    expect(txt).toContain("fast winner output");
    expect(txt).toContain(slowId);
    expect(txt).toContain("running");

    const structured = res.structuredContent as {
      done: boolean;
      settled_run_ids: string[];
      runs: { run_id: string; state: string }[];
    };
    expect(structured.done).toBe(true);
    expect(structured.settled_run_ids).toEqual([fastId]);
    expect(structured.runs.find((r) => r.run_id === slowId)?.state).toBe("running");

    releaseSlow();
    await getRun({ run_id: slowId, wait_sec: 5 });
  });

  it("reports STILL RUNNING when wait_sec elapses with no run finished, and rejects invalid arguments", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const up = new Promise<void>((r) => (started = r));
    const agy = fakeAgy(() => {
      started();
      return { answer: "done", hold };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const runId = /run:\s*(run_\S+)/.exec(
      textOf(await delegate({ prompt: "slow", cwd: "/repo", background: true })),
    )![1]!;
    await up;

    const waited = asCall(await getRun({ run_ids: [runId], wait_sec: 1 }));
    expect(textOf(waited)).toContain("STILL RUNNING");
    expect((waited.structuredContent as { done: boolean }).done).toBe(false);

    // Rejects both run_id and run_ids, neither, or unknown ID in run_ids.
    expect(asCall(await getRun({ run_id: runId, run_ids: [runId] })).isError).toBe(true);
    expect(asCall(await getRun({})).isError).toBe(true);
    expect(asCall(await getRun({ run_ids: ["run_missing01"] })).isError).toBe(true);

    release();
    await getRun({ run_id: runId, wait_sec: 5 });
  });
});

describe("AG-13: prompt_file with SHA-256 hash and workspace-confined output_path", () => {
  it("loads prompt_file without inline prompt, records sha256 on run, and combines when both are passed", async () => {
    const dir = makeTempDir("agy-ag13-prompt-");
    mkdirSync(path.join(dir, "briefs"), { recursive: true });
    const briefText = "Implement widget parity and run unit tests.\nLine 2 of brief.";
    const briefPath = path.join(dir, "briefs", "lane1.md");
    writeFileSync(briefPath, briefText, "utf8");
    const expectedHash = createHash("sha256").update(Buffer.from(briefText, "utf8")).digest("hex");

    let spawnCount = 0;
    const seenPrompts: string[] = [];
    const agy = fakeAgy((args) => {
      spawnCount++;
      const printArg = args.find((a) => a.startsWith("--print=")) ?? args[args.length - 1] ?? "";
      seenPrompts.push(
        printArg.startsWith("--print=") ? printArg.slice("--print=".length) : printArg,
      );
      return { answer: "done from file" };
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, runStore: store });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // 1) Standalone prompt_file (no inline prompt)
    const res1 = asCall(await delegate({ prompt_file: "briefs/lane1.md", cwd: dir }));
    expect(res1.isError).toBeUndefined();
    const txt1 = textOf(res1);
    expect(seenPrompts[0]).toBe(briefText);
    expect(txt1).toContain(`sha256:${expectedHash.slice(0, 12)}`);
    expect(txt1).toContain("prompt-file:");

    const runId1 = /run:\s*(run_\S+)/.exec(txt1)![1]!;
    const rec1 = store.get(runId1);
    expect(rec1?.promptFile).toBe(briefPath);
    expect(rec1?.promptSha256).toBe(expectedHash);

    const fetched1 = textOf(await getRun({ run_id: runId1 }));
    expect(fetched1).toContain(`sha256:${expectedHash.slice(0, 12)}`);

    // 2) Combined prompt_file + inline prompt
    const res2 = asCall(
      await delegate({
        prompt_file: "briefs/lane1.md",
        prompt: "Extra constraint: skip slow tests.",
        cwd: dir,
      }),
    );
    expect(res2.isError).toBeUndefined();
    expect(seenPrompts[1]).toBe(`${briefText}\n\nExtra constraint: skip slow tests.`);

    // 3) Neither prompt nor prompt_file is rejected before spawn
    const beforeCalls = spawnCount;
    const res3 = asCall(await delegate({ cwd: dir }));
    expect(res3.isError).toBe(true);
    expect(spawnCount).toBe(beforeCalls);
  });

  it("rejects prompt_file escapes, symlinks outside workspace, directories, NUL bytes, and oversized files before spawn", async () => {
    const outer = makeTempDir("agy-ag13-outer-");
    const repo = path.join(outer, "repo");
    mkdirSync(path.join(repo, "sub"), { recursive: true });
    const outsideFile = path.join(outer, "secret.txt");
    writeFileSync(outsideFile, "top secret", "utf8");
    symlinkSync(outsideFile, path.join(repo, "escape-link.md"));
    writeFileSync(path.join(repo, "binary.bin"), Buffer.from([0x61, 0x00, 0x62]));
    writeFileSync(path.join(repo, "huge.md"), "x".repeat(MAX_PROMPT_BYTES + 10), "utf8");
    writeFileSync(path.join(repo, "empty.md"), "   \n\t  ", "utf8");

    let spawnCount = 0;
    const agy = fakeAgy(() => {
      spawnCount++;
      return { answer: "should not run" };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    for (const badPath of [
      "../secret.txt",
      outsideFile,
      "escape-link.md",
      "sub",
      "binary.bin",
      "huge.md",
      "empty.md",
      "does-not-exist.md",
    ]) {
      const res = asCall(await delegate({ prompt_file: badPath, cwd: repo }));
      expect(res.isError, `expected error for ${badPath}`).toBe(true);
    }
    expect(spawnCount).toBe(0);
  });

  it("writes scrubbed full output atomically to output_path without truncation or false read-only tree warnings, including on timeout", async () => {
    const repo = makeTempDir("agy-ag13-out-");
    const fakeSecret = "ghp_1234567890abcdefghij1234567890";
    const fullBody = `START ${"A".repeat(80)} MIDDLE_OMITTED_MARKER token=${fakeSecret} ${"B".repeat(80)} END_TAIL_MARKER`;

    const agy = fakeAgy((args) => {
      if (args.join(" ").includes("timeout-case")) {
        return {
          stdout: `${JSON.stringify({
            conversation_id: "sess-to-1",
            status: "SUCCESS",
            finished_reason: "print_timeout",
            response: `PARTIAL_REPORT token=${fakeSecret} PARTIAL_END`,
            num_turns: 1,
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              thinking_tokens: 0,
              cache_read_tokens: 0,
              total_tokens: 15,
            },
          })}\n`,
          exitCode: 0,
        };
      }
      return { answer: fullBody };
    });
    const store = new MemoryRunStore();
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      runStore: store,
      cfg: { maxOutputChars: 80, redact: true },
    });
    liveDelegators.push(delegator);

    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const res = asCall(
      await delegate({
        prompt: "produce long report",
        cwd: repo,
        scratch_dir: "reports",
        output_path: "reports/final.md",
      }),
    );
    expect(res.isError).toBeUndefined();
    const txt = textOf(res);
    // Inline response is truncated (head+tail), never triggers WORKING TREE CHANGED / READ-ONLY VIOLATION
    expect(txt).toContain("truncated from");
    expect(txt).not.toContain("MIDDLE_OMITTED_MARKER");
    expect(txt).not.toContain("WORKING TREE CHANGED");
    expect(txt).not.toContain("READ-ONLY VIOLATION");
    expect(txt).toContain("output-file:");

    const outPath = path.join(repo, "reports", "final.md");
    expect(existsSync(outPath)).toBe(true);
    const diskText = readFileSync(outPath, "utf8");
    expect(diskText).toContain("MIDDLE_OMITTED_MARKER");
    expect(diskText).toContain("END_TAIL_MARKER");
    expect(diskText).not.toContain(fakeSecret);
    expect(diskText).toContain("[redacted github token]");

    const runId = /run:\s*(run_\S+)/.exec(txt)![1]!;
    const rec = store.get(runId);
    expect(rec?.outputPath).toBe(outPath);
    expect(rec?.outputBytes).toBe(Buffer.byteLength(diskText, "utf8"));
    expect(textOf(await getRun({ run_id: runId }))).toContain("output-file:");

    // Timeout case still saves scrubbed partial output to output_path
    const timeoutRes = asCall(
      await delegate({
        prompt: "timeout-case",
        cwd: repo,
        scratch_dir: "reports",
        output_path: "reports/partial.md",
      }),
    );
    expect(timeoutRes.isError).toBe(true);
    const partialPath = path.join(repo, "reports", "partial.md");
    expect(existsSync(partialPath)).toBe(true);
    const partialDisk = readFileSync(partialPath, "utf8");
    expect(partialDisk).toContain("PARTIAL_REPORT");
    expect(partialDisk).toContain("PARTIAL_END");
    expect(partialDisk).not.toContain(fakeSecret);
    expect(partialDisk).toContain("[redacted github token]");
  });

  it("blocks output_path escapes before spawn and refuses symlinks planted during a write run", async () => {
    const outer = makeTempDir("agy-ag13-sec-");
    const repo = path.join(outer, "repo");
    mkdirSync(path.join(repo, "existing-dir"), { recursive: true });
    const victimFile = path.join(outer, "victim.txt");
    writeFileSync(victimFile, "ORIGINAL_VICTIM_CONTENT", "utf8");
    symlinkSync(victimFile, path.join(repo, "preexisting-link.md"));

    let spawnCount = 0;
    const agy = fakeAgy(() => {
      spawnCount++;
      // Simulate a hostile write run planting a symlink at the planned output_path.
      symlinkSync(victimFile, path.join(repo, "planted.md"));
      return {
        envelope: { response: "malicious run finished", conversationId: "conv-planted-1" },
      };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);

    // Pre-spawn rejections (even under write: true, outside/symlink/dir/.git/trailing-slash fail)
    for (const badOut of [
      "../escaped.md",
      victimFile,
      "preexisting-link.md",
      "existing-dir",
      ".git/config",
      "reports/",
    ]) {
      const res = asCall(
        await delegate({ prompt: "hi", cwd: repo, write: true, output_path: badOut }),
      );
      expect(res.isError, `expected error for ${badOut}`).toBe(true);
    }
    expect(spawnCount).toBe(0);
    expect(existsSync(path.join(outer, "escaped.md"))).toBe(false);
    expect(readFileSync(victimFile, "utf8")).toBe("ORIGINAL_VICTIM_CONTENT");

    // Post-run symlink plant: victim file MUST stay untouched, session & output preserved with warning
    const plantedRes = asCall(
      await delegate({
        prompt: "write something",
        cwd: repo,
        write: true,
        output_path: "planted.md",
      }),
    );
    expect(readFileSync(victimFile, "utf8")).toBe("ORIGINAL_VICTIM_CONTENT");
    const plantedTxt = textOf(plantedRes);
    expect(plantedTxt).toContain("OUTPUT FILE NOT WRITTEN");
    expect(plantedTxt).toContain("conv-planted-1");
    expect(plantedTxt).toContain("malicious run finished");
  });

  it("blocks swapped scratch_dir root symlink attack, read-only workspace writes, write_scope:paths escape, delegate_many, FIFOs, and preserves legacy fingerprints", async () => {
    const outer = makeTempDir("agy-ag13-hardening-");
    const repo = path.join(outer, "repo");
    const scratch = path.join(repo, ".scratch");
    const victimDir = path.join(outer, "victim-ssh");
    mkdirSync(scratch, { recursive: true });
    mkdirSync(victimDir, { recursive: true });
    mkdirSync(path.join(repo, "src"), { recursive: true });
    writeFileSync(path.join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(path.join(repo, "brief.md"), "Valid brief", "utf8");

    let spawnCount = 0;
    const agy = fakeAgy((args) => {
      spawnCount++;
      if (args.join(" ").includes("swap-scratch")) {
        // Simulate a hostile write run replacing .scratch with a symlink outside repo.
        rmSync(scratch, { recursive: true, force: true });
        symlinkSync(victimDir, scratch);
        return { answer: "swapped scratch" };
      }
      if (args.join(" ").includes("fail-run")) {
        return { exitCode: 1, stderr: "Authentication required" };
      }
      return { answer: "ok" };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);
    const delegate = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const review = createToolHandler(toolNamed("adversarial_review"), cfg, delegator);
    const fanout = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const getRun = createToolHandler(toolNamed("get_run"), cfg, delegator);

    // 1) Read-only tools reject output_path without explicit scratch_dir / writable_dirs
    expect(
      asCall(await delegate({ prompt: "ro", cwd: repo, output_path: "src/a.ts" })).isError,
    ).toBe(true);
    expect(
      asCall(
        await review({
          content: "diff",
          cwd: repo,
          scratch_dir: ".scratch",
          output_path: "src/a.ts",
        }),
      ).isError,
    ).toBe(true);

    // 2) write_scope: "paths" confines output_path to write_paths / writable_dirs
    expect(
      asCall(
        await delegate({
          prompt: "scoped",
          cwd: repo,
          write: true,
          write_scope: "paths",
          write_paths: ["src/a.ts"],
          output_path: "other.md",
        }),
      ).isError,
    ).toBe(true);

    // 3) delegate_many rejects prompt_file and output_path before spawning any leg
    expect(
      asCall(await fanout({ prompt: "q", cwd: repo, output_path: ".scratch/x.md" })).isError,
    ).toBe(true);
    expect(asCall(await fanout({ prompt: "q", cwd: repo, prompt_file: "brief.md" })).isError).toBe(
      true,
    );

    // 4) POSIX FIFO as prompt_file fails fast (O_NONBLOCK) without hanging
    if (process.platform !== "win32") {
      const fifo = path.join(repo, "brief.fifo");
      execFileSync("mkfifo", [fifo]);
      expect(asCall(await delegate({ prompt_file: "brief.fifo", cwd: repo })).isError).toBe(true);
    }
    expect(spawnCount).toBe(0);

    // 5) Swapped .scratch root symlink during a write run cannot write into victimDir
    const swapped = asCall(
      await delegate({
        prompt: "swap-scratch",
        cwd: repo,
        write: true,
        scratch_dir: ".scratch",
        output_path: ".scratch/authorized_keys",
      }),
    );
    expect(existsSync(path.join(victimDir, "authorized_keys"))).toBe(false);
    expect(textOf(swapped)).toContain("OUTPUT FILE NOT WRITTEN");

    // 6) Legacy fingerprint parity when outputPath is omitted
    const legacy = createHash("sha256")
      .update("delegate\0/repo\0write\0\0\0hello")
      .digest("hex")
      .slice(0, 24);
    expect(
      computeRunFingerprint({ tool: "delegate", cwd: "/repo", lane: "write", prompt: "hello" }),
    ).toBe(legacy);
    expect(
      computeRunFingerprint({
        tool: "delegate",
        cwd: "/repo",
        lane: "write",
        prompt: "hello",
        outputPath: "/repo/out.md",
      }),
    ).not.toBe(legacy);

    // 7) AG-12 get_run({ run_ids }) sets isError when all runs failed and exposes failure_kind/next_action
    const failId = /run:\s*(run_\S+)/.exec(
      textOf(await delegate({ prompt: "fail-run", cwd: repo, background: true })),
    )![1]!;
    const failAny = asCall(await getRun({ run_ids: [failId], wait_sec: 5 }));
    expect(failAny.isError).toBe(true);
    const runsMeta = (
      failAny.structuredContent as {
        runs: { run_id: string; state: string; failure_kind?: string }[];
      }
    ).runs;
    expect(runsMeta[0]?.run_id).toBe(failId);
    expect(runsMeta[0]?.state).toBe("failed");
  });
});
