import type { SteerRecord } from "./steering.js";
import type { AgyUsage } from "./envelope.js";
import { redact, redactDeep } from "./egress.js";
import { sanitizeRunTitle } from "./live-runs.js";
import { AgyFailure, InvalidRequestError, type FailureKind } from "./failure.js";
import type { Lane, Priority } from "./concurrency.js";
import { NotRepeatedError, type Delegation } from "./delegation-types.js";
import { currentProcessStartToken } from "./process-identity.js";
import { QuotaError } from "./quota.js";
import {
  computeRunFingerprint,
  DuplicateRunError,
  normalizeCwdKey,
  resolveDuplicate,
  type DuplicateCheckResult,
} from "./run-idempotency.js";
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
  type RunState,
  type RunStore,
  type SeatbeltDenial,
  type WriteSummary,
} from "./run-store.js";
export { computeRunFingerprint, DuplicateRunError, normalizeCwdKey };

/** Maximum unsaved terminal records kept in memory when the disk run store fails. */
const MAX_UNSAVED_FALLBACK = 50;

/** Maximum tail characters kept for streaming `partialOutput` in memory, on disk, and in `get_run`. */
export const MAX_PARTIAL_OUTPUT_CHARS = 16_000;

/** Redacts before slicing so a credential straddling the tail boundary never leaks. */
export function clipPartialOutput(
  text: string,
  redactOutput: boolean,
  maxChars = MAX_PARTIAL_OUTPUT_CHARS,
): string {
  const safe = redactOutput ? redact(text).text : text;
  return safe.length > maxChars ? safe.slice(-maxChars) : safe;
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
  sessionId?: string;
  idempotencyKey?: string;
  attempt?: number;
  priorAttemptRunId?: string;
  fingerprint?: string;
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
}

export interface LiveRunHandle {
  readonly runId: string;
  readonly controller: AbortController;
  readonly promise: Promise<Delegation>;
  record: RunRecord;
  deduplicated?: boolean;
  onRunning?: (model?: string) => void;
}

