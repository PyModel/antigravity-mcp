import { AgyFailure, markNotStarted, SIGN_IN_ADVICE } from "./failure.js";
import { formatDuration, QuotaError, type CooldownStore } from "./quota.js";

/**
 * Store keys the breaker shares with every bridge on the machine. Each key carries
 * the epoch ms it was written at, because the store keeps the later value of a key
 * and has no delete: a newer "healthy" record is how a hold is lifted early.
 */
export const UPSTREAM_HOLD_PREFIX = "upstream:network@";
export const UPSTREAM_HEALTHY_PREFIX = "upstream:healthy@";
/** Consecutive authentication failures before waiting runs fail at once while one probes. */
export const AUTH_FAIL_FAST_THRESHOLD = 2;
const BASE_HOLD_MS = 5_000;
const MAX_HOLD_MS = 120_000;

export interface UpstreamBreakerOptions {
  /** Longest a run waits for the upstream to recover before failing unstarted. */
  maxWaitMs: number;
  baseHoldMs?: number;
  maxHoldMs?: number;
  now?: () => number;
}

/** Held by a run between admission and its outcome; frees the probe slot. */
export interface UpstreamLease {
  readonly probe: boolean;
  release(): void;
}

export interface UpstreamState {
  kind: "network" | "unauthenticated";
  /** Runs that failed in a row: network or sign-in errors during the outage, or sign-ins. */
  failures: number;
  holdSec: number;
  /** The hold was set by another bridge; this one has seen no failure. */
  shared?: boolean;
}

function notifyListeners(listeners: Set<() => void>): void {
  if (listeners.size === 0) return;
  const pending = [...listeners];
  listeners.clear();
  for (const fn of pending) fn();
}

/** The latest hold written after the latest healthy record, from a store snapshot. */
export function sharedHoldUntil(entries: Record<string, number>): number {
  let healthyAt = 0;
  for (const key of Object.keys(entries)) {
    if (key.startsWith(UPSTREAM_HEALTHY_PREFIX)) {
      healthyAt = Math.max(healthyAt, Number(key.slice(UPSTREAM_HEALTHY_PREFIX.length)) || 0);
    }
  }
  let until = 0;
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(UPSTREAM_HOLD_PREFIX)) continue;
    const setAt = Number(key.slice(UPSTREAM_HOLD_PREFIX.length)) || 0;
    // A tie goes to the hold: two bridges' clocks cannot order the same millisecond.
    if (setAt >= healthyAt && Number.isFinite(value)) until = Math.max(until, value);
  }
  return until;
}

/**
 * Stops queued runs from starting into an outage. On 2026-12-08, 10 write runs
 * across two bridges failed with network errors within four minutes, and three
 * more started into the same outage and failed authentication.
 *
 * After a network failure every run waits out a hold (5s, doubling to 2m,
 * shared with other bridges through the store), then one run probes while the
 * rest of this bridge waits for it. After two authentication failures in a row,
 * waiting runs fail at once instead: only a login fixes that, and one probe at a
 * time keeps checking for it. Any sign the model answered (a conversation step,
 * a quota error, a finished run) clears the breaker here and for other bridges;
 * a session id does not, since agy assigns one before it reaches the server.
 * Cold and warm runs both pass through it.
 */
export class UpstreamBreaker {
  /** Network failures, plus sign-in failures counted as part of the same outage. */
  private outageFailures = 0;
  private authFailures = 0;
  /** The raw kind of the last failure fed in, to tell an outage's tail from a real sign-out. */
  private lastKind: "network" | "unauthenticated" | undefined;
  private ownHoldUntil = 0;
  private probe: Set<() => void> | undefined;
  /** Notified on every recovery, so runs sleeping out a hold start at once. */
  private readonly wakeListeners = new Set<() => void>();
  /** Last store stamp written, so this bridge's own records are strictly ordered. */
  private lastStamp = 0;
  private readonly now: () => number;

  constructor(
    private readonly store: CooldownStore | undefined,
    private readonly opts: UpstreamBreakerOptions,
  ) {
    this.now = opts.now ?? Date.now;
  }

