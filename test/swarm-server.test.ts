import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, type CallToolResult } from "@modelcontextprotocol/server";
import { Admission } from "../src/concurrency.js";
import { Delegator } from "../src/delegation.js";
import { type Delegation } from "../src/delegation-types.js";
import { EMPTY_USAGE } from "../src/envelope.js";
import { AgyFailure } from "../src/failure.js";
import {
  AGY_STATUS_OUTPUT_SCHEMA,
  completedFromDelegation,
  completedFromError,
} from "../src/live-runs.js";
import { ModelRegistry } from "../src/models.js";
import {
  renderDetachedRun,
  renderRunRecord,
  renderStatus,
  renderWriteSummaryLines,
} from "../src/render.js";
import { normalizeCwdKey, RunManager } from "../src/run-manager.js";
import { FileRunStore, MemoryRunStore, type RunRecord } from "../src/run-store.js";
import { createServerRuntime, createToolHandler, type ToolResponse } from "../src/server.js";
import {
  FAST_TIMING,
  LISTING,
  fakeAgy,
  fullCaps,
  makeDelegator,
  testConfig,
  toolNamed,
  valueOf,
} from "./support.js";

const tempDirs: string[] = [];
const liveDelegators: Delegator[] = [];

function tempDir(prefix = "agy-swarm-a-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of liveDelegators.splice(0)) d.shutdown();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

const asCall = (res: ToolResponse): CallToolResult => {
  expect("content" in res).toBe(true);
  return res as CallToolResult;
};

const textOf = (res: ToolResponse): string => {
  const first = asCall(res).content[0];
  return first && first.type === "text" ? first.text : "";
};

function sampleRecord(over: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: "run_sample_1234abcd",
    pid: process.pid,
    state: "completed",
    tool: "delegate",
    lane: "read",
    priority: "high",
    cwd: "/repo",
    timeoutSec: 60,
    enqueuedAt: 1_000,
    startedAt: 1_100,
    finishedAt: 2_000,
    ...over,
  };
}

