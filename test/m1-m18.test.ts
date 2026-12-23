import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Admission, QueueFullError, QueueWaitTimeoutError } from "../src/concurrency.js";
import { loadConfig, ConfigError } from "../src/config.js";
import { probeConfinement, sandboxConfinement } from "../src/confine.js";
import { Delegator } from "../src/delegation.js";
import { ModelRegistry } from "../src/models.js";
import { MemoryPreferenceStore } from "../src/preferences.js";
import { DuplicateRunError } from "../src/run-manager.js";
import { FileRunStore } from "../src/run-store.js";
import { createToolHandler } from "../src/server.js";
import { snapshotTree } from "../src/worktree.js";
import { GEMINI4_LISTING } from "./gemini4-fixture.js";
import {
  envelopeJson,
  fakeAgy,
  FAST_TIMING,
  fixtureGit,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

const temps: string[] = [];
function tempDir(prefix = "agy-m18-"): string {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

const liveDelegators: Delegator[] = [];
afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const textOf = (res: { content?: { text?: string }[] }) =>
  (res.content ?? []).map((c) => c.text ?? "").join("\n");

async function waitUntil(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for readiness condition");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const runCmd = (file: string, args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(file, args, (err, stdout, stderr) =>
      resolve({
        code: err ? ((err.code as number) ?? 1) : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      }),
    ),
  );

describe("M1–M5: dual-lane priority queueing, visibility, cancellation & queue-wait guards", () => {
  it("M1 + M5: reserves a fast read lane so read-only reviews bypass saturated write queues", async () => {
    const admission = new Admission(4, { maxWriteConcurrency: 3 });
    const started: string[] = [];
    const gates: Record<string, () => void> = {};
    const enteredResolvers: Record<string, () => void> = {};
    const entered: Record<string, Promise<void>> = {};

    const startJob = (
      name: string,
      lane: "read" | "write",
      priority: "high" | "normal" | "low",
    ) => {
      entered[name] = new Promise<void>((r) => {
        enteredResolvers[name] = r;
      });
      return admission.run(
        undefined,
        async () => {
          started.push(name);
          enteredResolvers[name]!();
          await new Promise<void>((r) => (gates[name] = r));
          return name;
        },
        { lane, priority, id: name },
      );
    };

    // Saturate all 3 write slots and queue 2 more writes.
    const w1 = startJob("w1", "write", "normal");
    const w2 = startJob("w2", "write", "normal");
    const w3 = startJob("w3", "write", "normal");
    const w4 = startJob("w4", "write", "normal");
    const w5 = startJob("w5", "write", "low");
    await Promise.all([entered.w1, entered.w2, entered.w3]);
    await waitUntil(() => admission.queued === 2);

    expect(started).toEqual(["w1", "w2", "w3"]);
    expect(admission.inFlightWrite).toBe(3);
    expect(admission.queued).toBe(2);

    // Read-only review arrives while writes are backed up: starts IMMEDIATELY in slot 4!
    const r1 = startJob("r1", "read", "high");
    await entered.r1;
    expect(started).toContain("r1");
    expect(admission.inFlightRead).toBe(1);
    expect(admission.inFlight).toBe(4);

    // Release everything cleanly.
    for (const k of ["r1", "w1", "w2", "w3"]) gates[k]?.();
    await Promise.all([entered.w4, entered.w5]);
    for (const k of ["w4", "w5"]) gates[k]?.();
    await Promise.all([w1, w2, w3, w4, w5, r1]);
    expect(admission.inFlight).toBe(0);
    expect(admission.queued).toBe(0);
  });

  it("M2: fails fast with QueueFullError and QueueWaitTimeoutError without spawning agy", async () => {
    const gate = { release: () => {} };
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    const agy = fakeAgy(() => {
      markFirstStarted();
      return {
        answer: "done",
        hold: new Promise<void>((r) => (gate.release = r)),
      };
    });
    const { delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 1, maxQueueDepth: 1, maxQueueWaitSec: undefined },
    });
    liveDelegators.push(delegator);

    const p1 = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "first" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    await firstStarted;

    // Second enters queue with a short queue-wait timeout (100ms via Admission directly, 1s via delegator).
    const p2 = delegator.run({
      tool: toolNamed("delegate"),
      args: { prompt: "second" },
      cwd: tempDir(),
      timeoutSec: 60,
      maxQueueWaitSec: 1,
    });
    await waitUntil(() => delegator.status().queued === 1);

    // Third hits maxQueueDepth=1 immediately — refused up front!
    await expect(
      delegator.run({
        tool: toolNamed("delegate"),
        args: { prompt: "third" },
        cwd: tempDir(),
        timeoutSec: 60,
      }),
    ).rejects.toThrow(QueueFullError);

    // Second times out waiting in queue — never spawns agy!
    await expect(p2).rejects.toThrow(QueueWaitTimeoutError);
    expect(agy.runs).toHaveLength(1);

    gate.release();
    await p1;
    expect(delegator.status().inFlight).toBe(0);
    expect(delegator.status().queued).toBe(0);
    expect(delegator.status().concurrency).toMatchObject({ max: 1, maxQueueDepth: 1 });
  });

  it("M3 + M4: agy_status lists active & queued runs in detail and cancel_run dequeues/kills deterministically", async () => {
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    const agy = fakeAgy((args) => {
      const p = valueOf(args, "--print") ?? "";
      if (p.includes("long-1") || args.some((a) => a.includes("long-1"))) {
        markFirstStarted();
        return { answer: "first done", hold: new Promise<void>((r) => (releaseFirst = r)) };
      }
      return { answer: "second done" };
    });
    const { cfg, delegator } = makeDelegator({
      spawn: agy.spawn,
      cfg: { maxConcurrency: 1 },
    });
    liveDelegators.push(delegator);
    const cwd = tempDir();

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    const cancelHandler = createToolHandler(toolNamed("cancel_run"), cfg, delegator);

    // Dispatch two background runs (1 running, 1 queued).
    const d1 = await delegateHandler({ prompt: "long-1", cwd, background: true });
    const d2 = await delegateHandler({ prompt: "queued-2", cwd, background: true });
    await firstStarted;
    await waitUntil(() => delegator.status().inFlight === 1 && delegator.status().queued === 1);

    const runId1 = /run:\s*(run_\S+)/.exec(textOf(d1 as { content?: { text?: string }[] }))![1]!;
    const runId2 = /run:\s*(run_\S+)/.exec(textOf(d2 as { content?: { text?: string }[] }))![1]!;

    const st = textOf((await statusHandler({})) as { content?: { text?: string }[] });
    expect(st).toContain("in-flight runs:");
    expect(st).toContain(runId1);
    expect(st).toContain("queued runs (priority order):");
    expect(st).toContain(runId2);
    expect(st).toContain(cwd);
    expect(st).toContain("AGY_MAX_CONCURRENCY");

    // Cancel the queued run — must dequeue without ever spawning a 2nd agy process!
    const cancelQ = textOf(
      (await cancelHandler({ run_id: runId2 })) as { content?: { text?: string }[] },
    );
    expect(cancelQ).toContain(runId2);
    expect(cancelQ).toContain("dequeued before start");
    expect(agy.runs).toHaveLength(1);

    // Finish run 1 cleanly.
    releaseFirst();
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);
    const fetched = textOf(
      (await getHandler({ run_id: runId1, wait_sec: 5 })) as { content?: { text?: string }[] },
    );
    expect(fetched).toContain("state: completed");
    expect(fetched).toContain("first done");
    expect(agy.runs).toHaveLength(1);
  });
});

