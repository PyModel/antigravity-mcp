import path from "node:path";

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
  /** Optional custom queue-depth check (used by Admission to account for mutex waiters). */
  checkQueueCapacity?: () => void;
  /** Optional custom timeout snapshot (used by Admission to report total queued & original wait). */
  timeoutContext?: () => { waitedSec: number; inFlight: number; queued: number };
}

interface Waiter {
  readonly id?: string;
  readonly lane: Lane;
  readonly priority: Priority;
  readonly seq: number;
  readonly wake: () => void;
}

type WaitOptions = Pick<AcquireOptions, "signal" | "queueWaitTimeoutMs" | "timeoutContext">;

function queueTimeoutError(ctx: { waitedSec: number; inFlight: number; queued: number }) {
  return new QueueWaitTimeoutError(ctx.waitedSec, ctx.inFlight, ctx.queued);
}

/** A caller that allowed no queue wait fails at once instead of queueing. */
function rejectZeroWait(opts: WaitOptions): void {
  if (
    opts.queueWaitTimeoutMs !== undefined &&
    opts.queueWaitTimeoutMs <= 0 &&
    opts.timeoutContext
  ) {
    throw queueTimeoutError(opts.timeoutContext());
  }
}

/**
 * Parks a waiter in a queue until it is woken. Abort or queue-wait timeout
 * removes it (then runs afterRemove) and rejects; load supplies the counts a
 * timeout reports when the caller gave no timeoutContext.
 */
