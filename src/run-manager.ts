import { createHash } from "node:crypto";
import { redact, redactDeep } from "./egress.js";
import { InvalidRequestError } from "./failure.js";
import type { Lane, Priority } from "./concurrency.js";
import type { Delegation } from "./delegation-types.js";
import {
  isTerminalState,
  isValidRunId,
  makeRunId,
  MemoryRunStore,
  type RunRecord,
  type RunState,
  type RunStore,
  type WriteSummary,
} from "./run-store.js";

export class DuplicateRunError extends InvalidRequestError {
  constructor(readonly existing: RunRecord) {
    const ageSec = Math.max(0, Math.round((Date.now() - existing.enqueuedAt) / 1000));
    super(
      `Duplicate write run already ${existing.state}: ${existing.runId} ` +
        `(tool: ${existing.tool}, cwd: ${existing.cwd}, elapsed: ${ageSec}s` +
        `${existing.sessionId ? `, session: ${existing.sessionId}` : ""}). ` +
        `Use \`get_run\` with run_id="${existing.runId}" to inspect/wait for it, ` +
        `\`cancel_run\` to stop it, or pass \`allow_duplicate: true\` to intentionally dispatch a second copy.`,
    );
    this.name = "DuplicateRunError";
  }
}

export interface ManagedRunMeta {
  tool: string;
  lane: Lane;
  priority: Priority;
  cwd: string;
  dirs?: string[];
  model?: string;
  effort?: string;
  sessionId?: string;
  idempotencyKey?: string;
  fingerprint?: string;
  timeoutSec: number;
  maxTokens?: number;
  writableDirs?: string[];
  briefPrecedence?: boolean;
}

export interface LiveRunHandle {
  readonly runId: string;
  readonly controller: AbortController;
  readonly promise: Promise<Delegation>;
  record: RunRecord;
  deduplicated?: boolean;
}

export interface CancelResult {
  cancelled: {
    runId: string;
    previousState: RunState;
    sessionId?: string;
    hadSideEffects: boolean;
  }[];
  alreadyFinished: { runId: string; state: RunState }[];
  notFound: string[];
}

