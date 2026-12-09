import { AgyFailure } from "./failure.js";
import { formatDuration, QuotaError, type CooldownStore } from "./quota.js";

/** Key under which a network hold is shared with every bridge on the machine. */
export const UPSTREAM_HOLD_KEY = "upstream:network";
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
  failures: number;
  holdSec: number;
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
 * a quota error, a finished run) clears the breaker; a session id does not, since
 * agy assigns one before it reaches the server.
 */
export class UpstreamBreaker {
  private networkFailures = 0;
  private authFailures = 0;
  private ownHoldUntil = 0;
  private probe: { done: Promise<void>; resolve: () => void } | undefined;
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
      shared = this.store?.load()[UPSTREAM_HOLD_KEY] ?? 0;
    } catch {
      // An unreadable store leaves this bridge's own hold.
    }
    return Math.max(this.ownHoldUntil, Number.isFinite(shared) ? shared : 0);
  }

  /** For agy_status: what the breaker is doing now, or undefined when closed. */
  state(): UpstreamState | undefined {
    const holdSec = Math.max(0, Math.round((this.holdUntil() - this.now()) / 1000));
    if (this.authFailures > 0)
      return { kind: "unauthenticated", failures: this.authFailures, holdSec };
    if (this.networkFailures > 0 || holdSec > 0)
      return { kind: "network", failures: this.networkFailures, holdSec };
    return undefined;
  }

  private get tripped(): boolean {
    return this.networkFailures > 0 || this.authFailures > 0;
  }

  /** Waits until a run may start. Throws a not-started failure when it may not. */
  async admit(signal?: AbortSignal): Promise<UpstreamLease> {
    const startedWaiting = this.now();
    const deadline = startedWaiting + this.opts.maxWaitMs;
    let waitedOnProbe = false;
    for (;;) {
      if (signal?.aborted) throw new Error("agy run cancelled by client.");
      const now = this.now();
      const hold = this.holdUntil();
      if (hold > now) {
        if (now >= deadline) throw this.unavailable(now - startedWaiting);
        await sleep(Math.min(hold, deadline) - now, signal);
        continue;
      }
      if (this.authFailures >= 2 && (this.probe || waitedOnProbe)) {
        throw notStarted(
          new AgyFailure(
            "unauthenticated",
            `agy is not signed in: the last ${this.authFailures} runs failed authentication, ` +
              "so this run was not started. Run agy in a terminal to sign in, then retry.",
          ),
        );
      }
      if (this.tripped && this.probe) {
        if (now >= deadline) throw this.unavailable(now - startedWaiting);
        waitedOnProbe = true;
        await sleep(deadline - now, signal, this.probe.done);
        continue;
      }
      if (this.tripped) return this.becomeProbe();
      return { probe: false, release: () => {} };
    }
  }

  private becomeProbe(): UpstreamLease {
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const probe = { done, resolve };
    this.probe = probe;
    let released = false;
    return {
      probe: true,
      release: () => {
        if (released) return;
        released = true;
        if (this.probe === probe) this.probe = undefined;
        probe.resolve();
      },
    };
  }

  /** The upstream answered: a session started, a run finished, or it reported quota. */
  recordHealthy(): void {
    if (!this.tripped && this.ownHoldUntil === 0) return;
    this.networkFailures = 0;
    this.authFailures = 0;
    this.ownHoldUntil = 0;
    // Clear it too: a resolved probe left installed would make every later
    // waiter loop on an already-settled promise.
    const probe = this.probe;
    this.probe = undefined;
    probe?.resolve();
  }

  /** Feeds a run's error to the breaker; errors that say nothing about the upstream are ignored. */
  recordOutcome(err: unknown): void {
    if (err instanceof QuotaError || (err instanceof AgyFailure && err.kind === "quota")) {
      this.recordHealthy();
      return;
    }
    if (!(err instanceof AgyFailure)) return;
    // A failure this breaker raised itself is not new evidence.
    if (err.finishedReason === "not_started") return;
    // On 2026-12-08 the sign-in failures came from the same outage as the network
    // ones. While a network failure is outstanding, an auth failure extends the
    // hold instead of failing every waiting run as signed out.
    const duringOutage = this.networkFailures > 0 || this.holdUntil() > this.now();
    if (err.kind === "network" || (err.kind === "unauthenticated" && duringOutage)) {
      this.networkFailures++;
      const base = this.opts.baseHoldMs ?? BASE_HOLD_MS;
      const span = Math.min(
        base * 2 ** Math.min(this.networkFailures - 1, 16),
        this.opts.maxHoldMs ?? MAX_HOLD_MS,
      );
      const now = this.now();
      this.ownHoldUntil = Math.max(this.ownHoldUntil, now + span);
      try {
        this.store?.save({ [UPSTREAM_HOLD_KEY]: this.ownHoldUntil }, now);
      } catch {
        // The hold still applies to this bridge.
      }
    } else if (err.kind === "unauthenticated") {
      this.authFailures++;
    }
  }

  private unavailable(waitedMs: number): AgyFailure {
    return notStarted(
      new AgyFailure(
        "network",
        `agy's model service is unreachable: ${this.networkFailures || "recent"} run(s) failed ` +
          `with network errors, and this run waited ${formatDuration(waitedMs / 1000)} for it ` +
          "to recover. The run was not started, so retrying it is safe.",
      ),
    );
  }
}

/** Marks a failure that ran no turn, so callers know repeating it is safe. */
function notStarted(err: AgyFailure): AgyFailure {
  return Object.assign(err, { numTurns: 0, finishedReason: "not_started" });
}

/** Resolves after `ms`, or as soon as `early` settles; rejects on abort. */
function sleep(ms: number, signal?: AbortSignal, early?: Promise<void>): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("agy run cancelled by client."));
  return new Promise((resolve, reject) => {
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      settle();
      reject(new Error("agy run cancelled by client."));
    };
    const timer = setTimeout(
      () => {
        settle();
        resolve();
      },
      Math.max(0, ms),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    early?.then(
      () => {
        settle();
        resolve();
      },
      () => {},
    );
  });
}
