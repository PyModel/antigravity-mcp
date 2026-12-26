import type { RunCheckpoint } from "./checkpoint.js";
import type { GitBeforeSnapshot } from "./git-truth.js";
import type { RunEventHub } from "./run-events.js";
import { cancelRuns, type CancelResult } from "./run-cancel.js";
export type { CancelResult } from "./run-cancel.js";
import type { SteerRecord } from "./steering.js";
import type { AgyUsage } from "./envelope.js";
import { sanitizeRunTitle } from "./live-runs.js";
import { InvalidRequestError, type FailureKind } from "./failure.js";
import type { Lane, Priority } from "./concurrency.js";
import type { ClientSession, Delegation } from "./delegation-types.js";
import { currentProcessStartToken } from "./process-identity.js";
import {
  computeRunFingerprint,
  DuplicateRunError,
  normalizeCwdKey,
  resolveDuplicate,
  type DuplicateCheckResult,
} from "./run-idempotency.js";
import {
  applyFailureToRecord,
  clipPartialOutput,
  MAX_PARTIAL_OUTPUT_CHARS,
  scrubRunRecord,
} from "./run-record-settle.js";
import {
  isTerminalState,
  isValidRunId,
  makeRunId,
  MemoryRunStore,
  PROCESS_BOOT_ID,
  type FanoutSummary,
  type RunRecord,
  type RunStoreHealth,
  dropPendingSteers,
  settleLegs,
  modelOfSession,
  type RunStore,
  type WriteSummary,
} from "./run-store.js";
export {
  clipPartialOutput,
  computeRunFingerprint,
  DuplicateRunError,
  MAX_PARTIAL_OUTPUT_CHARS,
  normalizeCwdKey,
};

/** Maximum unsaved terminal records kept in memory when the disk run store fails. */
const MAX_UNSAVED_FALLBACK = 50;

function inFinishOrder(records: RunRecord[]): string[] {
  return records
    .filter((r) => isTerminalState(r.state))
    .sort(
      (a, b) =>
        (a.finishedAt ?? Infinity) - (b.finishedAt ?? Infinity) || a.runId.localeCompare(b.runId),
    )
    .map((r) => r.runId);
}

/**
 * Makes `record.partialOutput` an own enumerable accessor that returns
 * `clipPartialOutput(raw)` computed at most once per raw value. Every reader
 * (spread, JSON.stringify, structuredClone, property access) sees exactly the
 * value an eager assignment would have stored; `delete` and plain assignment
 * replace the accessor, as they would a data property.
 */
function setLazyPartial(record: RunRecord, raw: string, redactOutput: boolean): void {
  let cached: string | undefined;
  Object.defineProperty(record, "partialOutput", {
    configurable: true,
    enumerable: true,
    get: () => (cached ??= clipPartialOutput(raw, redactOutput)),
    set: (value: string | undefined) => {
      Object.defineProperty(record, "partialOutput", {
        configurable: true,
        enumerable: true,
        writable: true,
        value,
      });
    },
  });
}

export interface ManagedRunMeta {
  tool: string;
  lane: Lane;
  priority: Priority;
  cwd: string;
  dirs?: string[];
  /** Read-only context dirs (`reference_dirs`): neither write-locked nor writable on write runs. */
  referenceDirs?: string[];
  model?: string;
  effort?: string;
  requestedModel?: string;
  requestedSessionId?: string;
  sessionId?: string;
  idempotencyKey?: string;
  attempt?: number;
  priorAttemptRunId?: string;
  fingerprint?: string;
  /** See `DispatchPlan.workId`. Only live runs are compared by it, so it is never saved. */
  workId?: string;
  timeoutSec: number;
  after?: string[];
  maxTokens?: number;
  maxCacheReadTokens?: number;
  writableDirs?: string[];
  briefPrecedence?: boolean;
  fanoutParent?: true;
  promptFile?: string;
  promptSha256?: string;
  /** The caller's short name for this run. */
  title?: string;
  /** Prior run_id that this run was resumed from (`AG-22`). */
  resumedFromRunId?: string;
  /** The host session that started it; kept in memory only. */
  client?: ClientSession;
}

export interface LiveRunHandle {
  readonly runId: string;
  readonly controller: AbortController;
  readonly promise: Promise<Delegation>;
  record: RunRecord;
  deduplicated?: boolean;
  readonly client?: ClientSession;
  readonly workId?: string;
  onRunning?: (model?: string) => void;
}