export interface CancelResult {
  cancelled: {
    runId: string;
    previousState: RunState;
    sessionId?: string;
    hadSideEffects: boolean;
    /** Collected diff/git summary when a running write turn settled before cancel returned (`AG-23`). */
    writeSummary?: WriteSummary;
    outputPath?: string;
  }[];
  alreadyFinished: { runId: string; state: RunState }[];
  /** Queued or running in another bridge process: this one cannot stop it. */
  otherProcess: { runId: string; state: RunState; pid: number }[];
  notFound: string[];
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
  ) {}

  private scrubText(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    return this.redactOutput ? redact(text).text : text;
  }

  private persist(rec: RunRecord): void {
    const safeTitle = sanitizeRunTitle(rec.title, this.redactOutput);
    const safe: RunRecord = {
      ...rec,
      ...(rec.title !== undefined ? { title: safeTitle } : {}),
      ...(rec.output !== undefined ? { output: this.scrubText(rec.output) } : {}),
      ...(rec.partialOutput !== undefined
        ? { partialOutput: this.scrubText(rec.partialOutput) }
        : {}),
      ...(rec.error !== undefined ? { error: this.scrubText(rec.error) } : {}),
      ...(rec.outputError !== undefined ? { outputError: this.scrubText(rec.outputError) } : {}),
      ...(rec.writeSummary &&
      this.redactOutput &&
      (rec.writeSummary.git || rec.writeSummary.seatbeltDenials?.length)
        ? {
            writeSummary: {
              ...rec.writeSummary,
              ...(rec.writeSummary.git
                ? {
                    git: {
                      ...rec.writeSummary.git,
                      ...(rec.writeSummary.git.commits
                        ? {
                            commits: rec.writeSummary.git.commits.map((c) => ({
                              sha: c.sha,
                              subject: this.scrubText(c.subject)!,
                            })),
                          }
                        : {}),
                      ...(rec.writeSummary.git.diffStat !== undefined
                        ? { diffStat: this.scrubText(rec.writeSummary.git.diffStat)! }
                        : {}),
                      ...(rec.writeSummary.git.porcelain
                        ? {
                            porcelain: rec.writeSummary.git.porcelain.map((l) =>
                              this.scrubText(l)!,
                            ),
                          }
                        : {}),
                    },
                  }
                : {}),
              ...(rec.writeSummary.seatbeltDenials?.length
                ? {
                    seatbeltDenials: rec.writeSummary.seatbeltDenials.map((d) => ({
                      ...d,
                      path: this.scrubText(d.path)!,
                    })),
                  }
                : {}),
            },
          }
        : {}),
      ...(rec.seatbeltDenials?.length && this.redactOutput
        ? {
            seatbeltDenials: rec.seatbeltDenials.map((d) => ({
              ...d,
              path: this.scrubText(d.path)!,
            })),
          }
        : {}),
      ...(rec.structuredOutput !== undefined && this.redactOutput
        ? { structuredOutput: redactDeep(rec.structuredOutput).value }
        : {}),
      // A leg's provider error is scrubbed in its own record; the parent's copy
      // in the fan-out summary must be scrubbed too before it reaches disk.
      ...(rec.fanout
        ? {
            fanout: {
              ...rec.fanout,
              legs: rec.fanout.legs.map((leg) =>
                leg.error !== undefined ? { ...leg, error: this.scrubText(leg.error)! } : leg,
              ),
            },
          }
        : {}),
    };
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
    lane: Lane;
    allowDuplicate?: boolean;
    /** Replay only a delegate_many parent (true) or only a single delegation (default). */
    fanoutParent?: boolean;
  }): DuplicateCheckResult<LiveRunHandle> {
    return resolveDuplicate({
      ...opts,
      live: this.live.values(),
      unsaved: this.unsavedFallback.values(),
      findSaved: (key, role) => this.store.findByIdempotencyKey(key, role),
    });
  }

  /** Registers a new run, launches `execute` asynchronously, and tracks its lifecycle. */
  start(
    meta: ManagedRunMeta,
    execute: (ctx: {
      runId: string;
      signal: AbortSignal;
      markRunning: (model?: string) => void;
      onSessionId: (sessionId: string) => void;
      onPartialText: (text: string) => void;
      onLiveUsage: (usage: AgyUsage | undefined, steps: number) => void;
      onWriteSummary: (summary: WriteSummary) => void;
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
      enqueuedAt: this.now(),
    };
    this.persist(record);

    let lastPartialSave = 0;
    let handle: LiveRunHandle | undefined;

    const markRunning = (model?: string) => {
      if (isTerminalState(record.state)) return;
      record.state = "running";
      record.startedAt ??= this.now();
      if (model) record.model = model;
      this.persist(record);
      handle?.onRunning?.(model);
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
      if (isTerminalState(record.state) && (record.state !== "cancelled" || record.writeSummary)) {
        return;
      }
      record.writeSummary = summary;
      this.persist(record);
    };
    // Live spend while the run streams (`AG-19`); persisted with the same
    // throttle as partial text, and replaced by the final usage at the end.
    let lastUsageSave = 0;
    const onLiveUsage = (usage: AgyUsage | undefined, steps: number) => {
      if (isTerminalState(record.state)) return;
      if (usage !== undefined) record.liveUsage = { ...usage };
      if (steps > 0) record.liveSteps = steps;
      const t = this.now();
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
      onSessionId,
      onPartialText,
      onLiveUsage,
      onWriteSummary,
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
        if (tagged.model) record.model = tagged.model;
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
        return tagged;
      },
      (err: unknown) => {
        const e = err as Error & {
          cause?: Error & Record<string, unknown>;
          conversationId?: string;
          partialOutput?: string;
          finishedReason?: string;
          usage?: RunRecord["usage"];
          usageKnown?: boolean;
          numTurns?: number;
          deniedActions?: RunRecord["deniedActions"];
          seatbeltDenials?: SeatbeltDenial[];
          structuredOutput?: unknown;
          writeSummary?: WriteSummary;
          outputPath?: string;
          outputBytes?: number;
          outputError?: string;
        };
        // The partial report written to output_path belongs on the record
        // whichever way the run ended, a shutdown that settled it first included.
        const applyOutputFile = () => {
          if (typeof e.outputPath === "string") record.outputPath = e.outputPath;
          if (typeof e.outputBytes === "number") record.outputBytes = e.outputBytes;
          if (typeof e.outputError === "string") record.outputError = e.outputError;
        };
        if (isTerminalState(record.state)) {
          let dirty = false;
          if (e.outputPath || e.outputError) {
            applyOutputFile();
            dirty = true;
          }
          if (e.writeSummary && !record.writeSummary) {
            record.writeSummary = e.writeSummary;
            dirty = true;
          }
          if (e.seatbeltDenials?.length && !record.seatbeltDenials) {
            record.seatbeltDenials = e.seatbeltDenials;
            dirty = true;
          }
          if (dirty) this.persist(record);
          this.live.delete(runId);
          throw Object.assign(e, { runId });
        }
        const cause = (e.cause ?? e) as Record<string, unknown>;
        const wasCancelled =
          controller.signal.aborted ||
          e.name === "AbortError" ||
          /cancelled by client/i.test(e.message ?? "");
        record.state = wasCancelled ? "cancelled" : "failed";
        record.finishedAt = this.now();
        record.error = e.message || String(err);
        delete record.childPid;
        delete record.childPgid;
        delete record.childLogPath;
        const typedCause = e instanceof NotRepeatedError ? e.cause : e;
        const failureKind: FailureKind | undefined =
          typedCause instanceof QuotaError
            ? "quota"
            : typedCause instanceof AgyFailure
              ? typedCause.kind
              : undefined;
        if (failureKind) record.failureKind = failureKind;
        if (e instanceof NotRepeatedError) record.replayRefused = true;
        if (typeof cause.conversationId === "string" && cause.conversationId) {
          record.sessionId = cause.conversationId;
        } else if (e.conversationId) {
          record.sessionId = e.conversationId;
        }
        if (typeof cause.partialOutput === "string" && cause.partialOutput) {
          record.partialOutput = clipPartialOutput(cause.partialOutput, this.redactOutput);
        } else if (e.partialOutput) {
          record.partialOutput = clipPartialOutput(e.partialOutput, this.redactOutput);
        }
        if (typeof cause.finishedReason === "string") {
          record.finishedReason = cause.finishedReason;
        } else if (e.finishedReason) {
          record.finishedReason = e.finishedReason;
        } else if (record.state === "failed" && record.startedAt === undefined) {
          // Pre-start failures (queue wait timeout, queue full, lock/budget refusal) never spawned agy.
          record.finishedReason = "not_started";
        }
        if (cause.usage && typeof cause.usage === "object") {
          record.usage = cause.usage as RunRecord["usage"];
        } else if (e.usage) {
          record.usage = e.usage;
        } else if (record.liveUsage) {
          // The last streamed counters: a lower bound, never the whole spend.
          record.usage = record.liveUsage;
          record.usageKnown = false;
        }
        delete record.liveUsage;
        delete record.liveSteps;
        if (typeof cause.usageKnown === "boolean") record.usageKnown = cause.usageKnown;
        else if (typeof e.usageKnown === "boolean") record.usageKnown = e.usageKnown;
        if (typeof cause.numTurns === "number") record.numTurns = cause.numTurns;
        else if (typeof e.numTurns === "number") record.numTurns = e.numTurns;
        if (Array.isArray(cause.deniedActions) && cause.deniedActions.length) {
          record.deniedActions = cause.deniedActions as RunRecord["deniedActions"];
        } else if (Array.isArray(e.deniedActions) && e.deniedActions.length) {
          record.deniedActions = e.deniedActions;
        }
        if (cause.structuredOutput !== undefined) {
          record.structuredOutput = cause.structuredOutput;
        } else if (e.structuredOutput !== undefined) {
          record.structuredOutput = e.structuredOutput;
        }
        if (e.writeSummary) record.writeSummary = e.writeSummary;
        if (e.seatbeltDenials?.length) record.seatbeltDenials = e.seatbeltDenials;
        applyOutputFile();
        this.persist(record);
        this.live.delete(runId);
        throw Object.assign(e, { runId });
      },
    );

    // Prevent unhandled rejection when a detached/background run fails before anyone calls get_run.
    promise.catch(() => {});

    handle = { runId, controller, promise, record };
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
    let settledIds = initialRecords.filter((r) => isTerminalState(r.state)).map((r) => r.runId);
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
    settledIds = records.filter((r) => isTerminalState(r.state)).map((r) => r.runId);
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
      if (h.record.sessionId === sessionId && h.record.model) return h.record.model;
    }
    for (const rec of this.unsavedFallback.values()) {
      if (rec.sessionId === sessionId && rec.model) return rec.model;
    }
    return this.store.findModelBySession(sessionId);
  }

  /** Deterministically cancels/dequeues one run, all queued runs, or all active runs. */
  async cancel(opts: {
    runId?: string;
    allQueued?: boolean;
    all?: boolean;
  }): Promise<CancelResult> {
    const result: CancelResult = {
      cancelled: [],
      alreadyFinished: [],
      otherProcess: [],
      notFound: [],
    };
    const targets: LiveRunHandle[] = [];

    if (opts.runId) {
      const live = this.live.get(opts.runId);
      if (live) {
        targets.push(live);
      } else {
        const saved = this.store.get(opts.runId);
        if (!saved) result.notFound.push(opts.runId);
        else if (!isTerminalState(saved.state)) {
          // The store heals a dead owner's run to interrupted, so this one's owner is alive.
          result.otherProcess.push({ runId: saved.runId, state: saved.state, pid: saved.pid });
        } else result.alreadyFinished.push({ runId: saved.runId, state: saved.state });
      }
    } else if (opts.all) {
      targets.push(...this.live.values());
    } else if (opts.allQueued) {
      for (const h of this.live.values()) {
        if (h.record.state === "queued") targets.push(h);
      }
    }

    const activeTargets: { handle: LiveRunHandle; prev: RunState }[] = [];
    for (const handle of targets) {
      const prev = handle.record.state;
      if (isTerminalState(prev)) {
        result.alreadyFinished.push({ runId: handle.runId, state: prev });
        continue;
      }
      activeTargets.push({ handle, prev });
    }
    // Abort queued runs BEFORE running runs, synchronously before any await, so
    // releasing a running slot can never dequeue and spawn a queued target.
    activeTargets.sort((a, b) => (a.prev === "queued" ? 0 : 1) - (b.prev === "queued" ? 0 : 1));
    for (const { handle } of activeTargets) {
      handle.controller.abort(new Error(`Run ${handle.runId} cancelled via cancel_run.`));
    }
    // Wait in parallel so dequeue / kill settles and persists final state & partial output.
    await Promise.all(
      activeTargets.map(({ handle }) => {
        let timer: NodeJS.Timeout | undefined;
        return Promise.race([
          handle.promise.then(
            () => {},
            () => {},
          ),
          new Promise<void>((r) => {
            timer = setTimeout(r, 3_000);
            timer.unref?.();
          }),
        ]).finally(() => {
          if (timer) clearTimeout(timer);
        });
      }),
    );
    for (const { handle, prev } of activeTargets) {
      const latest = this.get(handle.runId) ?? handle.record;
      result.cancelled.push({
        runId: handle.runId,
        previousState: prev,
        ...(latest.sessionId ? { sessionId: latest.sessionId } : {}),
        hadSideEffects: prev === "running" && handle.record.lane === "write",
        ...(latest.writeSummary ? { writeSummary: latest.writeSummary } : {}),
        ...(latest.outputPath ? { outputPath: latest.outputPath } : {}),
      });
    }
    return result;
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
      }
    }
    this.live.clear();
  }
}