describe("M6–M8: persistent run store, restart recovery, partial output, idempotency & duplicate protection", () => {
  it("M6 + M7: background & wait_sec runs persist to disk and are fetchable across server restarts", async () => {
    const storeDir = tempDir("agy-store-");
    const cwd = tempDir("agy-work-");
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const streamOut =
      `${JSON.stringify({ event: "init", conversation_id: "sess-stream-99", init: { cwd, tools: [] } })}\n` +
      `${JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "running", step_type: "agent_response", text_delta: "partial progress..." } })}\n` +
      `${JSON.stringify({ event: "result", result: JSON.parse(envelopeJson({ response: "final persisted result", conversationId: "sess-stream-99" })) })}\n`;

    const agy = fakeAgy(() => ({
      stdout: streamOut,
      hold,
    }));
    const store1 = new FileRunStore(storeDir);
    const d1 = new Delegator(
      { ...testConfig, runStoreDir: storeDir },
      new ModelRegistry(async () => GEMINI4_LISTING),
      fullCaps,
      { spawn: agy.spawn, runStore: store1, timing: FAST_TIMING },
      {},
    );
    liveDelegators.push(d1);

    const delegateHandler = createToolHandler(toolNamed("delegate"), testConfig, d1);
    const bgRes = await delegateHandler({ prompt: "heavy task", cwd, background: true });
    const runId = /run:\s*(run_\S+)/.exec(textOf(bgRes as { content?: { text?: string }[] }))![1]!;
    expect(runId).toMatch(/^run_/);

    release();
    const get1 = createToolHandler(toolNamed("get_run"), testConfig, d1);
    const waited = textOf(
      (await get1({ run_id: runId, wait_sec: 5 })) as { content?: { text?: string }[] },
    );
    expect(waited).toContain("state: completed");
    expect(waited).toContain("final persisted result");
    expect(waited).toContain("session: sess-stream-99");

    // Simulate a brand-new MCP server / Claude session reading from the same FileRunStore!
    const d2 = new Delegator(
      { ...testConfig, runStoreDir: storeDir },
      new ModelRegistry(async () => GEMINI4_LISTING),
      fullCaps,
      { spawn: agy.spawn, runStore: new FileRunStore(storeDir) },
      {},
    );
    liveDelegators.push(d2);
    const get2 = createToolHandler(toolNamed("get_run"), testConfig, d2);
    const list2 = createToolHandler(toolNamed("list_runs"), testConfig, d2);

    const afterRestart = textOf(
      (await get2({ run_id: runId })) as { content?: { text?: string }[] },
    );
    expect(afterRestart).toContain("final persisted result");
    expect(afterRestart).toContain("sess-stream-99");

    const listed = textOf((await list2({ limit: 10 })) as { content?: { text?: string }[] });
    expect(listed).toContain(runId);
  });

  it("M8: idempotency_key deduplicates retries and active duplicate write runs are rejected", async () => {
    const cwd = tempDir("agy-dup-");
    let release!: () => void;
    let markStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markStarted = r;
    });
    const agy = fakeAgy(() => {
      markStarted();
      return {
        answer: "edited once",
        hold: new Promise<void>((r) => (release = r)),
      };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 4 } });
    liveDelegators.push(delegator);

    const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);

    // Start write run in background.
    const first = await handler({
      prompt: "edit spec.md",
      cwd,
      write: true,
      background: true,
      idempotency_key: "key-1",
    });
    const runId = /run:\s*(run_\S+)/.exec(textOf(first as { content?: { text?: string }[] }))![1]!;
    await firstStarted;

    // Re-sending with same idempotency_key reuses the existing run without spawning a 2nd copy.
    const reuse = await handler({
      prompt: "edit spec.md",
      cwd,
      write: true,
      background: true,
      idempotency_key: "key-1",
    });
    expect(textOf(reuse as { content?: { text?: string }[] })).toContain(runId);
    expect(textOf(reuse as { content?: { text?: string }[] })).toContain("deduplicated");
    expect(agy.runs).toHaveLength(1);

    // Re-sending the SAME write prompt without idempotency_key is rejected by active duplicate guard!
    await expect(
      delegator.dispatch({
        tool: toolNamed("delegate"),
        args: { prompt: "edit spec.md", write: true },
        cwd,
        write: true,
        timeoutSec: 60,
      }),
    ).rejects.toThrow(DuplicateRunError);

    release();
    await delegator.getRun(runId, { waitSec: 5 });

    // Even AFTER completion, re-sending idempotency_key returns the saved result with 0 new spawns!
    const afterDone = await handler({
      prompt: "edit spec.md",
      cwd,
      write: true,
      idempotency_key: "key-1",
    });
    expect(textOf(afterDone as { content?: { text?: string }[] })).toContain("edited once");
    expect(agy.runs).toHaveLength(1);
  });
});