/**
 * Tracks every live and persisted delegation run.
 *
 * Bridges synchronous MCP calls, background/wait_sec detached runs, idempotency
 * deduplication, live `agy_status` inspection, `get_run` / `list_runs` recovery
 * across restarts, and deterministic `cancel_run` dequeue/kill control.
 */
export class RunManager {
  private readonly live = new Map<string, LiveRunHandle>();
  /** Bounded fallback when FileRunStore.save() fails so finished runs stay fetchable via get_run. */
  private readonly unsavedFallback = new Map<string, RunRecord>();

  constructor(
    private readonly store: RunStore = new MemoryRunStore(),
    private readonly redactOutput = true,
    private readonly now: () => number = Date.now,
    /** How often a wait on another process's run rereads the shared store. */
    private readonly pollMs = 500,
    /** Optional max output char cap mirrored on defensive timeout partialOutput fallback. */
    private readonly maxOutputChars?: number,
    /** Optional lifecycle event hub for server-pushed notifications (`AG-25`). */
    private readonly events?: RunEventHub,
  ) {}

  private persist(rec: RunRecord): void {
    const safe = scrubRunRecord(rec, this.redactOutput);
    const saved = this.store.save(safe);
    if (saved === false) {
      this.unsavedFallback.delete(safe.runId);
      this.unsavedFallback.set(safe.runId, safe);
      while (this.unsavedFallback.size > MAX_UNSAVED_FALLBACK) {
        const oldest = this.unsavedFallback.keys().next().value;
        if (oldest !== undefined) this.unsavedFallback.delete(oldest);
      }
    } else {
      this.unsavedFallback.delete(safe.runId);
    }
  }

  /** Disk store write-health counters when backed by FileRunStore. */
  storeHealth(): RunStoreHealth | undefined {
    return this.store.health?.();
  }

  /** True when `runId` is only held in the in-memory fallback because disk persistence failed. */
  isUnsaved(runId: string): boolean {
    return this.unsavedFallback.has(runId);
  }

  /**
   * Checks idempotency key and active-write duplicate fingerprint before
   * creating a new run. Returns an existing live/persisted match for
   * idempotency reuse, or throws `DuplicateRunError` for accidental double writes.
   */
  checkDuplicate(opts: {
    idempotencyKey?: string;
    retryFailed?: boolean;
    fingerprint?: string;
    workId?: string;
    lane: Lane;
    allowDuplicate?: boolean;
    /** Replay only a delegate_many parent (true) or only a single delegation (default). */
    fanoutParent?: boolean;
  }): DuplicateCheckResult<LiveRunHandle> {
    return resolveDuplicate({
      ...opts,
      live: [...this.live.values()],
      unsaved: this.unsavedFallback.values(),
      findSaved: (key, role) => this.store.findByIdempotencyKey(key, role),
      findRun: (runId) => this.get(runId),
    });
  }