export function computeRunFingerprint(parts: {
  tool: string;
  cwd: string;
  lane: Lane;
  prompt: string;
  conversationId?: string;
  writePaths?: string[];
}): string {
  const hash = createHash("sha256");
  hash.update(parts.tool).update("\0");
  hash.update(parts.cwd).update("\0");
  hash.update(parts.lane).update("\0");
  hash.update(parts.conversationId ?? "").update("\0");
  hash.update((parts.writePaths ?? []).slice().sort().join(",")).update("\0");
  hash.update(parts.prompt);
  return hash.digest("hex").slice(0, 24);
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

  constructor(
    private readonly store: RunStore = new MemoryRunStore(),
    private readonly redactOutput = true,
    private readonly now: () => number = Date.now,
  ) {}

  private scrubText(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    return this.redactOutput ? redact(text).text : text;
  }

  private persist(rec: RunRecord): void {
    const safe: RunRecord = {
      ...rec,
      ...(rec.output !== undefined ? { output: this.scrubText(rec.output) } : {}),
      ...(rec.partialOutput !== undefined
        ? { partialOutput: this.scrubText(rec.partialOutput) }
        : {}),
      ...(rec.error !== undefined ? { error: this.scrubText(rec.error) } : {}),
      ...(rec.structuredOutput !== undefined && this.redactOutput
        ? { structuredOutput: redactDeep(rec.structuredOutput).value }
        : {}),
    };
    this.store.save(safe);
  }

  /**
   * Checks idempotency key and active-write duplicate fingerprint before
   * creating a new run. Returns an existing live/persisted match for
   * idempotency reuse, or throws `DuplicateRunError` for accidental double writes.
   */
  checkDuplicate(opts: {
    idempotencyKey?: string;
    fingerprint?: string;
    lane: Lane;
    allowDuplicate?: boolean;
  }):
    | { kind: "reuse-live"; handle: LiveRunHandle }
    | { kind: "reuse-saved"; record: RunRecord }
    | null {
    if (opts.idempotencyKey) {
      for (const h of this.live.values()) {
        if (h.record.idempotencyKey === opts.idempotencyKey && h.record.state !== "cancelled") {
          return { kind: "reuse-live", handle: h };
        }
      }
      const saved = this.store.findByIdempotencyKey(opts.idempotencyKey);
      if (saved) return { kind: "reuse-saved", record: saved };
    }
    if (opts.lane === "write" && opts.fingerprint && !opts.allowDuplicate) {
      for (const h of this.live.values()) {
        if (!isTerminalState(h.record.state) && h.record.fingerprint === opts.fingerprint) {
          throw new DuplicateRunError(h.record);
        }
      }
    }
    return null;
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
      onWriteSummary: (summary: WriteSummary) => void;
    }) => Promise<Delegation>,
  ): LiveRunHandle {
    const runId = makeRunId(this.now());
    const controller = new AbortController();
    const record: RunRecord = {
      runId,
      pid: process.pid,
      state: "queued",
      tool: meta.tool,
      lane: meta.lane,
      priority: meta.priority,
      cwd: meta.cwd,
      ...(meta.dirs?.length ? { dirs: meta.dirs } : {}),
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta.idempotencyKey ? { idempotencyKey: meta.idempotencyKey } : {}),
      ...(meta.fingerprint ? { fingerprint: meta.fingerprint } : {}),
      timeoutSec: meta.timeoutSec,
      ...(meta.maxTokens ? { maxTokens: meta.maxTokens } : {}),
      ...(meta.writableDirs?.length ? { writableDirs: meta.writableDirs } : {}),
      ...(meta.briefPrecedence ? { briefPrecedence: true } : {}),
      enqueuedAt: this.now(),
    };
    this.persist(record);

    let lastPartialSave = 0;

    const markRunning = (model?: string) => {
      if (isTerminalState(record.state)) return;
      record.state = "running";
      record.startedAt ??= this.now();
      if (model) record.model = model;
      this.persist(record);
    };
    const onSessionId = (sessionId: string) => {
      if (!sessionId || record.sessionId === sessionId) return;
      record.sessionId = sessionId;
      this.persist(record);
    };
    const onPartialText = (text: string) => {
      record.partialOutput = text;
      const t = this.now();
      if (t - lastPartialSave >= 5_000) {
        lastPartialSave = t;
        this.persist(record);
      }
    };
    const onWriteSummary = (summary: WriteSummary) => {
      record.writeSummary = summary;
      this.persist(record);
    };

    const promise = execute({
      runId,
      signal: controller.signal,
      markRunning,
      onSessionId,
      onPartialText,
      onWriteSummary,
    }).then(
      (delegation) => {
        const tagged: Delegation = { ...delegation, runId };
        record.state = tagged.timedOut ? "timed_out" : "completed";
        record.finishedAt = this.now();
        record.output = tagged.output;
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
        if (tagged.structuredOutput !== undefined)
          record.structuredOutput = tagged.structuredOutput;
        if (tagged.readOnly) record.readOnly = tagged.readOnly;
        if (tagged.wroteInReadOnlyMode !== undefined) {
          record.wroteInReadOnlyMode = tagged.wroteInReadOnlyMode;
        }
        if (tagged.writeSummary) record.writeSummary = tagged.writeSummary;
        if (tagged.continuation) record.continuation = tagged.continuation;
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
          writeSummary?: WriteSummary;
        };
        const cause = (e.cause ?? e) as Record<string, unknown>;
        const wasCancelled =
          controller.signal.aborted ||
          e.name === "AbortError" ||
          /cancelled by client/i.test(e.message ?? "");
        record.state = wasCancelled ? "cancelled" : "failed";
        record.finishedAt = this.now();
        record.error = e.message || String(err);
        if (typeof cause.conversationId === "string" && cause.conversationId) {
          record.sessionId = cause.conversationId;
        } else if (e.conversationId) {
          record.sessionId = e.conversationId;
        }
        if (typeof cause.partialOutput === "string" && cause.partialOutput) {
          record.partialOutput = cause.partialOutput;
        } else if (e.partialOutput) {
          record.partialOutput = e.partialOutput;
        }
        if (typeof cause.finishedReason === "string") {
          record.finishedReason = cause.finishedReason;
        } else if (e.finishedReason) {
          record.finishedReason = e.finishedReason;
        }
        if (cause.usage && typeof cause.usage === "object") {
          record.usage = cause.usage as RunRecord["usage"];
        } else if (e.usage) {
          record.usage = e.usage;
        }
        if (typeof cause.usageKnown === "boolean") record.usageKnown = cause.usageKnown;
        else if (typeof e.usageKnown === "boolean") record.usageKnown = e.usageKnown;
        if (e.writeSummary) record.writeSummary = e.writeSummary;
        this.persist(record);
        this.live.delete(runId);
        throw Object.assign(e, { runId });
      },
    );

    // Prevent unhandled rejection when a detached/background run fails before anyone calls get_run.
    promise.catch(() => {});

    const handle: LiveRunHandle = { runId, controller, promise, record };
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
      return { done: isTerminalState(saved.state), record: saved };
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

  get(runId: string): RunRecord | null {
    if (!isValidRunId(runId)) return null;
    const live = this.live.get(runId);
    if (live) return { ...live.record };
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

  list(opts: { state?: string; limit?: number; cwd?: string } = {}): RunRecord[] {
    const limit = opts.limit ?? 30;
    const merged = new Map<string, RunRecord>();
    for (const r of this.store.list(Math.max(limit * 3, 100))) merged.set(r.runId, r);
    for (const h of this.live.values()) merged.set(h.runId, { ...h.record });
    let rows = [...merged.values()].sort((a, b) => b.enqueuedAt - a.enqueuedAt);
    if (opts.state && opts.state !== "all") {
      if (opts.state === "active") rows = rows.filter((r) => !isTerminalState(r.state));
      else rows = rows.filter((r) => r.state === opts.state);
    }
    if (opts.cwd) rows = rows.filter((r) => r.cwd === opts.cwd);
    return rows.slice(0, Math.max(1, limit));
  }

  findModelBySession(sessionId: string): string | undefined {
    for (const h of this.live.values()) {
      if (h.record.sessionId === sessionId && h.record.model) return h.record.model;
    }
    return this.store.findModelBySession(sessionId);
  }

  /** Deterministically cancels/dequeues one run, all queued runs, or all active runs. */
  async cancel(opts: {
    runId?: string;
    allQueued?: boolean;
    all?: boolean;
  }): Promise<CancelResult> {
    const result: CancelResult = { cancelled: [], alreadyFinished: [], notFound: [] };
    const targets: LiveRunHandle[] = [];

    if (opts.runId) {
      const live = this.live.get(opts.runId);
      if (live) {
        targets.push(live);
      } else {
        const saved = this.store.get(opts.runId);
        if (!saved) result.notFound.push(opts.runId);
        else result.alreadyFinished.push({ runId: saved.runId, state: saved.state });
      }
    } else if (opts.all) {
      targets.push(...this.live.values());
    } else if (opts.allQueued) {
      for (const h of this.live.values()) {
        if (h.record.state === "queued") targets.push(h);
      }
    }

    for (const handle of targets) {
      const prev = handle.record.state;
      if (isTerminalState(prev)) {
        result.alreadyFinished.push({ runId: handle.runId, state: prev });
        continue;
      }
      handle.controller.abort(new Error(`Run ${handle.runId} cancelled via cancel_run.`));
      // Wait briefly so dequeue / kill settles and persists final state & partial output.
      await Promise.race([
        handle.promise.then(
          () => {},
          () => {},
        ),
        new Promise<void>((r) => setTimeout(r, 1500).unref?.()),
      ]);
      const latest = this.get(handle.runId) ?? handle.record;
      result.cancelled.push({
        runId: handle.runId,
        previousState: prev,
        ...(latest.sessionId ? { sessionId: latest.sessionId } : {}),
        hadSideEffects: prev === "running" && handle.record.lane === "write",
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
        this.persist(handle.record);
      }
    }
    this.live.clear();
  }
}
