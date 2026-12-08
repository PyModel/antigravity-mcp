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
    if (
      opts.queueWaitTimeoutMs !== undefined &&
      opts.queueWaitTimeoutMs <= 0 &&
      opts.timeoutContext
    ) {
      const ctx = opts.timeoutContext();
      throw new QueueWaitTimeoutError(ctx.waitedSec, ctx.inFlight, ctx.queued);
    }
    if (opts.checkQueueCapacity) {
      opts.checkQueueCapacity();
    } else if (this.maxQueueDepth !== undefined && this.waiting.length >= this.maxQueueDepth) {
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
          const ctx = opts.timeoutContext?.();
          reject(
            new QueueWaitTimeoutError(
              ctx?.waitedSec ?? Math.max(1, Math.round(waitMs / 1000)),
              ctx?.inFlight ?? this.inFlight,
              ctx?.queued ?? this.waiting.length,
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

export interface KeyedMutexRunOptions {
  signal?: AbortSignal;
  queueWaitTimeoutMs?: number;
  id?: string;
  seq?: number;
  onBeforeQueue?: () => void;
  timeoutContext?: () => { waitedSec: number; inFlight: number; queued: number };
}

interface MutexWaiter {
  readonly id?: string;
  readonly seq: number;
  readonly wake: () => void;
}

interface KeyedLockEntry {
  held: boolean;
  waiters: MutexWaiter[];
}

/** One mutex per key, created on demand and dropped when nothing holds it. */
export class KeyedMutex {
  private readonly locks = new Map<string, KeyedLockEntry>();
  private seq = 0;

  get held(): number {
    return this.locks.size;
  }

  get queued(): number {
    let total = 0;
    for (const entry of this.locks.values()) total += entry.waiters.length;
    return total;
  }

  queuedWaiters(): { id?: string; seq: number }[] {
    const out: { id?: string; seq: number }[] = [];
    for (const entry of this.locks.values()) {
      for (const w of entry.waiters) {
        out.push({ ...(w.id ? { id: w.id } : {}), seq: w.seq });
      }
    }
    return out;
  }

  private releaseOnce(key: string, entry: KeyedLockEntry): Release {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = entry.waiters.shift();
      if (next) {
        next.wake();
      } else {
        entry.held = false;
        if (this.locks.get(key) === entry) this.locks.delete(key);
      }
    };
  }

  private async acquire(key: string, opts: KeyedMutexRunOptions = {}): Promise<Release> {
    const { signal } = opts;
    if (signal?.aborted) throw new AbortError();
    const existing = this.locks.get(key);
    if (!existing) {
      const entry: KeyedLockEntry = { held: true, waiters: [] };
      this.locks.set(key, entry);
      return this.releaseOnce(key, entry);
    }
    if (
      opts.queueWaitTimeoutMs !== undefined &&
      opts.queueWaitTimeoutMs <= 0 &&
      opts.timeoutContext
    ) {
      const ctx = opts.timeoutContext();
      throw new QueueWaitTimeoutError(ctx.waitedSec, ctx.inFlight, ctx.queued);
    }
    opts.onBeforeQueue?.();

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: MutexWaiter = {
        ...(opts.id ? { id: opts.id } : {}),
        seq: opts.seq ?? ++this.seq,
        wake: () => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        },
      };
      const removeWaiter = () => {
        const idx = existing.waiters.indexOf(waiter);
        if (idx >= 0) existing.waiters.splice(idx, 1);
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
          const ctx = opts.timeoutContext?.();
          reject(
            new QueueWaitTimeoutError(
              ctx?.waitedSec ?? Math.max(1, Math.round(waitMs / 1000)),
              ctx?.inFlight ?? this.held,
              ctx?.queued ?? this.queued,
            ),
          );
        }, waitMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      existing.waiters.push(waiter);
    });
    return this.releaseOnce(key, existing);
  }

  async run<T>(
    key: string,
    fn: () => Promise<T>,
    signalOrOpts?: AbortSignal | KeyedMutexRunOptions,
  ): Promise<T> {
    const opts: KeyedMutexRunOptions =
      signalOrOpts instanceof AbortSignal ? { signal: signalOrOpts } : (signalOrOpts ?? {});
    const release = await this.acquire(key, opts);
    try {
      if (opts.signal?.aborted) throw new AbortError();
      return await fn();
    } finally {
      release();
    }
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

function rootSetsOverlap(a: readonly string[], b: readonly string[]): boolean {
  for (const x of a) {
    for (const y of b) {
      if (pathsOverlap(x, y)) return true;
    }
  }
  return false;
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
      if (rootSetsOverlap(roots, held)) return false;
    }
    for (const w of this.waiting) {
      if (rootSetsOverlap(roots, w.roots)) return false;
    }
    return true;
  }

  private drainWaiting(): void {
    for (let i = 0; i < this.waiting.length;) {
      const w = this.waiting[i]!;
      let blocked = false;
      for (const held of this.active) {
        if (rootSetsOverlap(w.roots, held)) {
          blocked = true;
          break;
        }
      }
      if (!blocked) {
        for (let j = 0; j < i; j++) {
          if (rootSetsOverlap(w.roots, this.waiting[j]!.roots)) {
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
    if (
      opts.queueWaitTimeoutMs !== undefined &&
      opts.queueWaitTimeoutMs <= 0 &&
      opts.timeoutContext
    ) {
      const ctx = opts.timeoutContext();
      throw new QueueWaitTimeoutError(ctx.waitedSec, ctx.inFlight, ctx.queued);
    }
    opts.onBeforeQueue?.();

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      let done = false;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: OverlapWaiter = {
        ...(opts.id ? { id: opts.id } : {}),
        seq: opts.seq ?? ++this.seq,
        roots: keySet,
        wake: () => {
          if (done) return;
          done = true;
          cleanup();
          resolve();
        },
      };
      const removeWaiter = () => {
        const idx = this.waiting.indexOf(waiter);
        if (idx >= 0) {
          this.waiting.splice(idx, 1);
          this.drainWaiting();
        }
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
          const ctx = opts.timeoutContext?.();
          reject(
            new QueueWaitTimeoutError(
              ctx?.waitedSec ?? Math.max(1, Math.round(waitMs / 1000)),
              ctx?.inFlight ?? this.held,
              ctx?.queued ?? this.queued,
            ),
          );
        }, waitMs);
        timer.unref?.();
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
    });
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
    const checkQueueCapacity = () => {
      if (admittedToQueue) return;
      if (this.maxQueueDepth !== undefined && this.queued >= this.maxQueueDepth) {
        throw new QueueFullError(this.maxQueueDepth, this.inFlight, this.queued);
      }
      admittedToQueue = true;
    };
    const remainingWaitMs = (): number | undefined =>
      deadline !== undefined ? Math.max(0, deadline - Date.now()) : undefined;
    const timeoutContext = () => ({
      waitedSec: configuredWaitSec,
      inFlight: this.inFlight,
      queued: this.queued,
    });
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
      return this.semaphore.run(fn, {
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
    return conversationId
      ? this.conversationMutex.run(conversationId, runWithWriteLock, nextStageOpts())
      : runWithWriteLock();
  }
}