  /** Epoch ms until which no run should start, across every bridge sharing the store. */
  holdUntil(): number {
    let shared = 0;
    try {
      shared = this.store ? sharedHoldUntil(this.store.load()) : 0;
    } catch {
      // An unreadable store leaves this bridge's own hold.
    }
    return Math.max(this.ownHoldUntil, shared);
  }

  /** For agy_status: what the breaker is doing now, or undefined when closed. */
  state(): UpstreamState | undefined {
    const holdSec = Math.max(0, Math.round((this.holdUntil() - this.now()) / 1000));
    if (this.authFailures > 0)
      return { kind: "unauthenticated", failures: this.authFailures, holdSec };
    if (this.outageFailures > 0) return { kind: "network", failures: this.outageFailures, holdSec };
    if (holdSec > 0) return { kind: "network", failures: 0, holdSec, shared: true };
    return undefined;
  }

  /** Count of waiters currently subscribed to recovery or probe notifications. */
  get waiterCount(): number {
    return this.wakeListeners.size + (this.probe?.size ?? 0);
  }

  private get tripped(): boolean {
    return this.outageFailures > 0 || this.authFailures > 0;
  }

  /** Waits until a run may start. Throws a not-started failure when it may not. */
  async admit(signal?: AbortSignal, remainingMs?: number): Promise<UpstreamLease> {
    // The deadline runs on the wall clock: an injected clock that never moves
    // must not turn the wait into a hang.
    const startedWaiting = Date.now();
    const waited = () => Date.now() - startedWaiting;
    let waitedOnProbe = false;
    for (;;) {
      if (signal?.aborted) throw new Error("agy run cancelled by client.");
      const elapsed = waited();
      if (remainingMs !== undefined && elapsed >= remainingMs) {
        throw markNotStarted(
          new Error("Execution deadline reached while waiting for upstream recovery."),
        );
      }
      const left = Math.min(this.opts.maxWaitMs, remainingMs ?? Infinity) - elapsed;
      const now = this.now();
      const hold = this.holdUntil();
      if (hold > now) {
        if (left <= 0) throw this.unavailable(waited(), remainingMs !== undefined);
        await sleep(Math.min(hold - now, left), signal, this.wakeListeners);
        continue;
      }
      if (this.authFailures >= AUTH_FAIL_FAST_THRESHOLD && (this.probe || waitedOnProbe)) {
        throw markNotStarted(
          new AgyFailure(
            "unauthenticated",
            `agy is not signed in: the last ${this.authFailures} runs failed authentication, ` +
              `so ${remainingMs !== undefined ? "this attempt" : "this run"} was not started. ${SIGN_IN_ADVICE}`,
          ),
        );
      }
      if (this.tripped && this.probe) {
        if (left <= 0) throw this.unavailable(waited(), remainingMs !== undefined);
        waitedOnProbe = true;
        await sleep(left, signal, this.probe);
        continue;
      }
      if (this.tripped) return this.becomeProbe();
      return { probe: false, release: () => {} };
    }
  }

  private becomeProbe(): UpstreamLease {
    const probe = new Set<() => void>();
    this.probe = probe;
    let released = false;
    return {
      probe: true,
      release: () => {
        if (released) return;
        released = true;
        if (this.probe === probe) this.probe = undefined;
        notifyListeners(probe);
      },
    };
  }

  /** The upstream answered: a session started, a run finished, or it reported quota. */
  recordHealthy(): void {
    const now = this.now();
    const sharedHold = this.holdUntil() > now;
    if (!this.tripped && this.ownHoldUntil === 0 && !sharedHold) return;
    this.outageFailures = 0;
    this.authFailures = 0;
    this.lastKind = undefined;
    this.ownHoldUntil = 0;
    // Lift the shared hold too: a healthy record newer than every hold outvotes them.
    // It lives as long as the longest hold written before it could.
    this.saveShared(
      `${UPSTREAM_HEALTHY_PREFIX}${this.stamp(now)}`,
      now + (this.opts.maxHoldMs ?? MAX_HOLD_MS),
      now,
    );
    // Clear probe first so woken waiters do not re-attach to the finished probe.
    const probe = this.probe;
    this.probe = undefined;
    if (probe) notifyListeners(probe);
    notifyListeners(this.wakeListeners);
  }