describe("M9–M13: real macOS sandbox PTY, writable scratch dir, write confinement & write change tracking", () => {
  it.runIf(process.platform === "darwin")(
    "M9: strict read-only sandbox allows PTY creation while still blocking workspace writes",
    async () => {
      const c = await probeConfinement("darwin", undefined, "strict");
      expect(c.available).toBe(true);
      const root = tempDir("agy-pty-");
      const cmd = c.wrap(
        "/usr/bin/python3",
        [
          "-c",
          `import os, pty, select, subprocess
m, s = pty.openpty()
p = subprocess.Popen(['/bin/sh', '-c', 'echo PTY_WORKS'], stdin=s, stdout=s, stderr=s, start_new_session=True)
# macOS can discard queued output when the last slave descriptor closes.
if not select.select([m], [], [], 5)[0]:
  raise TimeoutError('No PTY output from shell')
out = os.read(m, 1024).decode()
os.close(s)
os.close(m)
if p.wait() != 0:
  raise RuntimeError('PTY shell failed')
try:
  open(${JSON.stringify(path.join(root, "blocked.txt"))}, 'w').write('x')
  print('WRITE_LEAKED')
except PermissionError:
  print('WRITE_BLOCKED', out.strip())`,
        ],
        [root],
      );
      const res = await runCmd(cmd.file, cmd.args);
      expect(res.code, res.stderr).toBe(0);
      expect(res.stdout).toContain("WRITE_BLOCKED");
      expect(res.stdout).toContain("PTY_WORKS");
      expect(existsSync(path.join(root, "blocked.txt"))).toBe(false);
    },
    20_000,
  );

  it.runIf(process.platform === "darwin")(
    "M10: scratch_dir inside a read-only root is writable without triggering READ-ONLY VIOLATION",
    async () => {
      const c = await probeConfinement("darwin", undefined, "strict");
      const root = tempDir("agy-scratch-");
      const scratch = path.join(root, ".scratch");
      mkdirSync(scratch);

      const cmd = c.wrap(
        "/bin/sh",
        [
          "-c",
          `echo ok > "${scratch}/notes.txt"; echo bad > "${root}/source.txt" 2>/dev/null || true`,
        ],
        [root],
        { writableDirs: [scratch] },
      );
      await runCmd(cmd.file, cmd.args);
      expect(existsSync(path.join(scratch, "notes.txt"))).toBe(true);
      expect(existsSync(path.join(root, "source.txt"))).toBe(false);

      // End-to-end through Delegator: writing inside scratch_dir does not trigger wroteInReadOnlyMode!
      const agy = fakeAgy(() => {
        writeFileSync(path.join(scratch, "review.md"), "findings");
        return { answer: "reviewed" };
      });
      const { delegator } = makeDelegator({
        spawn: agy.spawn,
        confinement: c,
        snapshot: snapshotTree,
      });
      liveDelegators.push(delegator);
      const res = await delegator.run({
        tool: toolNamed("adversarial_review"),
        args: { content: "code" },
        cwd: root,
        writableDirs: [scratch],
        timeoutSec: 60,
      });
      expect(res.wroteInReadOnlyMode).toBe(false);
      expect(res.writableDirs).toEqual([scratch]);

      // Rejects a scratch_dir that covers the whole read-only root.
      await expect(
        delegator.run({
          tool: toolNamed("adversarial_review"),
          args: { content: "code" },
          cwd: root,
          writableDirs: [root],
          timeoutSec: 60,
        }),
      ).rejects.toThrow(/cannot equal or enclose a read-only workspace root/);
    },
  );

  it.runIf(process.platform === "darwin")(
    "M11: write_paths confines writes at the macOS kernel level to named files only",
    async () => {
      const root = tempDir("agy-wconf-");
      const spec = path.join(root, "spec.md");
      const other = path.join(root, "other.md");
      writeFileSync(spec, "v1");
      writeFileSync(other, "keep");

      const c = sandboxConfinement();
      const cmd = c.wrapWrite!(
        "/bin/sh",
        ["-c", `echo v2 > "${spec}"; echo hacked > "${other}" 2>/dev/null || true`],
        { scope: "paths", denyRoots: [root], allowedDirs: [], allowedFiles: [spec] },
      );
      await runCmd(cmd.file, cmd.args);
      expect(readFileSync(spec, "utf8").trim()).toBe("v2");
      expect(readFileSync(other, "utf8")).toBe("keep");
    },
  );

  it("M12 + M13: write runs report changed files (including gitignored blackbox/) with SHA-256 hashes & backups", async () => {
    const repo = tempDir("agy-write-track-");
    const prevXdgCache = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = tempDir("agy-cache-");
    try {
      fixtureGit(repo, ["init", "-q"]);
      writeFileSync(path.join(repo, ".gitignore"), "blackbox/\n");
      mkdirSync(path.join(repo, "blackbox"));
      writeFileSync(path.join(repo, "spec.md"), "before-spec\n");
      writeFileSync(path.join(repo, "blackbox/notes.txt"), "before-blackbox\n");
      writeFileSync(path.join(repo, "untouched.txt"), "stay\n");

      const beforeSpecHash = createHash("sha256").update("before-spec\n").digest("hex");
      const afterSpecHash = createHash("sha256").update("after-spec\n").digest("hex");
      const afterBlackboxHash = createHash("sha256").update("after-blackbox\n").digest("hex");

      const agy = fakeAgy(() => {
        writeFileSync(path.join(repo, "spec.md"), "after-spec\n");
        writeFileSync(path.join(repo, "blackbox/notes.txt"), "after-blackbox\n");
        writeFileSync(path.join(repo, "blackbox/new.txt"), "created\n");
        return { answer: "updated files" };
      });
      const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
      liveDelegators.push(delegator);

      const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);
      const res = await handler({ prompt: "update docs", cwd: repo, write: true, backup: true });
      const text = textOf(res as { content?: { text?: string }[] });

      expect(text).toContain("changed files (3):");
      expect(text).toContain(
        `M spec.md (sha256:${beforeSpecHash.slice(0, 12)} -> ${afterSpecHash.slice(0, 12)})`,
      );
      expect(text).toContain("blackbox/notes.txt [gitignored]");
      expect(text).toContain(afterBlackboxHash.slice(0, 12));
      expect(text).toContain("A blackbox/new.txt [gitignored]");
      expect(text).toContain("backup:");

      const backupMatch = /backup:\s*([^\s|]+)/.exec(text);
      expect(backupMatch).not.toBeNull();
      const backupDir = backupMatch![1]!;
      temps.push(backupDir);
      expect(readFileSync(path.join(backupDir, "files", "spec.md"), "utf8")).toBe("before-spec\n");
      expect(readFileSync(path.join(backupDir, "files", "blackbox", "notes.txt"), "utf8")).toBe(
        "before-blackbox\n",
      );
      // Untouched file backup is pruned to save disk space.
      expect(existsSync(path.join(backupDir, "files", "untouched.txt"))).toBe(false);
    } finally {
      if (prevXdgCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdgCache;
    }
  });
});