describe("A1: delegate_many persistent parent RunRecord and exact parent attribution", () => {
  it("registers a real parent RunRecord readable via get_run while running, after completion, and after restart", async () => {
    const storeDir = tempDir("agy-a1-store-");
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const agy = fakeAgy((args) => ({
      answer: `answer from ${valueOf(args, "--model")}`,
      hold,
    }));
    const cfg = { ...testConfig, askModel: false, warmSessions: false, runStoreDir: storeDir };
    const delegator = new Delegator(
      cfg,
      new ModelRegistry(async () => LISTING),
      fullCaps,
      {
        spawn: agy.spawn,
        timing: FAST_TIMING,
        runStore: new FileRunStore(storeDir),
        snapshot: async () => ({ method: "none" as const }),
      },
      {},
    );
    liveDelegators.push(delegator);

    const manyHandler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const callPromise = manyHandler({
      prompt: "compare models",
      models: ["gemini-3.8-flash-high", "gemini-3.1-pro-high"],
      cwd: "/repo",
    });
    await new Promise((r) => setTimeout(r, 30));

    const liveStatus = AGY_STATUS_OUTPUT_SCHEMA.parse(
      asCall(await statusHandler({ detail: "live" })).structuredContent,
    );
    expect(liveStatus.activeRuns).toHaveLength(1);
    const parentId = liveStatus.activeRuns[0]!.runId;

    // Inspect while legs are still running — must NOT throw Unknown run_id.
    const whileRunning = asCall(await getHandler({ run_id: parentId }));
    expect(whileRunning.isError).toBeUndefined();
    const runningText = textOf(whileRunning);
    expect(runningText).toContain(`run: ${parentId}`);
    expect(runningText).toContain("state: running");
    expect(runningText).toContain("gemini-3.8-flash-high");
    expect(runningText).toContain("gemini-3.1-pro-high");

    release();
    const doneRes = asCall(await callPromise);
    expect(doneRes.isError).toBeUndefined();
    const doneText = textOf(doneRes);
    expect(doneText).toContain(`run: ${parentId}`);
    const pluginMeta = (doneRes._meta as Record<string, Record<string, unknown>> | undefined)?.[
      "claude/plugins"
    ]?.["antigravity-mcp"] as Record<string, unknown> | undefined;
    expect(pluginMeta?.runId).toBe(parentId);

    // Inspect after completion.
    const afterDone = asCall(await getHandler({ run_id: parentId }));
    expect(afterDone.isError).toBeUndefined();
    const afterText = textOf(afterDone);
    expect(afterText).toContain(`run: ${parentId}`);
    expect(afterText).toContain("state: completed");
    expect(afterText).toContain("answer from gemini-3.8-flash-high");
    expect(afterText).toContain("answer from gemini-3.1-pro-high");

    // Persists across a fresh Delegator reading the same FileRunStore.
    const delegator2 = new Delegator(
      cfg,
      new ModelRegistry(async () => LISTING),
      fullCaps,
      {
        spawn: agy.spawn,
        runStore: new FileRunStore(storeDir),
      },
      {},
    );
    liveDelegators.push(delegator2);
    const getHandler2 = createToolHandler(toolNamed("get_run"), cfg, delegator2);
    const persisted = asCall(await getHandler2({ run_id: parentId }));
    expect(persisted.isError).toBeUndefined();
    expect(textOf(persisted)).toContain("answer from gemini-3.8-flash-high");
    expect(textOf(persisted)).toContain("answer from gemini-3.1-pro-high");
  });

  it("returns {runId, results} from runMany and attributes concurrent delegate_many calls to their own parent runId", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const agy = fakeAgy((args) => {
      const joined = args.join(" ");
      if (joined.includes("alpha-fanout")) return { answer: "alpha-out", hold };
      return { answer: "beta-out", hold };
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 4 } });
    liveDelegators.push(delegator);

    const manyHandler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const pA = manyHandler({ prompt: "alpha-fanout", models: ["gemini-3.8-flash-high"] });
    const pB = manyHandler({ prompt: "beta-fanout", models: ["gemini-3.1-pro-high"] });
    await new Promise((r) => setTimeout(r, 25));

    release();
    const [resA, resB] = await Promise.all([pA, pB]);
    const idA = /run:\s*(run_\S+)/.exec(textOf(resA))?.[1];
    const idB = /run:\s*(run_\S+)/.exec(textOf(resB))?.[1];
    expect(idA).toBeTruthy();
    expect(idB).toBeTruthy();
    expect(idA).not.toBe(idB);
    const metaA = (asCall(resA)._meta as Record<string, Record<string, unknown>>)?.[
      "claude/plugins"
    ]?.["antigravity-mcp"] as Record<string, unknown>;
    const metaB = (asCall(resB)._meta as Record<string, Record<string, unknown>>)?.[
      "claude/plugins"
    ]?.["antigravity-mcp"] as Record<string, unknown>;
    expect(metaA.runId).toBe(idA);
    expect(metaB.runId).toBe(idB);

    // Direct runMany returns runId & results while preserving array access for existing callers.
    const direct = await delegator.runMany(
      {
        tool: toolNamed("delegate_many"),
        args: { prompt: "direct-check", models: ["gemini-3.8-flash-high"] },
        cwd: "/repo",
        timeoutSec: 60,
      },
      [{ model: "gemini-3.8-flash-high", label: "flash" }],
      { modelsChosen: true },
    );
    const withMeta = direct as typeof direct & { runId?: string; results?: typeof direct };
    expect(withMeta.runId).toMatch(/^run_/);
    expect(withMeta.results).toHaveLength(1);
    const rec = await delegator.getRun(withMeta.runId!);
    expect(rec.done).toBe(true);
    expect(rec.record.tool).toBe("delegate_many");
  });
});

describe("A2: delegate_many idempotency_key handling", () => {
  it("runs every leg independently instead of deduping legs 1..N onto leg 0, and dedupes retries at the parent", async () => {
    const agy = fakeAgy((args) => ({
      answer: `result-for-${valueOf(args, "--model")}`,
    }));
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn, cfg: { maxConcurrency: 4 } });
    liveDelegators.push(delegator);
    const manyHandler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);

    const first = asCall(
      await manyHandler({
        prompt: "evaluate",
        models: ["gemini-3.8-flash-high", "gemini-3.1-pro-high"],
        idempotency_key: "fanout-idem-1",
      }),
    );
    expect(first.isError).toBeUndefined();
    const firstText = textOf(first);
    expect(firstText).toContain("2 of 2 legs answered");
    expect(firstText).toContain("result-for-gemini-3.8-flash-high");
    expect(firstText).toContain("result-for-gemini-3.1-pro-high");
    expect(agy.runs).toHaveLength(2);

    // Retry with the same key reuses the completed parent without spawning additional legs.
    const replay = asCall(
      await manyHandler({
        prompt: "evaluate",
        models: ["gemini-3.8-flash-high", "gemini-3.1-pro-high"],
        idempotency_key: "fanout-idem-1",
      }),
    );
    expect(replay.isError).toBeUndefined();
    expect(textOf(replay)).toContain("result-for-gemini-3.8-flash-high");
    expect(textOf(replay)).toContain("result-for-gemini-3.1-pro-high");
    expect(agy.runs).toHaveLength(2);
  });
});