  /** Feeds a run's error to the breaker; errors that say nothing about the upstream are ignored. */
  recordOutcome(err: unknown): void {
    if (err instanceof QuotaError || (err instanceof AgyFailure && err.kind === "quota")) {
      this.recordHealthy();
      return;
    }
    if (!(err instanceof AgyFailure)) return;
    // A failure this breaker or a preflight refusal raised is not new evidence.
    if (err.finishedReason === "not_started") return;
    if (err.kind !== "network" && err.kind !== "unauthenticated") return;
    // On 2026-12-08 the sign-in failures came from the same outage as the network
    // ones. A sign-in failure belongs to the outage while its hold is on, or when
    // it directly follows a network failure. Once a sign-in failure follows a
    // sign-in failure after the hold, it is a real sign-out, and counts as one.
    const now = this.now();
    const duringOutage =
      err.kind === "unauthenticated" && (this.holdUntil() > now || this.lastKind === "network");
    this.lastKind = err.kind;
    if (err.kind === "network" || duringOutage) {
      this.outageFailures++;
      const base = this.opts.baseHoldMs ?? BASE_HOLD_MS;
      const span = Math.min(
        base * 2 ** Math.min(this.outageFailures - 1, 16),
        this.opts.maxHoldMs ?? MAX_HOLD_MS,
      );
      this.ownHoldUntil = Math.max(this.ownHoldUntil, now + span);
      this.saveShared(`${UPSTREAM_HOLD_PREFIX}${this.stamp(now)}`, this.ownHoldUntil, now);
      return;
    }
    this.outageFailures = 0;
    this.authFailures++;
  }

  private stamp(now: number): number {
    this.lastStamp = Math.max(now, this.lastStamp + 1);
    return this.lastStamp;
  }

  /**
   * Writes one breaker record. The store contract wants every live entry on each
   * save (a memory store replaces its map), so the current ones go with it.
   */
  private saveShared(key: string, until: number, now: number): void {
    if (!this.store) return;
    try {
      this.store.save({ ...this.store.load(), [key]: until }, now);
    } catch {
      // The hold still applies to this bridge.
    }
  }

  private unavailable(waitedMs: number, continuing: boolean): AgyFailure {
    const waitedText = formatDuration(waitedMs / 1000);
    const subject = continuing ? "this attempt" : "this run";
    if (this.outageFailures === 0 && this.authFailures > 0) {
      return markNotStarted(
        new AgyFailure(
          "unauthenticated",
          `agy failed authentication on its last run, and ${subject} waited ${waitedText} for ` +
            `a sign-in check that did not finish, so it was not started. ${SIGN_IN_ADVICE}`,
        ),
      );
    }
    const cause = this.outageFailures
      ? `${this.outageFailures} run(s) failed while it was unreachable`
      : "another bridge on this machine reported it unreachable";
    return markNotStarted(
      new AgyFailure(
        "network",
        `agy's model service is unreachable: ${cause}, and ${subject} waited ${waitedText} ` +
          "for it to recover. " +
          (continuing
            ? "This attempt did not start."
            : "The run was not started, so retrying it is safe."),
      ),
    );
  }
}

/** Resolves after `ms`, or as soon as `listeners` is notified; rejects on abort. */
function sleep(ms: number, signal?: AbortSignal, listeners?: Set<() => void>): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("agy run cancelled by client."));
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = () => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      listeners?.delete(onWake);
      return true;
    };
    const onAbort = () => {
      if (!settle()) return;
      reject(new Error("agy run cancelled by client."));
    };
    const onWake = () => {
      if (!settle()) return;
      resolve();
    };
    const timer = setTimeout(
      () => {
        if (!settle()) return;
        resolve();
      },
      Math.max(0, ms),
    );
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    listeners?.add(onWake);
  });
}