describe("M14–M18: reviewer separation, follow_up model label, per-call budgets, per-tool efforts & brief precedence", () => {
  it("M14 + M17: reviewer_model, different_family_from_session, and per-tool effort defaults work cleanly", async () => {
    const agy = fakeAgy({ envelope: { response: "ok", conversationId: "impl-sess-1" } });
    const prefs = new MemoryPreferenceStore();
    const listingWithClaude = `${GEMINI4_LISTING}claude-opus-5-5-high\tClaude Opus 5.5 (High)\n`;
    const d = new Delegator(
      { ...testConfig, perToolEfforts: { deep_search: "medium" } },
      new ModelRegistry(async () => listingWithClaude),
      fullCaps,
      { spawn: agy.spawn, preferences: prefs },
      {},
    );
    liveDelegators.push(d);

    // Save Neon XHigh for edits, Claude Opus High for reviews, and per-tool effort overrides.
    await d.setPreference("gemini-4-neon-xhigh", undefined, {
      reviewerModel: "claude-opus-5-5-high",
      toolEfforts: { analyze_files: "high" },
    });

    // delegate uses Neon XHigh.
    const impl = await d.run({
      tool: toolNamed("delegate"),
      args: { prompt: "implement" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    expect(impl.model).toBe("gemini-4-neon-xhigh");

    // analyze_files re-tiers saved Neon XHigh -> Neon High via saved tool_efforts!
    const analyzed = await d.run({
      tool: toolNamed("analyze_files"),
      args: { files: ["a.ts"], question: "summary" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    expect(analyzed.model).toBe("gemini-4-neon-high");

    // deep_search re-tiers saved Neon XHigh -> Neon Medium via AGY_EFFORT_DEEP_SEARCH!
    const searched = await d.run({
      tool: toolNamed("deep_search"),
      args: { query: "where" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    expect(searched.model).toBe("gemini-4-neon-medium");

    // adversarial_review uses dedicated reviewerModel (Claude Opus High), NOT Neon XHigh!
    const review = await d.run({
      tool: toolNamed("adversarial_review"),
      args: { content: "diff" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    expect(review.model).toBe("claude-opus-5-5-high");

    // Without reviewerModel, different_family_from_session automatically excludes Neon!
    const d2 = new Delegator(
      testConfig,
      new ModelRegistry(async () => GEMINI4_LISTING),
      fullCaps,
      { spawn: agy.spawn, preferences: new MemoryPreferenceStore() },
      {},
    );
    liveDelegators.push(d2);
    await d2.setPreference("gemini-4-neon-xhigh", undefined);
    const s1 = await d2.run({
      tool: toolNamed("delegate"),
      args: { prompt: "write" },
      cwd: tempDir(),
      timeoutSec: 60,
    });
    expect(s1.model).toBe("gemini-4-neon-xhigh");
    const s2 = await d2.run({
      tool: toolNamed("adversarial_review"),
      args: { content: "diff" },
      cwd: tempDir(),
      differentFamilyFromSession: s1.sessionId,
      timeoutSec: 60,
    });
    expect(s2.model).not.toMatch(/neon/i);
    expect(s2.model).toBe("gemini-4-carbon-high");
  });

  it("M15: follow_up attributes the session's real model instead of 'agy default' (even after restart)", async () => {
    const storeDir = tempDir("agy-m15-");
    const agy = fakeAgy({ envelope: { response: "continued", conversationId: "sess-m15" } });
    const d1 = new Delegator(
      testConfig,
      new ModelRegistry(async () => GEMINI4_LISTING),
      fullCaps,
      { spawn: agy.spawn, runStore: new FileRunStore(storeDir) },
      {},
    );
    liveDelegators.push(d1);

    await d1.run({
      tool: toolNamed("delegate"),
      args: { prompt: "start" },
      cwd: tempDir(),
      model: "gemini-4-neon-xhigh",
      timeoutSec: 60,
    });

    // Simulate restart with fresh Delegator reading from same FileRunStore!
    const d2 = new Delegator(
      testConfig,
      new ModelRegistry(async () => GEMINI4_LISTING),
      fullCaps,
      { spawn: agy.spawn, runStore: new FileRunStore(storeDir) },
      {},
    );
    liveDelegators.push(d2);
    const followHandler = createToolHandler(toolNamed("follow_up"), testConfig, d2);
    const res = await followHandler({
      session_id: "sess-m15",
      question: "next?",
      cwd: tempDir(),
    });
    const text = textOf(res as { content?: { text?: string }[] });
    expect(text).toContain("model: gemini-4-neon-xhigh");
    expect(text).not.toContain("model: agy default");
  });

  it("M16: per-call timeout_sec, per-call max_tokens enforcement, and detailed incomplete usage in agy_status", async () => {
    const overBudgetStream =
      `${JSON.stringify({ event: "init", conversation_id: "sess-budget" })}\n` +
      `${JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 1,
          state: "running",
          step_type: "agent_response",
          text_delta: "working on step 1...",
          usage: {
            input_tokens: 600,
            output_tokens: 500,
            thinking_tokens: 100,
            cache_read_tokens: 0,
            total_tokens: 1200,
          },
        },
      })}\n`;

    const agy = fakeAgy(() => ({
      stdout: overBudgetStream,
      neverExit: true,
    }));
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, timing: FAST_TIMING });
    liveDelegators.push(delegator);

    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = await delegateHandler({
      prompt: "expensive",
      cwd: tempDir(),
      timeout_sec: 120,
      max_tokens: 1000,
    });
    const text = textOf(res as { content?: { text?: string }[] });
    expect(valueOf(agy.runs[0]!, "--print-timeout")).toBe("120s");
    expect("isError" in res && res.isError).toBe(true);
    expect(text).toContain("Per-call token budget exceeded");
    // The split shows a caller that its budget went to input, not to a long answer.
    expect(text).toContain("600 input, 500 output");
    expect(text).toContain("sess-budget");
    expect(text).toContain("working on step 1...");

    // agy_status now explains WHICH run had incomplete usage and WHY!
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    const st = textOf((await statusHandler({})) as { content?: { text?: string }[] });
    expect(st).toContain("incomplete:");
    expect(st).toContain("token_budget_exceeded");
  });

  it("M18: brief_precedence prepends authoritative override header over AGENTS.md and global rules", async () => {
    const agy = fakeAgy({ answer: "followed brief" });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const handler = createToolHandler(toolNamed("delegate"), cfg, delegator);
    const res = await handler({
      prompt: "Do not commit.",
      cwd: tempDir(),
      brief_precedence: true,
    });
    const text = textOf(res as { content?: { text?: string }[] });
    expect(text).toContain("brief-precedence: enabled");
    const sentPrintArg = agy.runs[0]!.find((a) => a.startsWith("--print="))!;
    expect(sentPrintArg).toContain("<delegation_authority>");
    expect(sentPrintArg).toContain("AGENTS.md");
    expect(sentPrintArg).toContain("Do not commit.");
  });

  it("validates new per-tool effort/model env vars strictly", () => {
    const c = loadConfig({
      AGY_EFFORT_ADVERSARIAL_REVIEW: "high",
      AGY_EFFORT_DELEGATE: "xhigh",
      AGY_REVIEWER_MODEL: "claude-opus-5-5-high",
      AGY_MAX_WRITE_CONCURRENCY: "2",
      AGY_MAX_QUEUE_DEPTH: "10",
      AGY_MAX_QUEUE_WAIT_SEC: "60",
      AGY_MAX_TOKENS_PER_RUN: "500000",
      AGY_BRIEF_PRECEDENCE: "true",
      AGY_WRITE_CONFINEMENT: "workspace",
      AGY_WRITE_BACKUP: "true",
    });
    expect(c.perToolEfforts).toEqual({ adversarial_review: "high", delegate: "xhigh" });
    expect(c.reviewerModel).toBe("claude-opus-5-5-high");
    expect(c.maxWriteConcurrency).toBe(2);
    expect(c.maxQueueDepth).toBe(10);
    expect(c.maxQueueWaitSec).toBe(60);
    expect(c.maxTokensPerRun).toBe(500000);
    expect(c.briefPrecedence).toBe(true);
    expect(c.writeConfinement).toBe("workspace");
    expect(c.writeBackup).toBe(true);

    expect(() => loadConfig({ AGY_EFFORT_NONEXISTENT: "high" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_EFFORT_DELEGATE: "turbo" })).toThrow(ConfigError);
    expect(() => loadConfig({ AGY_WRITE_CONFINEMENT: "always" })).toThrow(ConfigError);
  });
  it("R5: a queued background write run reports its queue position, load and limits", async () => {
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((r) => {
      markFirstStarted = r;
    });
    const agy = fakeAgy((args) => {
      if (args.some((a) => a.includes("write-1"))) {
        markFirstStarted();
        return { answer: "first done", hold: new Promise<void>((r) => (releaseFirst = r)) };
      }
      return { answer: "second done" };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 2 } });
    liveDelegators.push(delegator);
    const cwd = tempDir();
    const delegateHandler = createToolHandler(toolNamed("delegate"), cfg, delegator);

    await delegateHandler({ prompt: "write-1", cwd, write: true, background: true });
    await firstStarted;
    const d2 = textOf(
      (await delegateHandler({ prompt: "write-2", cwd, write: true, background: true })) as {
        content?: { text?: string }[];
      },
    );
    expect(d2).toContain("state: queued");
    expect(d2).toMatch(/queue position: #1 of 1 \(limit 2, write \d+\)/);
    releaseFirst();
  });
});