  /** Registers a new run, launches `execute` asynchronously, and tracks its lifecycle. */
  start(
    meta: ManagedRunMeta,
    execute: (ctx: {
      runId: string;
      signal: AbortSignal;
      markRunning: (model?: string, effort?: string) => void;
      onDeadline: (deadline: number) => void;
      onSessionId: (sessionId: string) => void;
      onPartialText: (text: string) => void;
      onLiveUsage: (usage: AgyUsage | undefined, steps: number) => void;
      onWriteSummary: (summary: WriteSummary) => void;
      onGitBefore: (before: GitBeforeSnapshot) => void;
      onCheckpoint: (checkpoint: RunCheckpoint) => void;
      onFanout: (summary: FanoutSummary) => void;
      onSteering: (log: SteerRecord[]) => void;
      onChildSpawn: (info: { pid: number; pgid?: number; logPath: string }) => void;
    }) => Promise<Delegation>,
  ): LiveRunHandle {
    const runId = makeRunId(this.now());
    const controller = new AbortController();
    const pidStart = currentProcessStartToken();
    const record: RunRecord = {
      runId,
      pid: process.pid,
      bootId: PROCESS_BOOT_ID,
      ...(pidStart ? { pidStart } : {}),
      state: "queued",
      tool: meta.tool,
      lane: meta.lane,
      priority: meta.priority,
      cwd: meta.cwd,
      ...(meta.dirs?.length ? { dirs: meta.dirs } : {}),
      ...(meta.referenceDirs?.length ? { referenceDirs: meta.referenceDirs } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(meta.requestedSessionId ? { requestedSessionId: meta.requestedSessionId } : {}),
      ...(meta.requestedModel ? { requestedModel: meta.requestedModel } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}),
      ...(meta.attempt !== undefined ? { attempt: meta.attempt } : {}),
      ...(meta.priorAttemptRunId ? { priorAttemptRunId: meta.priorAttemptRunId } : {}),
      ...(meta.fingerprint ? { fingerprint: meta.fingerprint } : {}),
      timeoutSec: meta.timeoutSec,
      ...(meta.after?.length ? { after: meta.after } : {}),
      ...(meta.maxTokens ? { maxTokens: meta.maxTokens } : {}),
      ...(meta.maxCacheReadTokens ? { maxCacheReadTokens: meta.maxCacheReadTokens } : {}),
      ...(meta.writableDirs?.length ? { writableDirs: meta.writableDirs } : {}),
      ...(meta.briefPrecedence ? { briefPrecedence: true } : {}),
      ...(meta.fanoutParent ? { fanoutParent: true } : {}),
      ...(meta.promptFile ? { promptFile: meta.promptFile } : {}),
      ...(meta.promptSha256 ? { promptSha256: meta.promptSha256 } : {}),
      ...(meta.title ? { title: sanitizeRunTitle(meta.title, this.redactOutput) } : {}),
      ...(meta.resumedFromRunId ? { resumedFromRunId: meta.resumedFromRunId } : {}),
      enqueuedAt: this.now(),
    };
    this.persist(record);

    let lastPartialSave = 0;
    let handle: LiveRunHandle | undefined;

    const markRunning = (model?: string, effort?: string) => {
      if (isTerminalState(record.state)) return;
      const wasQueued = record.state === "queued";
      record.state = "running";
      record.startedAt ??= this.now();
      if (model && model !== record.model) delete record.effort;
      if (model) record.model = model;
      if (effort) record.effort = effort;
      this.persist(record);
      handle?.onRunning?.(model);
      if (wasQueued) {
        this.events?.emit({
          kind: "run_started",
          runId,
          state: "running",
          tool: record.tool,
          ...(record.model ? { model: record.model } : {}),
        });
      }
    };
    // A callback that fires after the run settled (or after shutdown marked it
    // cancelled) must not rewrite the terminal record (RUN-3).
    const onSessionId = (sessionId: string) => {
      if (isTerminalState(record.state)) return;
      if (!sessionId || record.sessionId === sessionId) return;
      record.sessionId = sessionId;
      this.persist(record);
    };
    const onPartialText = (text: string) => {
      if (isTerminalState(record.state)) return;
      // Scrubbing the whole accumulated answer on every stream event made a
      // long answer cost O(events x length). Keep the raw text and scrub once,
      // at the first read (spread, JSON, get_run, persist) after it changed.
      setLazyPartial(record, text, this.redactOutput);
      const t = this.now();
      if (t - lastPartialSave >= 5_000) {
        lastPartialSave = t;
        this.persist(record);
      }
    };
    // Post-abort write/git summaries may arrive right after shutdown() marks the
    // record cancelled; persist them once so no cancelled write summary is lost (`AG-23`).
    const onWriteSummary = (summary: WriteSummary) => {
      if (
        isTerminalState(record.state) &&
        ((record.state !== "cancelled" && record.state !== "paused") || record.writeSummary)
      ) {
        return;
      }
      record.writeSummary = summary;
      this.persist(record);
    };
    const onGitBefore = (before: GitBeforeSnapshot) => {
      if (isTerminalState(record.state)) return;
      record.gitBefore = before;
      this.persist(record);
    };
    const onCheckpoint = (checkpoint: RunCheckpoint) => {
      if (isTerminalState(record.state) && record.state !== "paused") return;
      record.checkpoint = checkpoint;
      this.persist(record);
    };
    // Live spend while the run streams (`AG-19`); persisted with the same
    // throttle as partial text, and replaced by the final usage at the end.
    let lastUsageSave = 0;
    const onLiveUsage = (usage: AgyUsage | undefined, steps: number) => {
      if (isTerminalState(record.state)) return;
      if (usage !== undefined) record.liveUsage = { ...usage };
      const t = this.now();
      if (steps > 0) {
        record.liveSteps = steps;
        if (steps > (record.lastStep ?? 0)) {
          record.lastStep = steps;
          record.lastProgressAt = t;
        }
      }
      if (t - lastUsageSave >= 5_000) {
        lastUsageSave = t;
        this.persist(record);
      }
    };
    const onFanout = (summary: FanoutSummary) => {
      if (isTerminalState(record.state)) return;
      record.fanout = summary;
      this.persist(record);
    };
    // Unlike the callbacks above, this one also lands after a failure: the
    // record must say which steers were dropped, and why.
    const onSteering = (log: SteerRecord[]) => {
      record.steering = log;
      this.persist(record);
    };
    const onChildSpawn = (info: { pid: number; pgid?: number; logPath: string }) => {
      if (isTerminalState(record.state)) return;
      record.childPid = info.pid;
      if (info.pgid !== undefined) record.childPgid = info.pgid;
      record.childLogPath = info.logPath;
      this.persist(record);
    };

    const promise = execute({
      runId,
      signal: controller.signal,
      markRunning,
      onDeadline: (deadline) => {
        if (isTerminalState(record.state) || record.deadline !== undefined) return;
        record.deadline = deadline;
        this.persist(record);
      },
      onSessionId,
      onPartialText,
      onLiveUsage,
      onWriteSummary,
      onGitBefore,
      onCheckpoint,
      onFanout,
      onSteering,
      onChildSpawn,
    }).then(
      (delegation) => {
        const tagged: Delegation = {
          ...delegation,
          runId,
          ...(record.attempt !== undefined ? { attempt: record.attempt } : {}),
          ...(record.priorAttemptRunId ? { priorAttemptRunId: record.priorAttemptRunId } : {}),
          ...(record.resumedFromRunId ? { resumedFromRunId: record.resumedFromRunId } : {}),
        };
        // shutdown() already persisted a terminal state; never overwrite it (RUN-2).
        if (isTerminalState(record.state)) {
          this.live.delete(runId);
          return tagged;
        }
        const allFanoutFailed =
          record.fanout !== undefined &&
          record.fanout.total > 0 &&
          record.fanout.answered === 0 &&
          !tagged.timedOut;
        record.state = tagged.timedOut ? "timed_out" : allFanoutFailed ? "failed" : "completed";
        if (allFanoutFailed) {
          record.error ??= `All ${record.fanout!.total} fan-out leg(s) failed.`;
        }
        record.finishedAt = this.now();
        if (!tagged.output && tagged.timedOut && record.partialOutput) {
          const cap = this.maxOutputChars;
          const fallback =
            cap !== undefined && record.partialOutput.length > cap
              ? record.partialOutput.slice(0, cap)
              : record.partialOutput;
          tagged.output = fallback;
        }
        record.output = tagged.output;
        delete record.partialOutput;
        delete record.liveUsage;
        delete record.liveSteps;
        delete record.childPid;
        delete record.childPgid;
        delete record.childLogPath;
        if (tagged.model && tagged.model !== record.model) delete record.effort;
        if (tagged.model) record.model = tagged.model;
        if (tagged.effort) record.effort = tagged.effort;
        if (tagged.sessionId) record.sessionId = tagged.sessionId;
        record.timedOut = tagged.timedOut;
        if (tagged.finishedReason) record.finishedReason = tagged.finishedReason;
        if (tagged.attempts.length) record.attempts = tagged.attempts;
        if (tagged.note) record.note = tagged.note;
        record.usage = tagged.usage;
        record.usageKnown = tagged.usageKnown;
        record.numTurns = tagged.numTurns;
        record.warm = tagged.warm;
        record.redactions = tagged.redactions;
        if (tagged.truncatedFrom !== undefined) record.truncatedFrom = tagged.truncatedFrom;
        if (tagged.deniedActions.length) record.deniedActions = tagged.deniedActions;
        if (tagged.seatbeltDenials?.length) record.seatbeltDenials = tagged.seatbeltDenials;
        if (tagged.structuredOutput !== undefined)
          record.structuredOutput = tagged.structuredOutput;
        if (tagged.readOnly) record.readOnly = tagged.readOnly;
        if (tagged.wroteInReadOnlyMode !== undefined) {
          record.wroteInReadOnlyMode = tagged.wroteInReadOnlyMode;
        }
        if (tagged.writeSummary) record.writeSummary = tagged.writeSummary;
        if (tagged.continuation) record.continuation = tagged.continuation;
        if (tagged.steering) record.steering = tagged.steering;
        if (tagged.promptFile) record.promptFile = tagged.promptFile;
        if (tagged.promptSha256) record.promptSha256 = tagged.promptSha256;
        if (tagged.outputPath) record.outputPath = tagged.outputPath;
        if (tagged.outputBytes !== undefined) record.outputBytes = tagged.outputBytes;
        if (tagged.outputError) record.outputError = tagged.outputError;
        this.persist(record);
        this.live.delete(runId);
        this.events?.checkRunBudgets({
          runId,
          tool: record.tool,
          model: record.model,
          tokens: record.usage?.totalTokens,
          cacheReadTokens: record.usage?.cacheReadTokens,
          maxTokens: record.maxTokens,
          maxCacheReadTokens: record.maxCacheReadTokens,
        });
        this.events?.emit({
          kind: "run_settled",
          runId,
          state: record.state,
          tool: record.tool,
          ...(record.model ? { model: record.model } : {}),
          ...(record.usage?.totalTokens ? { tokens: record.usage.totalTokens } : {}),
          ...(record.usage?.cacheReadTokens
            ? { cacheReadTokens: record.usage.cacheReadTokens }
            : {}),
          ...(record.finishedReason ? { reason: record.finishedReason } : {}),
        });
        this.events?.clearRun(runId);
        return tagged;
      },
      (err: unknown) => {
        const settled = applyFailureToRecord({
          record,
          err,
          signal: controller.signal,
          now: this.now(),
          redactOutput: this.redactOutput,
        });
        if (settled.dirty) this.persist(record);
        this.live.delete(runId);
        if (!settled.alreadyTerminal) {
          this.events?.checkRunBudgets({
            runId,
            tool: record.tool,
            model: record.model,
            tokens: record.usage?.totalTokens,
            cacheReadTokens: record.usage?.cacheReadTokens,
            maxTokens: record.maxTokens,
            maxCacheReadTokens: record.maxCacheReadTokens,
          });
          if (record.finishedReason === "idle_stall") {
            this.events?.emit({
              kind: "run_stalled",
              runId,
              state: record.state,
              tool: record.tool,
              ...(record.model ? { model: record.model } : {}),
              reason: "idle_stall",
              ...(record.error ? { summary: record.error } : {}),
            });
          }
          this.events?.emit({
            kind: record.state === "paused" ? "run_paused" : "run_settled",
            runId,
            state: record.state,
            tool: record.tool,
            ...(record.model ? { model: record.model } : {}),
            ...(record.usage?.totalTokens ? { tokens: record.usage.totalTokens } : {}),
            ...(record.usage?.cacheReadTokens
              ? { cacheReadTokens: record.usage.cacheReadTokens }
              : {}),
            ...(record.failureKind || record.finishedReason
              ? { reason: record.failureKind ?? record.finishedReason }
              : {}),
            ...(record.error ? { summary: record.error } : {}),
          });
        }
        this.events?.clearRun(runId);
        throw Object.assign(
          settled.error,
          settled.alreadyTerminal ? { runId } : { runId, runState: record.state },
        );
      },
    );

    // Prevent unhandled rejection when a detached/background run fails before anyone calls get_run.
    promise.catch(() => {});

    handle = {
      runId,
      controller,
      promise,
      record,
      ...(meta.client ? { client: meta.client } : {}),
      ...(meta.workId ? { workId: meta.workId } : {}),
    };
    this.live.set(runId, handle);
    return handle;
  }

