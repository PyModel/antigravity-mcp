import { loadavg } from "node:os";
import { AbortError, QueueWaitTimeoutError, type QueueBlocker } from "./concurrency.js";
import { AgyFailure, InvalidRequestError, markNotStarted } from "./failure.js";
import type { RunManager } from "./run-manager.js";
import { isTerminalState } from "./run-store.js";

const DEFAULT_GATE_POLL_MS = 500;

/**
 * Tracks runs waiting at pre-admission gates (`after` dependencies or host-load
 * threshold) so `get_run` and `agy_status` report why a queued run has not started.
 */
export class PreAdmissionGates {
  private readonly depWaits = new Map<string, string[]>();
  private readonly loadWaits = new Map<string, { current: number; limit: number }>();

  constructor(
    private readonly readLoadAvg: () => number = () => loadavg()[0] ?? 0,
    private readonly pollMs: number = DEFAULT_GATE_POLL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Total runs currently parked in pre-admission gates (`after` or `AGY_MAX_HOST_LOAD`). */
  get waitingCount(): number {
    return this.depWaits.size + this.loadWaits.size;
  }

  /** Returns the current pre-admission blocker for `runId`, if any. */
  blockerFor(runId: string): QueueBlocker | undefined {
    const deps = this.depWaits.get(runId);
    if (deps?.length) return { kind: "dependency", runIds: [...deps] };
    const load = this.loadWaits.get(runId);
    if (load) return { kind: "host_load", current: load.current, limit: load.limit };
    return undefined;
  }

  /** Synchronous fast-path check: true only when at least one dependency is not yet `completed`. */
  needsDependencyWait(deps: readonly string[], runs: RunManager): boolean {
    for (const depId of deps) {
      if (runs.get(depId)?.state !== "completed") return true;
    }
    return false;
  }

  /** Synchronous fast-path check: true only when host 1m load currently meets or exceeds `maxHostLoad`. */
  needsHostLoadWait(maxHostLoad: number | undefined): boolean {
    if (maxHostLoad === undefined) return false;
    const current = this.readLoadAvg();
    return Number.isFinite(current) && current >= maxHostLoad;
  }

  /** True iff either dependency or host-load gate currently requires async waiting. */
  needsGateWait(
    deps: readonly string[],
    runs: RunManager,
    maxHostLoad: number | undefined,
  ): boolean {
    return (
      (deps.length > 0 && this.needsDependencyWait(deps, runs)) ||
      this.needsHostLoadWait(maxHostLoad)
    );
  }

  /**
   * Awaits any active pre-admission gates (`after` dependencies, then `AGY_MAX_HOST_LOAD`)
   * under one shared `queueWaitSec` deadline and returns the remaining admission queue-wait
   * budget in milliseconds (failing fast with `QueueWaitTimeoutError` if 0ms remains).
   */
  async awaitGates(params: {
    runId: string;
    deps: readonly string[];
    runs: RunManager;
    maxHostLoad: number | undefined;
    signal?: AbortSignal;
    queueWaitSec: number | undefined;
    admissionLoad: () => { inFlight: number; queued: number };
  }): Promise<number | undefined> {
    const { runId, deps, runs, maxHostLoad, signal, queueWaitSec, admissionLoad } = params;
    const deadlineMs = queueWaitSec === undefined ? undefined : this.now() + queueWaitSec * 1000;
    const waitOpts = {
      ...(signal ? { signal } : {}),
      ...(deadlineMs === undefined ? {} : { deadlineMs }),
    };
    if (deps.length > 0 && this.needsDependencyWait(deps, runs)) {
      await this.waitForDependencies(runId, deps, runs, waitOpts);
    }
    if (this.needsHostLoadWait(maxHostLoad)) {
      await this.waitForHostLoad(runId, maxHostLoad, waitOpts);
    }
    if (deadlineMs === undefined) return undefined;
    const remainingMs = Math.max(0, deadlineMs - this.now());
    if (remainingMs <= 0) {
      const load = admissionLoad();
      throw markNotStarted(
        new QueueWaitTimeoutError(queueWaitSec!, load.inFlight, load.queued + this.waitingCount),
      );
    }
    return remainingMs;
  }

  /** Validates that every dependency ID in `after` exists and returns deduplicated IDs. */
  validateDependencies(after: readonly string[] | undefined, runs: RunManager): string[] {
    if (!after?.length) return [];
    const unique = [...new Set(after)];
    for (const depId of unique) {
      if (!runs.get(depId)) {
        throw new InvalidRequestError(
          `Unknown dependency run_id "${depId}" in \`after\`. Pass existing run_ids from previous dispatches.`,
        );
      }
    }
    return unique;
  }

  /**
   * Waits until every run in `deps` reaches `completed`. If any dependency ends in
   * `failed`, `timed_out`, `cancelled`, or `interrupted`, fails fast (`not_started`)
   * without spawning `agy` (`AG-25` / E23 / OP8).
   */
  async waitForDependencies(
    runId: string,
    deps: readonly string[],
    runs: RunManager,
    opts: { signal?: AbortSignal; deadlineMs?: number } = {},
  ): Promise<void> {
    if (deps.length === 0) return;
    try {
      for (;;) {
        if (opts.signal?.aborted) throw new AbortError();
        const pending: string[] = [];
        for (const depId of deps) {
          const rec = runs.get(depId);
          if (!rec) {
            throw markNotStarted(
              new AgyFailure(
                "agy_error",
                `Dependency run "${depId}" is no longer in the run store; aborting dependent run before start.`,
              ),
            );
          }
          if (rec.state === "completed") continue;
          if (isTerminalState(rec.state)) {
            throw markNotStarted(
              new AgyFailure(
                "agy_error",
                `Dependency run "${depId}" ended with state "${rec.state}"${rec.error ? ` (${rec.error.slice(0, 160)})` : ""}; ` +
                  "dependent run was not started.",
              ),
            );
          }
          pending.push(depId);
        }
        if (pending.length === 0) return;
        this.depWaits.set(runId, pending);

        if (opts.deadlineMs !== undefined && this.now() >= opts.deadlineMs) {
          throw markNotStarted(
            new AgyFailure(
              "agy_error",
              `Timed out waiting for dependency run(s) (${pending.join(", ")}) before start.`,
            ),
          );
        }

        const remainingSec =
          opts.deadlineMs === undefined
            ? Math.max(0.05, this.pollMs / 1000)
            : Math.max(0.05, Math.min(2, (opts.deadlineMs - this.now()) / 1000));
        await runs.waitForAny(pending, remainingSec, opts.signal);
      }
    } finally {
      this.depWaits.delete(runId);
    }
  }

  /**
   * Waits while the host's 1-minute load average meets or exceeds `maxHostLoad`
   * (`AGY_MAX_HOST_LOAD`, `AG-25` / FR11 / E39). Does not hold concurrency slots
   * or write locks while waiting.
   */
  async waitForHostLoad(
    runId: string,
    maxHostLoad: number | undefined,
    opts: { signal?: AbortSignal; deadlineMs?: number } = {},
  ): Promise<void> {
    if (maxHostLoad === undefined) return;
    try {
      for (;;) {
        if (opts.signal?.aborted) throw new AbortError();
        const current = this.readLoadAvg();
        if (!Number.isFinite(current) || current < maxHostLoad) return;
        this.loadWaits.set(runId, { current, limit: maxHostLoad });
        if (opts.deadlineMs !== undefined && this.now() >= opts.deadlineMs) {
          throw markNotStarted(
            new AgyFailure(
              "agy_error",
              `Host 1m load average (${current.toFixed(2)}) stayed >= AGY_MAX_HOST_LOAD (${maxHostLoad}) until max_queue_wait_sec elapsed; run was not started.`,
            ),
          );
        }
        const waitMs =
          opts.deadlineMs === undefined
            ? this.pollMs
            : Math.max(10, Math.min(this.pollMs, opts.deadlineMs - this.now()));
        await sleepAbortable(waitMs, opts.signal);
      }
    } finally {
      this.loadWaits.delete(runId);
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
