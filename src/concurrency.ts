/**
 * Dual-lane priority admission control for agy runs.
 *
 * MCP clients fire tool calls in parallel. The quota pool is shared across all
 * of them, agy keeps a per-conversation presence lock, and long write runs can
 * starve short read-only reviews if they share a single FIFO queue.
 *
 * Lock hierarchy (strict DAG — deadlock-free by construction):
 *   conversationMutex -> writeWorkspaceMutex -> PriorityLaneSemaphore
 */

export type Release = () => void;
export type Lane = "read" | "write";
export type Priority = "high" | "normal" | "low";

const PRIORITY_RANK: Record<Priority, number> = { high: 0, normal: 1, low: 2 };

/** A call that was cancelled before it ever started running. */
export class AbortError extends Error {
  constructor(message = "agy run cancelled by client.") {
    super(message);
    this.name = "AbortError";
  }
}

/** A call waited past its queue-wait ceiling without ever starting agy. */
export class QueueWaitTimeoutError extends Error {
  constructor(
    readonly waitedSec: number,
    readonly inFlight: number,
    readonly queued: number,
  ) {
    super(
      `Timed out waiting in queue after ${waitedSec}s without starting agy ` +
        `(${inFlight} in flight, ${queued} queued). No process was spawned and no files were touched. ` +
        `Inspect \`agy_status\`, cancel stale runs with \`cancel_run\`, or pass \`background: true\`.`,
    );
    this.name = "QueueWaitTimeoutError";
  }
}

/** Rejected up front because the queue already reached AGY_MAX_QUEUE_DEPTH. */
export class QueueFullError extends Error {
  constructor(
    readonly limit: number,
    readonly inFlight: number,
    readonly queued: number,
  ) {
    super(
      `Queue is full (${queued}/${limit} queued, ${inFlight} in flight). ` +
        `No process was spawned. Inspect \`agy_status\`, cancel waiting runs with \`cancel_run\`, ` +
        `or raise AGY_MAX_QUEUE_DEPTH.`,
    );
    this.name = "QueueFullError";
  }
}

export interface AcquireOptions {
  lane?: Lane;
  priority?: Priority;
  signal?: AbortSignal;
  queueWaitTimeoutMs?: number;
  id?: string;
}

interface Waiter {
  readonly id?: string;
  readonly lane: Lane;
  readonly priority: Priority;
  readonly seq: number;
  readonly wake: () => void;
}

export interface SemaphoreOptions {
  maxWriteConcurrency?: number;
  maxQueueDepth?: number;
}

/**
 * Counting semaphore with priority ordering and dual read/write lanes.
 *
 * Invariants:
 *  - 0 <= activeRead + activeWrite <= limit
 *  - 0 <= activeWrite <= writeLimit <= limit
 *  - When limit >= 2 and writeLimit < limit, at least (limit - writeLimit) slots
 *    remain available to read-only runs even under an unbounded write backlog.
 *  - Eligible waiters wake in strict (priority, FIFO seq) order.
 *  - Slot handover is atomic inside release(): a woken waiter already owns its slot.
 */
export class Semaphore {
  private activeRead = 0;
  private activeWrite = 0;
  private seq = 0;
  private readonly waiting: Waiter[] = [];
  readonly writeLimit: number;
  readonly maxQueueDepth: number | undefined;

  constructor(
    readonly limit: number,
    opts: SemaphoreOptions = {},
  ) {
    const rawWrite = opts.maxWriteConcurrency ?? limit;
    this.writeLimit = Math.max(1, Math.min(limit, rawWrite));
    this.maxQueueDepth = opts.maxQueueDepth;
  }

  get inFlight(): number {
    return this.activeRead + this.activeWrite;
  }

  get inFlightRead(): number {
    return this.activeRead;
  }

  get inFlightWrite(): number {
    return this.activeWrite;
  }

  get queued(): number {
    return this.waiting.length;
  }