  /** Wait up to `waitSec` seconds for a live run; returns the latest snapshot if still active. */
  async waitFor(
    runId: string,
    waitSec: number,
    signal?: AbortSignal,
  ): Promise<{ done: true; record: RunRecord } | { done: false; record: RunRecord }> {
    const live = this.live.get(runId);
    if (!live) {
      const saved = this.get(runId);
      if (!saved) throw new InvalidRequestError(`Unknown run_id "${runId}".`);
      if (isTerminalState(saved.state) || waitSec <= 0) {
        return { done: isTerminalState(saved.state), record: saved };
      }
      return this.waitForSaved(runId, saved, waitSec, signal);
    }
    if (waitSec <= 0) {
      return { done: false, record: { ...live.record } };
    }
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        live.promise.then(
          () => {},
          () => {},
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitSec * 1000);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolve();
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }
    const latest = this.get(runId) ?? { ...live.record };
    return { done: isTerminalState(latest.state), record: latest };
  }

  /**
   * Another server sharing the run store runs it: reread the store until it
   * settles, the wait ends or the caller cancels. A dead owner's record heals
   * to interrupted on read, so this cannot outlive the run.
   */
  private async waitForSaved(
    runId: string,
    saved: RunRecord,
    waitSec: number,
    signal?: AbortSignal,
  ): Promise<{ done: boolean; record: RunRecord }> {
    const deadline = Date.now() + waitSec * 1000;
    let latest = saved;
    while (!isTerminalState(latest.state) && Date.now() < deadline && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, Math.min(this.pollMs, deadline - Date.now()));
        function done() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
      });
      latest = this.get(runId) ?? latest;
    }
    return { done: isTerminalState(latest.state), record: latest };
  }

  /**
   * Wait up to `waitSec` seconds until ANY run in `rawRunIds` reaches a terminal
   * state. Validates every ID up front and returns fresh snapshots for all runs.
   */
  async waitForAny(
    rawRunIds: readonly string[],
    waitSec: number,
    signal?: AbortSignal,
  ): Promise<{ done: boolean; settledIds: string[]; records: RunRecord[] }> {
    const ids = [...new Set(rawRunIds)];
    if (ids.length === 0) {
      throw new InvalidRequestError("run_ids must contain at least one run_id.");
    }
    const initialRecords = ids.map((id) => {
      const rec = this.get(id);
      if (!rec) throw new InvalidRequestError(`Unknown run_id "${id}".`);
      return rec;
    });
    const lastKnown = new Map<string, RunRecord>(initialRecords.map((r) => [r.runId, r]));
    let settledIds = inFinishOrder(initialRecords);
    if (settledIds.length > 0 || waitSec <= 0 || signal?.aborted) {
      return { done: settledIds.length > 0, settledIds, records: initialRecords };
    }

    const liveHandles = new Map<string, LiveRunHandle>();
    const livePromises: Promise<void>[] = [];
    const foreignIds: string[] = [];
    for (const id of ids) {
      const handle = this.live.get(id);
      if (handle) {
        liveHandles.set(id, handle);
        livePromises.push(
          handle.promise.then(
            () => {},
            () => {},
          ),
        );
      } else {
        foreignIds.push(id);
      }
    }

    let timer: NodeJS.Timeout | undefined;
    let pollTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    let stopForeignPoll = false;

    const foreignPoll = foreignIds.length
      ? new Promise<void>((resolve) => {
          const tick = () => {
            if (stopForeignPoll || signal?.aborted) {
              resolve();
              return;
            }
            for (const id of foreignIds) {
              const rec = this.get(id);
              if (rec) {
                lastKnown.set(id, rec);
                if (isTerminalState(rec.state)) {
                  resolve();
                  return;
                }
              }
            }
            pollTimer = setTimeout(tick, this.pollMs);
            pollTimer.unref?.();
          };
          pollTimer = setTimeout(tick, this.pollMs);
          pollTimer.unref?.();
        })
      : undefined;

    try {
      await Promise.race([
        ...livePromises,
        ...(foreignPoll ? [foreignPoll] : []),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, waitSec * 1000);
          timer.unref?.();
          if (signal) {
            onAbort = () => resolve();
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", onAbort, { once: true });
          }
        }),
      ]);
    } finally {
      stopForeignPoll = true;
      if (timer) clearTimeout(timer);
      if (pollTimer) clearTimeout(pollTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    }

    const records = ids.map((id) => {
      const live = liveHandles.get(id);
      return this.get(id) ?? (live ? { ...live.record } : undefined) ?? lastKnown.get(id)!;
    });
    settledIds = inFinishOrder(records);
    return { done: settledIds.length > 0, settledIds, records };
  }

  liveHandle(runId: string): LiveRunHandle | undefined {
    return this.live.get(runId);
  }

  /** Records a live run's steer log (a steer was just queued). */
  noteSteering(runId: string, log: SteerRecord[]): void {
    const live = this.live.get(runId);
    if (!live || isTerminalState(live.record.state)) return;
    live.record.steering = log;
    this.persist(live.record);
  }

  get(runId: string): RunRecord | null {
    if (!isValidRunId(runId)) return null;
    const live = this.live.get(runId);
    if (live) return { ...live.record };
    const unsaved = this.unsavedFallback.get(runId);
    if (unsaved) return { ...unsaved };
    return this.store.get(runId);
  }

  active(): { running: RunRecord[]; queued: RunRecord[] } {
    const running: RunRecord[] = [];
    const queued: RunRecord[] = [];
    for (const h of this.live.values()) {
      if (h.record.state === "running") running.push({ ...h.record });
      else if (h.record.state === "queued") queued.push({ ...h.record });
    }
    running.sort((a, b) => (a.startedAt ?? a.enqueuedAt) - (b.startedAt ?? b.enqueuedAt));
    queued.sort((a, b) => a.enqueuedAt - b.enqueuedAt);
    return { running, queued };
  }

  list(
    opts: { state?: string; limit?: number; cwd?: string; failureKind?: FailureKind } = {},
  ): RunRecord[] {
    const limit = opts.limit ?? 30;
    const merged = new Map<string, RunRecord>();
    for (const r of this.store.list(Number.MAX_SAFE_INTEGER)) merged.set(r.runId, r);
    for (const r of this.unsavedFallback.values()) merged.set(r.runId, { ...r });
    for (const h of this.live.values()) merged.set(h.runId, { ...h.record });
    let rows = [...merged.values()].sort((a, b) => b.enqueuedAt - a.enqueuedAt);
    if (opts.state && opts.state !== "all") {
      if (opts.state === "active") rows = rows.filter((r) => !isTerminalState(r.state));
      else if (opts.state === "recovery")
        rows = rows.filter((r) => isTerminalState(r.state) && r.state !== "completed");
      else rows = rows.filter((r) => r.state === opts.state);
    }
    if (opts.failureKind) {
      rows = rows.filter((r) => r.failureKind === opts.failureKind);
    }
    if (opts.cwd) {
      const targetCwd = normalizeCwdKey(opts.cwd);
      rows = rows.filter((r) => normalizeCwdKey(r.cwd) === targetCwd);
    }
    return rows.slice(0, Math.max(1, limit));
  }

  findModelBySession(sessionId: string): string | undefined {
    for (const h of this.live.values()) {
      const model = modelOfSession(h.record, sessionId);
      if (model) return model;
    }
    for (const rec of this.unsavedFallback.values()) {
      const model = modelOfSession(rec, sessionId);
      if (model) return model;
    }
    return this.store.findModelBySession(sessionId);
  }

  /** Marks a prior terminal run as resumed by `newRunId` so bulk recovery stays idempotent (`AG-22`). */
  markResumed(priorRunId: string, newRunId: string): void {
    const rec = this.get(priorRunId);
    if (!rec || !isTerminalState(rec.state)) return;
    if (rec.resumedByRunId === newRunId) return;
    this.persist({ ...rec, resumedByRunId: newRunId });
  }

  /**
   * Deterministically cancels, pauses, or dequeues one run, or all queued or all
   * active runs of `client` (of every session when none is given).
   */
  cancel(opts: {
    runId?: string;
    allQueued?: boolean;
    all?: boolean;
    pause?: boolean;
    client?: ClientSession;
  }): Promise<CancelResult> {
    return cancelRuns(this.live, (id) => this.get(id), opts);
  }

  /** Marks all live runs interrupted/cancelled on server shutdown. */
  shutdown(): void {
    for (const handle of this.live.values()) {
      handle.controller.abort(new Error("antigravity-mcp server shutting down."));
      if (!isTerminalState(handle.record.state)) {
        handle.record.state = "cancelled";
        handle.record.finishedAt = this.now();
        handle.record.error = "Cancelled on server shutdown.";
        const steering = dropPendingSteers(handle.record.steering, "the server shut down");
        if (steering) handle.record.steering = steering;
        // The legs die with this process too: a cancelled parent lists no live leg.
        if (handle.record.fanout) {
          handle.record.fanout = settleLegs(handle.record.fanout, "Cancelled on server shutdown.");
        }
        this.persist(handle.record);
        this.events?.emit({
          kind: "run_settled",
          runId: handle.runId,
          state: handle.record.state,
          tool: handle.record.tool,
          ...(handle.record.model ? { model: handle.record.model } : {}),
          reason: "server_shutdown",
        });
        this.events?.clearRun(handle.runId);
      }
    }
    this.live.clear();
  }
}
