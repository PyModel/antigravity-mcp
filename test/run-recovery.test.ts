import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildCheckpointHandoffPrompt } from "../src/checkpoint.js";
import { continueWithSteers, SteerBox } from "../src/steering.js";
import { NotRepeatedError, type Delegation } from "../src/delegation-types.js";
import { DuplicateRunError } from "../src/run-idempotency.js";
import { RunManager } from "../src/run-manager.js";
import {
  FileRunStore,
  type RunStore,
  dropPendingSteers,
  modelOfSession,
  isReusableForIdempotency,
  MemoryRunStore,
  type RunRecord,
} from "../src/run-store.js";
import {
  renderRunList,
  renderRunRecord,
  structuredCancelOutcomes,
  structuredRunSummary,
} from "../src/render.js";
import { createToolHandler } from "../src/server.js";
import { fakeAgy, makeDelegator, toolNamed, type FakeAgyOptions } from "./support.js";

const base = {
  tool: "delegate",
  lane: "write",
  priority: "normal",
  cwd: process.cwd(),
  timeoutSec: 60,
} as const;
const record = (fields: Partial<RunRecord>): RunRecord => ({
  ...base,
  runId: "run_saved",
  pid: process.pid,
  state: "completed",
  enqueuedAt: 1,
  ...fields,
});
const done: Delegation = {
  output: "answer",
  attempts: [],
  deniedActions: [],
  timedOut: false,
  warm: false,
  numTurns: 1,
  redactions: 0,
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, thinkingTokens: 0, cacheReadTokens: 0 },
};
function handler(response: FakeAgyOptions = {}, store: RunStore = new MemoryRunStore()) {
  const { delegator, cfg } = makeDelegator({ spawn: fakeAgy(response).spawn, runStore: store });
  const call = async (name: string, args: Record<string, unknown>) =>
    (await createToolHandler(toolNamed(name), cfg, delegator)(args)) as {
      content: { text: string }[];
      structuredContent?: Record<string, unknown>;
    };
  return { store, call, delegator };
}
describe("saved recovery evidence", () => {
  it("directs callers to the successor instead of retrying a resumed checkpoint", () => {
    const paused = record({ state: "paused", sessionId: "sess", idempotencyKey: "once" });
    const prior = { ...paused, resumedByRunId: "run_next" };
    expect(structuredRunSummary(prior)).toMatchObject({
      retryable: false,
      next_action: expect.stringMatching(/get_run.*run_next/),
    });
    expect(renderRunRecord(prior, "nonce", { deduplicated: true })).not.toMatch(
      /resumable:|retry_failed|resume_run_id/,
    );
    expect(structuredRunSummary(paused).next_action).toContain("write");
  });

  it("restores the model for cancelled legacy turns only with execution evidence", () => {
    const saved = record({ state: "cancelled", sessionId: "s", model: "used" });
    for (const evidence of [
      { numTurns: 1 },
      { usage: done.usage },
      { partialOutput: "started" },
      { childPid: 123 },
    ]) {
      expect(modelOfSession({ ...saved, ...evidence }, "s")).toBe("used");
      expect(isReusableForIdempotency({ ...saved, ...evidence })).toBe(true);
    }
    expect(modelOfSession(saved, "s")).toBeUndefined();
    expect(modelOfSession({ ...saved, state: "queued", startedAt: 2 }, "s")).toBeUndefined();
    expect(
      modelOfSession({ ...saved, startedAt: 2, finishedReason: "not_started" }, "s"),
    ).toBeUndefined();
  });

  it.each([false, true])(
    "keeps an unconfirmed steering stop in recovery (wrapped=%s)",
    async (wrapped) => {
      const runs = new RunManager();
      const box = new SteerBox();
      const h = runs.start(base, async ({ runId, markRunning, signal, onSteering }) => {
        markRunning();
        box.open(runId);
        box.submit(runId, "sent");
        return continueWithSteers({
          runId,
          box,
          signal,
          onSteering,
          secondsLeft: () => 60,
          first: { ...done, sessionId: "s", attempts: ["initial"] },
          runTurn: async () => {
            box.submit(runId, "still pending");
            const err = Object.assign(new Error("stop unconfirmed"), {
              treeKillUnconfirmed: true,
              finishedReason: "interrupted",
              partialOutput: "unfinished",
              usage: done.usage,
              usageKnown: false,
              numTurns: 1,
              attempts: ["second"],
            });
            throw wrapped ? new NotRepeatedError(err, "retried") : err;
          },
        });
      });
      await expect(h.promise).rejects.toThrow("stop unconfirmed");
      const saved = runs.get(h.runId)!;
      expect(runs.list({ state: "recovery" }).map((r) => r.runId)).toContain(h.runId);
      expect(saved).toMatchObject({
        state: "failed",
        sessionId: "s",
        treeKillUnconfirmed: true,
        partialOutput: expect.stringMatching(/answer[\s\S]*unfinished/),
        usage: { totalTokens: 4 },
        usageKnown: false,
        numTurns: 2,
        attempts: ["initial", "second"],
      });
      expect(saved.steering?.map((s) => s.status)).toEqual(["uncertain", "dropped"]);
      expect(structuredCancelOutcomes(await runs.cancel({ runId: h.runId }))).toEqual([
        { run_id: h.runId, status: "unconfirmed", state: "failed" },
      ]);
    },
  );

  it("marks a refused steering turn undelivered and preserves the metered first turn", async () => {
    const box = new SteerBox();
    box.open("r");
    box.submit("r", "unsent");
    const outcome = await continueWithSteers({
      runId: "r",
      box,
      signal: new AbortController().signal,
      onSteering: () => {},
      secondsLeft: () => 60,
      first: { ...done, sessionId: "s", usageKnown: true },
      runTurn: async () => {
        throw Object.assign(new Error("refused"), { finishedReason: "not_started", numTurns: 0 });
      },
    });
    expect(outcome.steering?.[0].status).toBe("dropped");
    expect(outcome.usageKnown).toBe(true);
    expect(outcome.usage).toEqual(done.usage);
  });
  it("lists the last progress of interrupted work after reopening the store without rerunning it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-recovery-"));
    try {
      const now = Date.now();
      const old = new FileRunStore(dir, { bootId: "old" });
      old.save(
        record({
          runId: "run_lost",
          state: "running",
          enqueuedAt: now - 5000,
          startedAt: now - 4000,
          bootId: "old",
          lastStep: 4,
          lastProgressAt: now - 100,
          sessionId: "previous",
        }),
      );
      old.save(record({ runId: "run_done", enqueuedAt: now - 5000, finishedAt: now - 200 }));
      const { call, delegator, store } = handler({}, new FileRunStore(dir));
      try {
        const res = await call("list_runs", { state: "recovery" });
        expect(res.structuredContent?.runs).toEqual([
          expect.objectContaining({
            run_id: "run_lost",
            state: "interrupted",
            last_step: 4,
            session_id: "previous",
            started: true,
            next_action: expect.any(String),
          }),
        ]);
        expect(store.list(10)).toHaveLength(2);
      } finally {
        delegator.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves failure instructions with partial structured data and excludes the answer on a metadata read", async () => {
    const { store, call, delegator } = handler({
      envelope: {
        response: "untrusted answer",
        structuredOutput: { incomplete: true },
        status: "ERROR",
        error: "error on first pass",
      },
      exitCode: 1,
    });
    try {
      await call("delegate", { prompt: "test", cwd: base.cwd });
      const run_id = store.list(1)[0]!.runId;
      const full = await call("get_run", { run_id });
      const summary = await call("get_run", { run_id, include_output: false });
      expect(full.structuredContent).toMatchObject({
        complete: false,
        partial_result: { incomplete: true },
        next_action: expect.any(String),
        record_text: expect.stringContaining("untrusted answer"),
      });
      expect(full.structuredContent?.record_text).toBe((full.content[0] as { text: string }).text);
      expect(summary.structuredContent?.next_action).toEqual(full.structuredContent?.next_action);
      expect(summary.structuredContent).not.toHaveProperty("partial_result");
      expect(JSON.stringify(summary)).not.toContain("untrusted answer");
    } finally {
      delegator.shutdown();
    }
  });
  it("never advertises a rejected session, even when the error echoes the original id", async () => {
    const message = 'conversation "missing" not found';
    const { store, call, delegator } = handler({
      envelope: { status: "ERROR", error: message, conversationId: "missing" },
      exitCode: 1,
      stderr: message,
    });
    try {
      const first = await call("follow_up", {
        session_id: "missing",
        question: "continue",
        cwd: base.cwd,
      });
      const rec = store.list(1)[0]!;
      const saved = await call("get_run", { run_id: rec.runId });
      for (const r of [first, saved]) {
        expect(r.structuredContent).not.toHaveProperty("session_id");
        expect(r.structuredContent?.reason).toBe("session_not_found");
        expect(JSON.stringify(r)).not.toContain("resumable:");
      }
      expect(rec.requestedSessionId).toBe("missing");
      expect(rec.sessionId).toBeUndefined();
      expect(store.findModelBySession("missing")).toBeUndefined();
    } finally {
      delegator.shutdown();
    }
  });
  it("shows a fork and its route on a later read", () => {
    const text = renderRunRecord(
      record({
        sessionId: "new",
        continuation: { requested: "previous", resumed: false },
        attempts: ["model-a quota"],
        model: "model-b",
        note: "lower tier",
        truncatedFrom: 456,
      }),
      "abc123",
    );
    for (const phrase of [
      "SESSION NOT RESUMED",
      "requested session: previous",
      "resumed: no",
      "session: new",
      "route: model-a quota",
      "note: lower tier",
      "truncated from 456",
    ])
      expect(text).toContain(phrase);
  });
  it("a queued switch and an unstarted cancellation cannot change the remembered model", () => {
    const store = new MemoryRunStore();
    store.save(record({ sessionId: "s", model: "original" }));
    for (const state of ["queued", "cancelled"] as const) {
      store.save(
        record({ runId: "run_switch", sessionId: "s", model: "wrong", enqueuedAt: 2, state }),
      );
      expect(new RunManager(store).findModelBySession("s")).toBe("original");
    }
  });
  it("orders settled runs by finish time, preserving the caller's list and breaking ties by id", async () => {
    const store = new MemoryRunStore();
    for (const [id, finishedAt] of [
      ["slow", 52],
      ["zzzz", 12],
      ["aaaa", 12],
      ["unknown", undefined],
    ] as const)
      store.save(record({ runId: "run_" + id, finishedAt }));
    const ids = ["run_unknown", "run_slow", "run_zzzz", "run_aaaa"];
    const result = await new RunManager(store).waitForAny(ids, 0);
    expect(result.settledIds).toEqual(["run_aaaa", "run_zzzz", "run_slow", "run_unknown"]);
    expect(result.records.map((r) => r.runId)).toEqual(ids);
  });
  it("keeps a send in doubt across restart and drops only unsent messages", () => {
    const log = dropPendingSteers(
      [
        { status: "sending", at: 1, text: "one" },
        { status: "pending", at: 2, text: "two" },
      ],
      "server exited",
    );
    expect(log?.map((s) => s.status)).toEqual(["uncertain", "dropped"]);
    const shown = renderRunRecord(record({ state: "interrupted", steering: log }), "n1");
    expect(shown).toContain("STEERING UNCONFIRMED");
    expect(shown).toContain("inspect the conversation");
  });
});
describe("observed cancellation", () => {
  it("reports completion that wins a stop race, including after a store failure", async () => {
    const store = new MemoryRunStore();
    store.save = () => false;
    const runs = new RunManager(store);
    const h = runs.start(base, async ({ markRunning, signal }) => {
      markRunning();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      return done;
    });
    for (let n = 0; n < 2; n++) {
      const res = await runs.cancel({ runId: h.runId });
      expect(res.cancelled).toEqual([]);
      expect(structuredCancelOutcomes(res)).toEqual([
        { run_id: h.runId, status: "already_finished", state: "completed" },
      ]);
    }
  });
  it("distinguishes a slow abort from a confirmed stop", async () => {
    vi.useFakeTimers();
    try {
      const runs = new RunManager();
      let finish!: (value: Delegation) => void;
      const h = runs.start(base, ({ markRunning }) => {
        markRunning();
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      const stop = runs.cancel({ runId: h.runId });
      await vi.advanceTimersByTimeAsync(3001);
      expect(structuredCancelOutcomes(await stop)).toEqual([
        { run_id: h.runId, status: "pending", state: "running" },
      ]);
      finish(done);
      await h.promise;
    } finally {
      vi.useRealTimers();
    }
  });
  it("keeps a started write keyed, exposes uncertain tree termination and requires an explicit retry", async () => {
    const runs = new RunManager();
    const idempotencyKey = "write-once";
    const h = runs.start({ ...base, idempotencyKey }, async ({ markRunning, signal }) => {
      markRunning();
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
      throw Object.assign(new Error("stop"), { treeKillUnconfirmed: true });
    });
    const result = await runs.cancel({ runId: h.runId });
    expect(structuredCancelOutcomes(result)).toEqual([
      { run_id: h.runId, status: "unconfirmed", state: "cancelled" },
    ]);
    expect(renderRunRecord(runs.get(h.runId)!, "abc")).toContain("termination unconfirmed");
    expect(runs.checkDuplicate({ idempotencyKey, lane: "write" })?.kind).toBe("reuse-saved");
    expect(runs.checkDuplicate({ idempotencyKey, lane: "write", retryFailed: true })).toMatchObject(
      { kind: "next-attempt", attempt: 2 },
    );
  });
  it("refuses a second copy of an active write under a new or absent key", async () => {
    const runs = new RunManager();
    const fingerprint = "work:v2:exec";
    const same = { fingerprint, workId: "work" };
    const h = runs.start({ ...base, idempotencyKey: "first", ...same }, ({ signal }) => {
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stop")), { once: true }),
      );
    });
    try {
      const again = { lane: "write", ...same } as const;
      for (const idempotencyKey of ["second", undefined]) {
        expect(() => runs.checkDuplicate({ ...again, idempotencyKey })).toThrow(DuplicateRunError);
        expect(runs.checkDuplicate({ ...again, idempotencyKey, allowDuplicate: true })).toBeNull();
      }
      expect(runs.checkDuplicate({ ...again, idempotencyKey: "first" })?.kind).toBe("reuse-live");
    } finally {
      await runs.cancel({ runId: h.runId });
    }
  });
  it.skipIf(process.platform === "win32")(
    "refuses a second copy that names the workspace through a link",
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-same-work-")));
      const [real, link] = [join(dir, "real"), join(dir, "link")];
      mkdirSync(real);
      symlinkSync(real, link);
      const agy = fakeAgy({ neverExit: true });
      const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
      const write = (cwd: string, more: Record<string, unknown>) =>
        createToolHandler(
          toolNamed("delegate"),
          cfg,
          delegator,
        )({ prompt: "write it", write: true, background: true, cwd, ...more });
      try {
        for (const more of [{}, { write_paths: ["a.txt"] }, { output_path: "out.md" }]) {
          await write(real, more);
          const second = JSON.stringify(await write(link, more));
          expect(second, JSON.stringify(more)).toContain("Duplicate write run already");
        }
      } finally {
        delegator.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("asks git about a resumed run only in the environment of the session", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-resume-env-")));
    const [bridge, session] = [join(dir, "bridge.log"), join(dir, "session.log")];
    const env = { ...(process.env as Record<string, string>), GIT_TRACE: session };
    vi.stubEnv("GIT_TRACE", bridge);
    const store = new MemoryRunStore();
    const gitBefore = { root: process.cwd(), branch: "main", beforeHead: "0".repeat(40) };
    store.save(record({ state: "interrupted", partialOutput: "half", gitBefore }));
    const { delegator } = makeDelegator({
      spawn: fakeAgy({ answer: "rest" }).spawn,
      runStore: store,
    });
    try {
      await delegator.resumeRun({ runId: "run_saved", client: { env } }).catch(() => {});
      expect(existsSync(session)).toBe(true);
      expect(existsSync(bridge)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      delegator.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it.skipIf(process.platform === "win32")(
    "returns the saved answer of a key after the link to its workspace is gone",
    async () => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), "agy-gone-link-")));
      const [real, link] = [join(dir, "real"), join(dir, "link")];
      mkdirSync(real);
      symlinkSync(real, link);
      const agy = fakeAgy({ answer: "saved answer" });
      const { cfg, delegator } = makeDelegator({ spawn: agy.spawn });
      const send = () =>
        createToolHandler(
          toolNamed("delegate"),
          cfg,
          delegator,
        )({ prompt: "look", idempotency_key: "K1", cwd: link });
      try {
        expect(JSON.stringify(await send())).toContain("saved answer");
        rmSync(link);
        expect(JSON.stringify(await send())).toContain("saved answer");
        expect(agy.runs).toHaveLength(1);
      } finally {
        delegator.shutdown();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("refuses the next attempt of a failed write while the same work runs under another key", async () => {
    const runs = new RunManager();
    const work = { ...base, fingerprint: "work:v2:exec", workId: "work" };
    const failed = runs.start({ ...work, idempotencyKey: "first" }, async ({ markRunning }) => {
      markRunning();
      throw new Error("failed");
    });
    await failed.promise.catch(() => {});
    const retry = {
      lane: "write",
      fingerprint: work.fingerprint,
      workId: work.workId,
      idempotencyKey: "first",
      retryFailed: true,
    } as const;
    expect(runs.checkDuplicate(retry)).toMatchObject({ kind: "next-attempt", attempt: 2 });
    const active = runs.start({ ...work, idempotencyKey: "second" }, ({ signal }) => {
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(new Error("stop")), { once: true }),
      );
    });
    try {
      expect(() => runs.checkDuplicate(retry)).toThrow(DuplicateRunError);
      expect(runs.checkDuplicate({ ...retry, allowDuplicate: true })?.kind).toBe("next-attempt");
    } finally {
      await runs.cancel({ runId: active.runId });
    }
    expect(runs.checkDuplicate(retry)).toMatchObject({ kind: "next-attempt", attempt: 2 });
  });
  it("never shows the changes of a scan that ended early as a complete list", () => {
    const complete = record({ writeSummary: { changedFiles: [], totalChanged: 0 } });
    const reason = "the scan ended early";
    const partial = { ...complete, writeSummary: { ...complete.writeSummary!, reason } };
    const handoff = (prior: RunRecord) =>
      buildCheckpointHandoffPrompt({
        prior,
        spec: null,
        hasPromptFile: false,
        redactOutput: true,
        allowLeadingDash: true,
      });

    expect(renderRunList([complete], "abc")).toContain(" files=0 ");
    expect(renderRunList([partial], "abc")).toContain(" files=0+ ");
    expect(structuredRunSummary(complete)).not.toHaveProperty("changed_files_incomplete");
    expect(structuredRunSummary(partial)).toMatchObject({
      changed_files: 0,
      changed_files_incomplete: reason,
    });
    expect(handoff(complete)).not.toContain("before interruption");
    expect(handoff(partial)).toContain(`This list can be incomplete: ${reason}.`);
  });
  it("returns a structured refusal without implying that the run will stop", async () => {
    const { call, store, delegator } = handler();
    try {
      store.save(record({ state: "running", pid: 4321 }));
      const res = await call("cancel_run", { run_id: "run_saved" });
      expect(res.structuredContent?.outcomes).toEqual([
        { run_id: "run_saved", status: "other_process", state: "running", pid: 4321 },
      ]);
    } finally {
      delegator.shutdown();
    }
  });
});