  /** Ordered list of queued waiter IDs in execution priority order. */
  queuedOrder(): { id?: string; lane: Lane; priority: Priority }[] {
    return [...this.waiting]
      .sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || a.seq - b.seq)
      .map(({ id, lane, priority }) => ({ ...(id ? { id } : {}), lane, priority }));
  }

  /** 1-based position of `id` in priority queue order, or undefined if not queued. */
  queuePosition(id: string): number | undefined {
    const idx = this.queuedOrder().findIndex((w) => w.id === id);
    return idx >= 0 ? idx + 1 : undefined;
  }

  private canStart(lane: Lane): boolean {
    if (this.inFlight >= this.limit) return false;
    return lane === "read" || this.activeWrite < this.writeLimit;
  }

  private pickNextWaiterIndex(): number {
    let bestIdx = -1;
    let best: Waiter | undefined;
    for (let i = 0; i < this.waiting.length; i++) {
      const w = this.waiting[i]!;
      if (w.lane === "write" && this.activeWrite >= this.writeLimit) continue;
      if (
        !best ||
        PRIORITY_RANK[w.priority] < PRIORITY_RANK[best.priority] ||
        (PRIORITY_RANK[w.priority] === PRIORITY_RANK[best.priority] && w.seq < best.seq)
      ) {
        best = w;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  async acquire(signalOrOpts?: AbortSignal | AcquireOptions): Promise<Release> {
    const opts: AcquireOptions =
      signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const lane: Lane = opts.lane ?? "read";
    const priority: Priority = opts.priority ?? "normal";
    const signal = opts.signal;

    if (signal?.aborted) throw new AbortError();
    if (this.canStart(lane)) {
      if (lane === "write") this.activeWrite++;
      else this.activeRead++;
      return this.releaseOnce(lane);
    }
    if (this.maxQueueDepth !== undefined && this.waiting.length >= this.maxQueueDepth) {
      throw new QueueFullError(this.maxQueueDepth, this.inFlight, this.waiting.length);
    }

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        ...(opts.id ? { id: opts.id } : {}),
        lane,
        priority,
        seq: ++this.seq,
        wake: () => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        },
      };
      const removeWaiter = () => {
        const i = this.waiting.indexOf(waiter);
        if (i >= 0) this.waiting.splice(i, 1);
      };
      const onAbort = () => {
        if (done) return;
        done = true;
        cleanup();
        removeWaiter();
        reject(new AbortError());
      };
      if (opts.queueWaitTimeoutMs !== undefined && opts.queueWaitTimeoutMs > 0) {
        const waitMs = opts.queueWaitTimeoutMs;
        timer = setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          removeWaiter();
          reject(
            new QueueWaitTimeoutError(
              Math.max(1, Math.round(waitMs / 1000)),
              this.inFlight,
              this.waiting.length,
            ),
          );
        }, waitMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
    });
    return this.releaseOnce(lane);
  }

  private releaseOnce(lane: Lane): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (lane === "write") this.activeWrite--;
      else this.activeRead--;
      // Wake eligible waiters while capacity remains (handles edge cases where a
      // read finishes while writes are blocked, or a write finishes freeing both
      // global and write-lane capacity).
      while (this.inFlight < this.limit) {
        const idx = this.pickNextWaiterIndex();
        if (idx < 0) break;
        const next = this.waiting.splice(idx, 1)[0]!;
        if (next.lane === "write") this.activeWrite++;
        else this.activeRead++;
        next.wake();
      }
    };
  }

  async run<T>(fn: () => Promise<T>, signalOrOpts?: AbortSignal | AcquireOptions): Promise<T> {
    const release = await this.acquire(signalOrOpts);
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/** A promise that rejects when `signal` aborts, and a way to stop listening. */
function abortOf(signal: AbortSignal): { promise: Promise<never>; dispose(): void } {
  let onAbort: () => void = () => {};
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(new AbortError());
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  promise.catch(() => {});
  return { promise, dispose: () => signal.removeEventListener("abort", onAbort) };
}

/** One mutex per key, created on demand and dropped when nothing holds it. */
export class KeyedMutex {
  private readonly chains = new Map<string, Promise<unknown>>();

  get held(): number {
    return this.chains.size;
  }

  async run<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const mine = previous
      .catch(() => {})
      .then(() => {
        if (signal?.aborted) throw new AbortError();
        return fn();
      });
    const cancelled = signal ? abortOf(signal) : undefined;
    const settled = mine.catch(() => {});
    this.chains.set(key, settled);
    try {
      return await (cancelled ? Promise.race([mine, cancelled.promise]) : mine);
    } finally {
      cancelled?.dispose();
      void settled.then(() => {
        if (this.chains.get(key) === settled) this.chains.delete(key);
      });
    }
  }
}

export interface AdmissionRunOptions {
  lane?: Lane;
  priority?: Priority;
  signal?: AbortSignal;
  queueWaitTimeoutMs?: number;
  id?: string;
  /** Serializes concurrent write runs targeting the same workspace/root. */
  writeLockKey?: string;
}

/**
 * All gates a delegation passes in strict DAG order:
 * conversation lock -> workspace write lock -> dual-lane priority semaphore.
 */
export class Admission {
  readonly semaphore: Semaphore;
  private readonly conversationMutex = new KeyedMutex();
  private readonly writeWorkspaceMutex = new KeyedMutex();

  constructor(limit: number, opts: SemaphoreOptions = {}) {
    this.semaphore = new Semaphore(limit, opts);
  }

  get inFlight(): number {
    return this.semaphore.inFlight;
  }

  get inFlightRead(): number {
    return this.semaphore.inFlightRead;
  }

  get inFlightWrite(): number {
    return this.semaphore.inFlightWrite;
  }

  get queued(): number {
    return this.semaphore.queued;
  }

  get maxConcurrency(): number {
    return this.semaphore.limit;
  }

  get maxWriteConcurrency(): number {
    return this.semaphore.writeLimit;
  }

  get maxQueueDepth(): number | undefined {
    return this.semaphore.maxQueueDepth;
  }

  queuePosition(id: string): number | undefined {
    return this.semaphore.queuePosition(id);
  }

  run<T>(
    conversationId: string | undefined,
    fn: () => Promise<T>,
    signalOrOpts?: AbortSignal | AdmissionRunOptions,
  ): Promise<T> {
    const opts: AdmissionRunOptions =
      signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const runInSem = () =>
      this.semaphore.run(fn, {
        ...(opts.lane ? { lane: opts.lane } : {}),
        ...(opts.priority ? { priority: opts.priority } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.queueWaitTimeoutMs !== undefined
          ? { queueWaitTimeoutMs: opts.queueWaitTimeoutMs }
          : {}),
        ...(opts.id ? { id: opts.id } : {}),
      });
    const runWithWriteLock = () =>
      opts.writeLockKey
        ? this.writeWorkspaceMutex.run(opts.writeLockKey, runInSem, opts.signal)
        : runInSem();
    return conversationId
      ? this.conversationMutex.run(conversationId, runWithWriteLock, opts.signal)
      : runWithWriteLock();
  }
}