describe("A3: cancel_run all aborts queued runs before releasing running slots", () => {
  it("cancels running and queued runs without allowing a queued run to enter execution or spawn agy", async () => {
    const admission = new Admission(1);
    const mgr = new RunManager(new MemoryRunStore());
    let queuedStarted = false;

    const makeDelegation = (): Delegation => ({
      output: "ok",
      attempts: [],
      timedOut: false,
      deniedActions: [],
      usage: EMPTY_USAGE,
      numTurns: 1,
      warm: false,
      redactions: 0,
    });

    const h1 = mgr.start(
      { tool: "delegate", lane: "read", priority: "high", cwd: "/repo", timeoutSec: 60 },
      (ctx) =>
        admission.run(
          undefined,
          () =>
            new Promise<Delegation>((_resolve, reject) => {
              ctx.markRunning("gemini-3.8-flash-high");
              ctx.signal.addEventListener("abort", () => reject(new Error("aborted")), {
                once: true,
              });
            }),
          { lane: "read", priority: "high", signal: ctx.signal, id: ctx.runId },
        ),
    );
    const h2 = mgr.start(
      { tool: "delegate", lane: "read", priority: "high", cwd: "/repo", timeoutSec: 60 },
      (ctx) =>
        admission.run(
          undefined,
          async () => {
            queuedStarted = true;
            ctx.markRunning("gemini-3.8-flash-high");
            return makeDelegation();
          },
          { lane: "read", priority: "high", signal: ctx.signal, id: ctx.runId },
        ),
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(mgr.get(h1.runId)?.state).toBe("running");
    expect(mgr.get(h2.runId)?.state).toBe("queued");

    const cancelled = await mgr.cancel({ all: true });
    expect(queuedStarted).toBe(false);
    expect(cancelled.cancelled).toHaveLength(2);
    expect(cancelled.cancelled.find((c) => c.runId === h2.runId)?.previousState).toBe("queued");
  });
});

describe("A4: bounded partialOutput during streaming, dropped on completion, capped in renderRunRecord", () => {
  it("clips partialOutput while streaming and removes it upon completion", async () => {
    let now = 10_000;
    const store = new MemoryRunStore();
    const mgr = new RunManager(store, true, () => now);
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });

    const handle = mgr.start(
      {
        tool: "delegate",
        lane: "read",
        priority: "high",
        cwd: "/repo",
        timeoutSec: 60,
      },
      async (ctx) => {
        ctx.markRunning("gemini-3.8-flash-high");
        now += 6_000;
        ctx.onPartialText("P".repeat(40_000));
        await hold;
        return {
          output: "final short answer",
          model: "gemini-3.8-flash-high",
          attempts: [],
          timedOut: false,
          deniedActions: [],
          usage: EMPTY_USAGE,
          numTurns: 1,
          warm: false,
          redactions: 0,
        };
      },
    );

    await new Promise((r) => setTimeout(r, 15));
    const mid = store.get(handle.runId);
    expect(mid?.partialOutput).toBeDefined();
    expect(mid!.partialOutput!.length).toBeLessThanOrEqual(16_000);

    release();
    await handle.promise;
    const finished = store.get(handle.runId);
    expect(finished?.output).toBe("final short answer");
    expect(finished?.partialOutput).toBeUndefined();
  });

  it("caps partialOutput when rendering a legacy unbounded RunRecord", () => {
    const rec = sampleRecord({
      state: "running",
      finishedAt: undefined,
      output: undefined,
      partialOutput: "X".repeat(40_000),
    });
    const rendered = renderRunRecord(rec, "0123456789ab");
    expect(rendered.length).toBeLessThan(20_000);
  });
});

describe("A5: renderDetachedRun redacts partialOutput before slicing", () => {
  it("redacts a credential straddling the 4000-char tail slice boundary", () => {
    const secret = "sk-straddleSecretToken0123456789abcdef";
    // Secret length 38 + space + 3975 'B's = 4014 chars, so -4000 slices 14 chars into the secret.
    const rec = sampleRecord({
      state: "running",
      finishedAt: undefined,
      partialOutput: `${"A".repeat(200)} ${secret} ${"B".repeat(3975)}`,
    });
    const text = renderDetachedRun(rec, "0123456789ab");
    expect(text).not.toContain("straddleSecretToken");
    expect(text).not.toContain("0123456789abcdef");
    expect(text).toContain("[redacted openai key]");
  });
});