function park<W>(
  queue: W[],
  build: (wake: () => void) => W,
  opts: WaitOptions,
  load: () => { inFlight: number; queued: number },
  afterRemove?: () => void,
): Promise<void> {
  const { signal } = opts;
  return new Promise<void>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const settle = (): boolean => {
      if (done) return false;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const waiter = build(() => {
      if (settle()) resolve();
    });
    const fail = (error: () => Error) => {
      if (!settle()) return;
      const idx = queue.indexOf(waiter);
      if (idx >= 0) {
        queue.splice(idx, 1);
        afterRemove?.();
      }
      reject(error());
    };
    const onAbort = () => fail(() => new AbortError());
    const waitMs = opts.queueWaitTimeoutMs;
    if (waitMs !== undefined && waitMs > 0) {
      timer = setTimeout(
        () =>
          fail(() => {
            const ctx = opts.timeoutContext?.();
            const now = load();
            return new QueueWaitTimeoutError(
              ctx?.waitedSec ?? Math.max(1, Math.round(waitMs / 1000)),
              ctx?.inFlight ?? now.inFlight,
              ctx?.queued ?? now.queued,
            );
          }),
        waitMs,
      );
      timer.unref?.();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    queue.push(waiter);
  });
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
    rejectZeroWait(opts);
    if (opts.checkQueueCapacity) {
      opts.checkQueueCapacity();
    } else if (this.maxQueueDepth !== undefined && this.waiting.length >= this.maxQueueDepth) {
      throw new QueueFullError(this.maxQueueDepth, this.inFlight, this.waiting.length);
    }

    await park(
      this.waiting,
      (wake): Waiter => ({
        ...(opts.id ? { id: opts.id } : {}),
        lane,
        priority,
        seq: ++this.seq,
        wake,
      }),
      opts,
      () => ({ inFlight: this.inFlight, queued: this.waiting.length }),
    );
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

export interface KeyedMutexRunOptions {
  signal?: AbortSignal;
  queueWaitTimeoutMs?: number;
  id?: string;
  seq?: number;
  onBeforeQueue?: () => void;
  timeoutContext?: () => { waitedSec: number; inFlight: number; queued: number };
}

/** One mutex per key: an overlap mutex whose keys conflict only when equal. */
export class KeyedMutex {
  private readonly inner = new OverlapMutex((a, b) => a === b);

  get held(): number {
    return this.inner.held;
  }

  get queued(): number {
    return this.inner.queued;
  }

  queuedWaiters(): { id?: string; seq: number }[] {
    return this.inner.queuedWaiters();
  }

  run<T>(
    key: string,
    fn: () => Promise<T>,
    signalOrOpts?: AbortSignal | KeyedMutexRunOptions,
  ): Promise<T> {
    return this.inner.run([key], fn, signalOrOpts);
  }
}

function isEqualOrInsidePath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** True when two canonical paths are identical or one encloses the other. */
export function pathsOverlap(a: string, b: string): boolean {
  if (a === b) return true;
  return isEqualOrInsidePath(a, b) || isEqualOrInsidePath(b, a);
}

interface OverlapWaiter {
  readonly id?: string;
  readonly seq: number;
  readonly roots: readonly string[];
  readonly wake: () => void;
}

/**
 * Serializes runs whose canonical root sets overlap (identical, parent/child,
 * or shared extra roots) while letting disjoint root sets run concurrently.
 * Acquires the full root set atomically in FIFO order, so it is deadlock- and
 * starvation-free.
 */
export class OverlapMutex {
  private readonly active = new Set<readonly string[]>();
  private readonly waiting: OverlapWaiter[] = [];
  private seq = 0;

  constructor(private readonly overlaps: (a: string, b: string) => boolean = pathsOverlap) {}

  private conflict(a: readonly string[], b: readonly string[]): boolean {
    return a.some((x) => b.some((y) => this.overlaps(x, y)));
  }

  get held(): number {
    return this.active.size;
  }

  get queued(): number {
    return this.waiting.length;
  }

  queuedWaiters(): { id?: string; seq: number }[] {
    return this.waiting.map(({ id, seq }) => ({ ...(id ? { id } : {}), seq }));
  }

  private canStart(roots: readonly string[]): boolean {
    for (const held of this.active) {
      if (this.conflict(roots, held)) return false;
    }
    for (const w of this.waiting) {
      if (this.conflict(roots, w.roots)) return false;
    }
    return true;
  }

  private drainWaiting(): void {
    for (let i = 0; i < this.waiting.length;) {
      const w = this.waiting[i]!;
      let blocked = false;
      for (const held of this.active) {
        if (this.conflict(w.roots, held)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        for (let j = 0; j < i; j++) {
          if (this.conflict(w.roots, this.waiting[j]!.roots)) {
            blocked = true;
            break;
          }
        }
      }
      if (!blocked) {
        this.waiting.splice(i, 1);
        this.active.add(w.roots);
        w.wake();
      } else {
        i++;
      }
    }
  }

  private releaseOnce(roots: readonly string[]): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active.delete(roots);
      this.drainWaiting();
    };
  }

  private async acquire(
    roots: readonly string[],
    opts: KeyedMutexRunOptions = {},
  ): Promise<Release> {
    const { signal } = opts;
    if (signal?.aborted) throw new AbortError();
    const keySet = [...new Set(roots)];
    if (keySet.length === 0) return () => {};
    if (this.canStart(keySet)) {
      this.active.add(keySet);
      return this.releaseOnce(keySet);
    }
    rejectZeroWait(opts);
    opts.onBeforeQueue?.();

    await park(
      this.waiting,
      (wake): OverlapWaiter => ({
        ...(opts.id ? { id: opts.id } : {}),
        seq: opts.seq ?? ++this.seq,
        roots: keySet,
        wake,
      }),
      opts,
      () => ({ inFlight: this.held, queued: this.queued }),
      () => this.drainWaiting(),
    );
    return this.releaseOnce(keySet);
  }

  async run<T>(
    roots: readonly string[],
    fn: () => Promise<T>,
    signalOrOpts?: AbortSignal | KeyedMutexRunOptions,
  ): Promise<T> {
    const opts: KeyedMutexRunOptions =
      signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const release = await this.acquire(roots, opts);
    try {
      if (opts.signal?.aborted) throw new AbortError();
      return await fn();
    } finally {
      release();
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
  /** Serializes concurrent write runs whose canonical root sets overlap. */
  writeLockKeys?: string[];
}

/**
 * All gates a delegation passes in strict DAG order:
 * conversation lock -> workspace write lock -> dual-lane priority semaphore.
 */
export class Admission {
  readonly semaphore: Semaphore;
  private readonly conversationMutex = new KeyedMutex();
  private readonly writeWorkspaceMutex = new OverlapMutex();
  private waiterSeq = 0;
  /**
   * Runs admitted past the queue-depth check that have not started yet. A run
   * moving from the conversation lock to the write lock to the semaphore sits in
   * no queue for a moment, so `queued` alone let a newcomer past a full cap (CON-3).
   */
  private pendingAdmitted = 0;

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
    return this.semaphore.queued + this.writeWorkspaceMutex.queued + this.conversationMutex.queued;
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
    const semPos = this.semaphore.queuePosition(id);
    if (semPos !== undefined) return semPos;
    const mutexWaiters = [
      ...this.writeWorkspaceMutex.queuedWaiters(),
      ...this.conversationMutex.queuedWaiters(),
    ].sort((a, b) => a.seq - b.seq);
    const idx = mutexWaiters.findIndex((w) => w.id === id);
    return idx >= 0 ? this.semaphore.queued + idx + 1 : undefined;
  }

  run<T>(
    conversationId: string | undefined,
    fn: () => Promise<T>,
    signalOrOpts?: AbortSignal | AdmissionRunOptions,
  ): Promise<T> {
    const opts: AdmissionRunOptions =
      signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const writeKeys = opts.writeLockKeys?.length
      ? opts.writeLockKeys
      : opts.writeLockKey
        ? [opts.writeLockKey]
        : undefined;
    const hasTimeout = opts.queueWaitTimeoutMs !== undefined && opts.queueWaitTimeoutMs > 0;
    const deadline = hasTimeout ? Date.now() + opts.queueWaitTimeoutMs! : undefined;
    const configuredWaitSec = hasTimeout
      ? Math.max(1, Math.round(opts.queueWaitTimeoutMs! / 1000))
      : 0;
    let admittedToQueue = false;
    let started = false;
    const leaveQueue = () => {
      if (admittedToQueue && !started) this.pendingAdmitted--;
      started = true;
    };
    const checkQueueCapacity = () => {
      if (admittedToQueue) return;
      if (this.maxQueueDepth !== undefined && this.pendingAdmitted >= this.maxQueueDepth) {
        throw new QueueFullError(this.maxQueueDepth, this.inFlight, this.pendingAdmitted);
      }
      admittedToQueue = true;
      this.pendingAdmitted++;
    };
    const timeoutContext = () => ({
      waitedSec: configuredWaitSec,
      inFlight: this.inFlight,
      queued: this.queued,
    });
    const start = () => {
      // A lock or slot granted after this run's queue deadline (its timer not yet
      // fired) must not start it. Rejecting here releases the slot it was handed.
      // An uncontended run never queued, so it always starts (PR #102 review).
      if (admittedToQueue && deadline !== undefined && Date.now() >= deadline) {
        leaveQueue();
        return Promise.reject(queueTimeoutError(timeoutContext()));
      }
      leaveQueue();
      return fn();
    };
    const remainingWaitMs = (): number | undefined =>
      deadline !== undefined ? Math.max(0, deadline - Date.now()) : undefined;
    const nextStageOpts = (): KeyedMutexRunOptions => {
      const waitMs = remainingWaitMs();
      return {
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(waitMs !== undefined ? { queueWaitTimeoutMs: waitMs } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        seq: ++this.waiterSeq,
        onBeforeQueue: checkQueueCapacity,
        ...(hasTimeout ? { timeoutContext } : {}),
      };
    };
    const runInSem = () => {
      const waitMs = remainingWaitMs();
      return this.semaphore.run(start, {
        ...(opts.lane ? { lane: opts.lane } : {}),
        ...(opts.priority ? { priority: opts.priority } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(waitMs !== undefined ? { queueWaitTimeoutMs: waitMs } : {}),
        ...(opts.id ? { id: opts.id } : {}),
        checkQueueCapacity,
        ...(hasTimeout ? { timeoutContext } : {}),
      });
    };
    const runWithWriteLock = () =>
      writeKeys ? this.writeWorkspaceMutex.run(writeKeys, runInSem, nextStageOpts()) : runInSem();
    const admitted = conversationId
      ? this.conversationMutex.run(conversationId, runWithWriteLock, nextStageOpts())
      : runWithWriteLock();
    // A waiter that times out, aborts or is refused leaves the count too.
    return admitted.finally(leaveQueue);
  }
}