describe("A7: structuredContent and _meta on idempotent replay and get_run", () => {
  it("preserves structuredContent and _meta on saved replay and returns structuredContent on get_run", async () => {
    const agy = fakeAgy({
      envelope: {
        response: '{"findings":["race"]}',
        structuredOutput: { findings: ["race"] },
        conversationId: "sess-schema-1",
      },
    });
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const reviewHandler = createToolHandler(toolNamed("adversarial_review"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const first = asCall(
      await reviewHandler({
        content: "code to review",
        schema: '{"type":"object"}',
        idempotency_key: "schema-replay-1",
      }),
    );
    const runId = (first.structuredContent as { run_id?: string } | undefined)?.run_id;
    expect(runId).toMatch(/^run_/);

    // Idempotent replay hits dispatch.kind === "saved".
    const replay = asCall(
      await reviewHandler({
        content: "code to review",
        schema: '{"type":"object"}',
        idempotency_key: "schema-replay-1",
      }),
    );
    expect(replay.isError).toBeUndefined();
    expect(replay.structuredContent).toMatchObject({
      result: { findings: ["race"] },
      run_id: runId,
    });
    const replayMeta = (replay._meta as Record<string, Record<string, unknown>> | undefined)?.[
      "claude/plugins"
    ]?.["antigravity-mcp"] as Record<string, unknown> | undefined;
    expect(replayMeta?.runId).toBe(runId);
    expect(replayMeta?.tool).toBe("adversarial_review");

    // get_run also returns structuredContent for schema runs.
    const fetched = asCall(await getHandler({ run_id: runId }));
    expect(fetched.isError).toBeUndefined();
    expect(fetched.structuredContent).toMatchObject({
      result: { findings: ["race"] },
      run_id: runId,
    });
  });
});

describe("A8: createServerRuntime unregisters shutdown listeners and threads env", () => {
  it("removes process shutdown listeners when runtime.shutdown() is called", () => {
    const tmp = tempDir("agy-a8-listeners-");
    const before = {
      exit: process.listenerCount("exit"),
      SIGINT: process.listenerCount("SIGINT"),
      SIGTERM: process.listenerCount("SIGTERM"),
      SIGHUP: process.listenerCount("SIGHUP"),
    };
    const runtime = createServerRuntime({
      AGY_PATH: "/nonexistent-agy",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_UPDATE_CHECK: "off",
      XDG_CACHE_HOME: path.join(tmp, "cache"),
      XDG_CONFIG_HOME: path.join(tmp, "config"),
    });
    runtime.shutdown();
    expect(process.listenerCount("exit")).toBe(before.exit);
    expect(process.listenerCount("SIGINT")).toBe(before.SIGINT);
    expect(process.listenerCount("SIGTERM")).toBe(before.SIGTERM);
    expect(process.listenerCount("SIGHUP")).toBe(before.SIGHUP);
  });

  it("threads XDG_CACHE_HOME, XDG_CONFIG_HOME, and AGY_DELEGATION_DEPTH into delegator and file stores", async () => {
    const tmp = tempDir("agy-a8-env-");
    const xdgCache = path.join(tmp, "cache");
    const xdgConfig = path.join(tmp, "config");

    // Seed isolated preference, cooldown, and persisted run record under tmp XDG roots.
    mkdirSync(path.join(xdgConfig, "antigravity-mcp"), { recursive: true });
    writeFileSync(
      path.join(xdgConfig, "antigravity-mcp", "preferences.json"),
      JSON.stringify({ model: "injected-env-model", setAt: "2026-12-08T00:00:00Z" }),
      "utf8",
    );
    mkdirSync(path.join(xdgCache, "antigravity-mcp"), { recursive: true });
    writeFileSync(
      path.join(xdgCache, "antigravity-mcp", "cooldowns.json"),
      JSON.stringify({ "injected-cooled-model": Date.now() + 600_000 }),
      "utf8",
    );
    const runsPath = path.join(xdgCache, "antigravity-mcp", "runs");
    mkdirSync(runsPath, { recursive: true });
    writeFileSync(
      path.join(runsPath, "run_envcheck_0001.json"),
      JSON.stringify(
        sampleRecord({
          runId: "run_envcheck_0001",
          output: "from-injected-xdg-cache",
        }),
      ),
      "utf8",
    );

    const runtime = createServerRuntime({
      AGY_PATH: "/nonexistent-agy",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_UPDATE_CHECK: "off",
      AGY_DELEGATION_DEPTH: "3",
      XDG_CACHE_HOME: xdgCache,
      XDG_CONFIG_HOME: xdgConfig,
    });
    const server = runtime.createMcpServer("legacy");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client(
      { name: "a8-test", version: "1" },
      { versionNegotiation: { mode: "legacy" } },
    );
    await client.connect(ct);
    try {
      const statusRes = asCall(
        (await client.callTool({
          name: "agy_status",
          arguments: { detail: "live" },
        })) as ToolResponse,
      );
      const parsed = AGY_STATUS_OUTPUT_SCHEMA.parse(statusRes.structuredContent);
      expect(parsed.concurrency.depth).toBe(3);
      expect(parsed.preference?.model).toBe("injected-env-model");
      expect(parsed.cooldowns.map((c) => c.model)).toContain("injected-cooled-model");

      const runRes = asCall(
        (await client.callTool({
          name: "get_run",
          arguments: { run_id: "run_envcheck_0001" },
        })) as ToolResponse,
      );
      expect(runRes.isError).toBeUndefined();
      expect(textOf(runRes)).toContain("from-injected-xdg-cache");
    } finally {
      await client.close();
      runtime.shutdown();
    }
  });
});

describe("A9: delegate_many supports background and wait_sec via parent run record", () => {
  it("detaches immediately when background=true and resolves full fan-out output via get_run", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    const agy = fakeAgy((args) => ({
      answer: `bg-answer-${valueOf(args, "--model")}`,
      hold,
    }));
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const manyHandler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const detached = await Promise.race([
      manyHandler({
        prompt: "async council",
        models: ["gemini-3.8-flash-high", "gemini-3.1-pro-high"],
        background: true,
      }),
      new Promise<"TIMED_OUT">((r) => setTimeout(() => r("TIMED_OUT"), 250)),
    ]);
    expect(detached).not.toBe("TIMED_OUT");
    const detachedText = textOf(detached as ToolResponse);
    const parentId = /run:\s*(run_\S+)/.exec(detachedText)?.[1];
    expect(parentId).toMatch(/^run_/);
    expect(detachedText).toContain("get_run");

    release();
    const fetched = asCall(await getHandler({ run_id: parentId!, wait_sec: 5 }));
    expect(fetched.isError).toBeUndefined();
    const fetchedText = textOf(fetched);
    expect(asCall(detached as ToolResponse).structuredContent).toMatchObject({ run_id: parentId });
    expect(fetched.structuredContent).toMatchObject({ run_id: parentId, state: "completed" });
    expect(fetchedText).toContain("state: completed");
    expect(fetchedText).toContain("bg-answer-gemini-3.8-flash-high");
    expect(fetchedText).toContain("bg-answer-gemini-3.1-pro-high");
  });

  it("detaches immediately when wait_sec=0 and cancels parent + legs via cancel_run", async () => {
    const hold = new Promise<void>(() => {});
    const agy = fakeAgy(() => ({ answer: "never", hold }));
    const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
    liveDelegators.push(delegator);

    const manyHandler = createToolHandler(toolNamed("delegate_many"), cfg, delegator);
    const cancelHandler = createToolHandler(toolNamed("cancel_run"), cfg, delegator);
    const getHandler = createToolHandler(toolNamed("get_run"), cfg, delegator);

    const detached = asCall(
      await manyHandler({
        prompt: "cancelable council",
        models: ["gemini-3.8-flash-high", "gemini-3.1-pro-high"],
        wait_sec: 0,
      }),
    );
    const parentId = /run:\s*(run_\S+)/.exec(textOf(detached))?.[1];
    expect(parentId).toMatch(/^run_/);

    await new Promise((r) => setTimeout(r, 20));
    const cancelled = asCall(await cancelHandler({ run_id: parentId! }));
    expect(cancelled.isError).toBeUndefined();
    expect(textOf(cancelled)).toContain(parentId!);

    const after = asCall(await getHandler({ run_id: parentId! }));
    expect(textOf(after)).toContain("state: cancelled");
  });
});

describe("A10: adversarial_review renders both content and files, ignoring whitespace-only content", () => {
  it("includes both content and files sections when both are passed", () => {
    const cwd = path.resolve("/repo");
    const prompt = toolNamed("adversarial_review").buildPrompt(
      { content: "architecture note", files: ["src/server.ts"] },
      cwd,
    );
    expect(prompt).toContain("architecture note");
    expect(prompt).toContain(path.join(cwd, "src", "server.ts"));
  });

  it("renders files when content is whitespace-only", () => {
    const cwd = path.resolve("/repo");
    const prompt = toolNamed("adversarial_review").buildPrompt(
      { content: "   \n\t ", files: ["src/server.ts"] },
      cwd,
    );
    expect(prompt).toContain(path.join(cwd, "src", "server.ts"));
    expect(prompt).not.toContain("Review the following:");
  });
});

describe("A11: list_runs filtering, cwd normalization, and failed-run metadata", () => {
  it("does not hide matching runs beyond the top 100 when filtering by state or cwd", () => {
    const store = new MemoryRunStore();
    store.save(
      sampleRecord({
        runId: "run_oldfailed_0001",
        state: "failed",
        cwd: "/special/repo",
        enqueuedAt: 1,
      }),
    );
    for (let i = 0; i < 120; i++) {
      store.save(
        sampleRecord({
          runId: `run_recent_${String(i).padStart(4, "0")}`,
          state: "completed",
          cwd: "/other/repo",
          enqueuedAt: 1000 + i,
        }),
      );
    }
    const mgr = new RunManager(store);
    const failed = mgr.list({ state: "failed", limit: 10 });
    expect(failed.map((r) => r.runId)).toEqual(["run_oldfailed_0001"]);
    const byCwd = mgr.list({ cwd: "/special/repo", limit: 10 });
    expect(byCwd.map((r) => r.runId)).toEqual(["run_oldfailed_0001"]);
  });

  it("normalizes cwd paths when filtering list_runs (including win32 case-insensitivity)", () => {
    const store = new MemoryRunStore();
    store.save(sampleRecord({ runId: "run_cwdnorm_0001", cwd: "/repo/app" }));
    const mgr = new RunManager(store);
    expect(mgr.list({ cwd: "/repo/app/" }).map((r) => r.runId)).toEqual(["run_cwdnorm_0001"]);
    expect(mgr.list({ cwd: "/repo/sub/../app" }).map((r) => r.runId)).toEqual(["run_cwdnorm_0001"]);
    expect(normalizeCwdKey("C:\\Repo\\App\\", "win32")).toBe(
      normalizeCwdKey("c:/repo/sub/../app", "win32"),
    );
  });

  it("redacts fan-out leg errors in the saved parent, also while legs still run (PR #102 review)", async () => {
    const store = new MemoryRunStore();
    const mgr = new RunManager(store, true);
    const key = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const handle = mgr.start(
      { tool: "delegate_many", lane: "read", priority: "high", cwd: "/repo", timeoutSec: 60 },
      async (ctx) => {
        ctx.onFanout({
          total: 2,
          completed: 1,
          answered: 0,
          legs: [
            { label: "a", state: "failed", error: `provider said ${key}` },
            { label: "b", state: "running" },
          ],
        });
        await gate;
        throw new Error("every leg failed");
      },
    );
    await new Promise((r) => setTimeout(r, 0));
    const midRun = JSON.stringify(store.get(handle.runId));
    expect(midRun).toContain("provider said");
    expect(midRun).not.toContain(key);
    release();
    await handle.promise.catch(() => {});
    expect(JSON.stringify(store.get(handle.runId))).not.toContain(key);
  });

  it("preserves numTurns, deniedActions, and structuredOutput on failed runs", async () => {
    const store = new MemoryRunStore();
    const mgr = new RunManager(store);
    const err = new AgyFailure("agy_error", "run failed mid-turn");
    err.numTurns = 4;
    err.deniedActions = [{ action: "command", displayName: "RunCommand" }];
    err.structuredOutput = { partial: "value" };

    const handle = mgr.start(
      { tool: "delegate", lane: "read", priority: "high", cwd: "/repo", timeoutSec: 60 },
      async () => {
        throw err;
      },
    );
    await expect(handle.promise).rejects.toThrow("run failed mid-turn");
    const rec = mgr.get(handle.runId);
    expect(rec?.state).toBe("failed");
    expect(rec?.numTurns).toBe(4);
    expect(rec?.deniedActions).toEqual([{ action: "command", displayName: "RunCommand" }]);
    expect(rec?.structuredOutput).toEqual({ partial: "value" });
  });
});

describe("A12: run-store pruning, stale .tmp sweep, bootId healing, and MemoryRunStore.prune", () => {
  it("prunes beyond maxRecords*2 and removes stale .tmp files", () => {
    const dir = tempDir("agy-a12-prune-");
    const store = new FileRunStore(dir, { maxRecords: 2, retentionHours: 168 });
    const base = 1_700_000_000_000;
    for (let i = 1; i <= 7; i++) {
      writeFileSync(
        path.join(dir, `run_prune_${String(i).padStart(4, "0")}.json`),
        JSON.stringify(
          sampleRecord({
            runId: `run_prune_${String(i).padStart(4, "0")}`,
            enqueuedAt: base + i * 1000,
            finishedAt: base + i * 1000,
          }),
        ),
        "utf8",
      );
    }
    const staleDeadTmp = path.join(dir, "run_prune_0001.json.999999999.deadbeef.tmp");
    const staleOldTmp = path.join(dir, `run_prune_0002.json.${process.pid}.cafebabe.tmp`);
    writeFileSync(staleDeadTmp, "partial", "utf8");
    writeFileSync(staleOldTmp, "partial", "utf8");
    // A dead-looking owner may live in another PID namespace, so its file must be old too.
    const oldDate = new Date(base - 300_000);
    utimesSync(staleDeadTmp, oldDate, oldDate);
    utimesSync(staleOldTmp, oldDate, oldDate);

    store.prune(base + 10_000);
    const remaining = readdirSync(dir);
    expect(remaining.filter((f) => f.endsWith(".json"))).toHaveLength(2);
    expect(remaining.filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("heals crashed records whose pid matches the current process pid via bootId", () => {
    const dir = tempDir("agy-a12-boot-");
    const store = new FileRunStore(dir);
    const runId = "run_samepid_1234";
    writeFileSync(
      path.join(dir, `${runId}.json`),
      JSON.stringify(
        sampleRecord({
          runId,
          pid: process.pid,
          state: "running",
          finishedAt: undefined,
        }),
      ),
      "utf8",
    );
    const healed = store.get(runId);
    expect(healed?.state).toBe("interrupted");
  });

  it("heals the unfinished legs of an interrupted fan-out parent (PR #102 review)", () => {
    const dir = tempDir("agy-heal-legs-");
    const store = new FileRunStore(dir);
    const runId = "run_healfan_1234";
    writeFileSync(
      path.join(dir, `${runId}.json`),
      JSON.stringify(
        sampleRecord({
          runId,
          pid: process.pid,
          state: "running",
          finishedAt: undefined,
          fanout: {
            total: 3,
            completed: 1,
            answered: 1,
            legs: [
              { label: "a", state: "completed", tokens: 5 },
              { label: "b", state: "running" },
              { label: "c", state: "queued" },
            ],
          },
        }),
      ),
      "utf8",
    );
    const healed = store.get(runId)!;
    expect(healed.state).toBe("interrupted");
    expect(healed.fanout).toMatchObject({ total: 3, completed: 3, answered: 1 });
    expect(healed.fanout!.legs.map((l) => l.state)).toEqual(["completed", "failed", "failed"]);
    expect(healed.fanout!.legs[1]!.error).toMatch(/Interrupted/);
    expect(store.list(10).find((r) => r.runId === runId)?.fanout?.completed).toBe(3);
  });

  it("reaps only save's own stale temp files, and a live writer's only past 10 minutes", () => {
    const dir = tempDir("agy-tmp-reap-");
    const store = new FileRunStore(dir);
    const old = new Date(Date.now() - 3_600_000);
    const names = {
      liveOther: `run_a_1.json.${process.ppid}.0123abcd.tmp`,
      // A PID reused by an unrelated live process must not keep its file forever.
      liveAncient: `run_d_1.json.${process.ppid}.4567abcd.tmp`,
      own: `run_b_1.json.${process.pid}.0123abcd.tmp`,
      deadOther: "run_c_1.json.999999.0123abcd.tmp",
      unrelated: "notes.tmp",
    };
    for (const name of Object.values(names)) {
      writeFileSync(path.join(dir, name), "{}");
      const when = name === names.liveOther ? new Date(Date.now() - 5 * 60_000) : old;
      utimesSync(path.join(dir, name), when, when);
    }
    store.prune();
    const left = readdirSync(dir);
    expect(left).toContain(names.liveOther);
    expect(left).toContain(names.unrelated);
    expect(left).not.toContain(names.own);
    expect(left).not.toContain(names.deadOther);
    expect(left).not.toContain(names.liveAncient);
  });

  it("MemoryRunStore.prune removes expired terminal records", () => {
    const store = new MemoryRunStore();
    const now = Date.now();
    store.save(
      sampleRecord({
        runId: "run_expired_0001",
        state: "completed",
        enqueuedAt: now - 200 * 3_600_000,
        finishedAt: now - 200 * 3_600_000,
      }),
    );
    store.save(
      sampleRecord({
        runId: "run_fresh_0001",
        state: "completed",
        enqueuedAt: now - 1000,
        finishedAt: now - 1000,
      }),
    );
    store.prune(now);
    expect(store.get("run_expired_0001")).toBeNull();
    expect(store.get("run_fresh_0001")).not.toBeNull();
  });
});

describe("A13: render.ts hidden changed-file count and budget/per-run-limit precedence", () => {
  it("computes hidden changed-file count from totalChanged rather than truncated changedFiles.length", () => {
    const changedFiles = Array.from({ length: 10 }, (_, i) => ({
      path: `f${i}.ts`,
      status: "modified" as const,
      beforeHash: "aaa",
      afterHash: "bbb",
    }));
    const lines = renderWriteSummaryLines({ changedFiles, totalChanged: 50, truncated: true }, 5);
    expect(lines.join("\n")).toContain("… and 45 more");

    const linesAllShown = renderWriteSummaryLines(
      { changedFiles, totalChanged: 50, truncated: true },
      40,
    );
    expect(linesAllShown.join("\n")).toContain("… and 40 more");
  });

  it("renders per-run token limit even when an admission budget is also set", () => {
    const { delegator } = makeDelegator({
      cfg: { budgetTokens: 10_000, maxTokensPerRun: 2_500 },
    });
    liveDelegators.push(delegator);
    const text = renderStatus(delegator.status(), null, "0123456789ab", "2.2.0", "MCP");
    expect(text).toContain("10000 admission budget");
    expect(text).toContain("per-run limit: 2500");
  });
});

describe("A14: live-runs completedFromDelegation effort and completedFromError usageKnown", () => {
  it("preserves effort in completedFromDelegation", () => {
    const d: Delegation = {
      output: "ok",
      model: "gemini-3.8-flash-high",
      attempts: [],
      timedOut: false,
      deniedActions: [],
      usage: EMPTY_USAGE,
      numTurns: 1,
      warm: false,
      redactions: 0,
    };
    const rec = completedFromDelegation("delegate", "plan", d);
    expect(rec.effort).toBe("high");
  });

  it("reports usageKnown=false in completedFromError when usageKnown is undefined", () => {
    const rec = completedFromError("delegate", "plan", new Error("connection reset"));
    expect(rec.usageKnown).toBe(false);

    const withKnown = completedFromError(
      "delegate",
      "plan",
      Object.assign(new Error("failed"), { usage: EMPTY_USAGE, usageKnown: true }),
    );
    expect(withKnown.usageKnown).toBe(true);
  });
});

describe("A15: server.ts reuses tools.ts schemas for list_runs and set_model validation", () => {
  it("rejects invalid state and flag-like/NUL cwd in list_runs", async () => {
    const { cfg, delegator } = makeDelegator();
    liveDelegators.push(delegator);
    const listHandler = createToolHandler(toolNamed("list_runs"), cfg, delegator);

    expect(asCall(await listHandler({ state: "not_a_real_state" })).isError).toBe(true);
    expect(asCall(await listHandler({ cwd: "-flag" })).isError).toBe(true);
    expect(asCall(await listHandler({ cwd: "/repo\0bad" })).isError).toBe(true);
  });

  it("rejects flag-like model and reviewer_model values in set_model before calling agy models", async () => {
    const listingSpy = vi.fn(async () => LISTING);
    const { cfg, delegator } = makeDelegator({ listing: listingSpy });
    liveDelegators.push(delegator);
    const setHandler = createToolHandler(toolNamed("set_model"), cfg, delegator);

    expect(asCall(await setHandler({ model: "--evil-flag" })).isError).toBe(true);
    expect(asCall(await setHandler({ reviewer_model: "-flag" })).isError).toBe(true);
    expect(listingSpy).not.toHaveBeenCalled();
  });
});

describe("A6: live agy_status skips the run-store disk read", () => {
  it("does not call runStore.list for detail=live but does for full status", async () => {
    const store = new MemoryRunStore();
    const listSpy = vi.spyOn(store, "list");
    const cfg = { ...testConfig, askModel: false, warmSessions: false };
    const delegator = new Delegator(
      cfg,
      new ModelRegistry(async () => LISTING),
      fullCaps,
      { runStore: store, snapshot: async () => ({ method: "none" as const }) },
      {},
    );
    liveDelegators.push(delegator);
    const statusHandler = createToolHandler(toolNamed("agy_status"), cfg, delegator);

    listSpy.mockClear();
    expect(asCall(await statusHandler({ detail: "live" })).isError).toBeFalsy();
    expect(listSpy).not.toHaveBeenCalled();

    expect(delegator.status().recentRuns).toEqual([]);
    expect(listSpy).toHaveBeenCalled();
  });
});
