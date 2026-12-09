import type { SteerRecord } from "./steering.js";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { cacheDir, renameAtomicSync, type RenameAtomicOptions } from "./cooldown-store.js";
import type { AgyUsage, DeniedAction } from "./envelope.js";
import type { Lane, Priority } from "./concurrency.js";
import type { ReadOnlyState } from "./delegation-types.js";

export type RunState =
  "queued" | "running" | "completed" | "failed" | "timed_out" | "cancelled" | "interrupted";

export interface ChangedFile {
  path: string;
  status: "added" | "modified" | "deleted" | "mode_changed";
  beforeHash?: string;
  afterHash?: string;
  beforeSize?: number;
  afterSize?: number;
  gitignored?: boolean;
}

export interface WriteSummary {
  changedFiles: ChangedFile[];
  totalChanged: number;
  truncated?: boolean;
  backupDir?: string;
  scope?: string;
  scopeViolations?: string[];
  reason?: string;
}

export interface FanoutLegRecord {
  label: string;
  runId?: string;
  model?: string;
  state: "queued" | "running" | "completed" | "failed" | "timed_out";
  tokens?: number;
  sessionId?: string;
  error?: string;
}

export interface FanoutSummary {
  total: number;
  completed: number;
  answered: number;
  legs: FanoutLegRecord[];
}

export interface RunRecord {
  runId: string;
  pid: number;
  bootId?: string;
  state: RunState;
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
  enqueuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  output?: string;
  partialOutput?: string;
  error?: string;
  finishedReason?: string;
  timedOut?: boolean;
  attempts?: string[];
  note?: string;
  usage?: AgyUsage;
  usageKnown?: boolean;
  numTurns?: number;
  warm?: boolean;
  redactions?: number;
  truncatedFrom?: number;
  deniedActions?: DeniedAction[];
  structuredOutput?: unknown;
  readOnly?: ReadOnlyState;
  wroteInReadOnlyMode?: boolean;
  writableDirs?: string[];
  writeSummary?: WriteSummary;
  briefPrecedence?: boolean;
  continuation?: { requested: string; resumed: boolean };
  fanout?: FanoutSummary;
  /**
   * Set on a delegate_many parent. Replay by idempotency key matches only records
   * of the same role: a leg saved by an older version, or a single delegation,
   * can share the key and tool name but is not the parent (PR #102 review).
   */
  fanoutParent?: true;
  /** Steering messages sent with `steer_run`: scrubbed text and whether each reached agy. */
  steering?: SteerRecord[];
}

/**
 * True when `rec` plays the role a lookup asked for. A parent saved before
 * `fanoutParent` existed is known by its fan-out summary, which only a parent
 * carries; a leg of the same tool name has none.
 */
export function sameRunRole(rec: RunRecord, fanoutParent: boolean): boolean {
  const legacyParent =
    rec.fanoutParent === undefined && rec.fanout !== undefined && rec.tool === "delegate_many";
  return (rec.fanoutParent === true || legacyParent) === fanoutParent;
}

/**
 * Whether a record's usage is the run's whole spend. A finished run that never
 * said so did not report it all; a run still going counts what it has so far.
 * Every consumer reads it here, so get_run, agy_status and the spend table agree.
 */
export function recordUsageKnown(rec: RunRecord): boolean {
  return rec.usageKnown ?? (rec.state === "completed" || !isTerminalState(rec.state));
}

export interface RunStore {
  save(record: RunRecord): void;
  get(runId: string): RunRecord | null;
  list(limit?: number): RunRecord[];
  findByIdempotencyKey(key: string, fanoutParent?: boolean): RunRecord | null;
  findModelBySession(sessionId: string): string | undefined;
  prune(now?: number): void;
}

const SAFE_RUN_ID = /^run_[a-z0-9_-]{4,64}$/i;
const DEFAULT_RETENTION_HOURS = 168;
const DEFAULT_MAX_RECORDS = 500;
/**
 * Bound on the file bytes of cached parsed records. At the record cap with
 * 50,000-char outputs an unbounded cache held 25.7 MB of heap; this holds
 * 16.8 MB. 500 records of 2-50 KB outputs (about 13 MB) still fit whole, and
 * records past the budget are parsed on every read.
 */
export const CACHE_BYTE_BUDGET = 16 * 1024 * 1024;
const TMP_STALE_MS = 60_000;
/**
 * A temporary file whose owner still looks alive is reaped only past this age:
 * a write and rename take milliseconds, and a PID reused by an unrelated process
 * must not keep a leftover file forever.
 */
const TMP_LIVE_OWNER_STALE_MS = 10 * 60_000;
/** Exactly the temporary name `save` writes: `<runId>.json.<pid>.<8 hex>.tmp`. */
const TMP_PID_RE = /^[A-Za-z0-9_-]+\.json\.(\d+)\.[a-f0-9]{8}\.tmp$/;

/** Freezes a parsed record so a returned alias cannot change the cached copy. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

interface CachedRecord {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  /** Parsed, validated, deep-frozen, before healing (pid liveness changes over time). */
  rec: RunRecord;
}

/**
 * Per-process boot identifier. It heals a crashed record whose PID was recycled
 * by this very server. A PID recycled by another live process still reads as a
 * live owner, so such a record stays `running` until pruned (RUN-4, open: telling
 * them apart needs an owner lease or a cross-platform process start-time read).
 */
export const PROCESS_BOOT_ID = randomBytes(8).toString("hex");

export function makeRunId(now = Date.now()): string {
  const ts = now.toString(36);
  const rand = randomBytes(4).toString("hex");
  return `run_${ts}_${rand}`;
}

export function isValidRunId(id: string): boolean {
  return SAFE_RUN_ID.test(id);
}

export function isTerminalState(state: RunState): boolean {
  return state !== "queued" && state !== "running";
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** A run that ends without running its turn out drops every steer still pending. */
export function dropPendingSteers(
  log: SteerRecord[] | undefined,
  reason: string,
): SteerRecord[] | undefined {
  if (!log?.some((s) => s.status === "pending")) return log;
  return log.map((s) => (s.status === "pending" ? { ...s, status: "dropped", reason } : s));
}

/** Normalizes active records left behind by a dead MCP server process. */
function healStaleRecord(rec: RunRecord, currentBootId: string = PROCESS_BOOT_ID): RunRecord {
  if (isTerminalState(rec.state)) return rec;
  const samePidWrongBoot = rec.pid === process.pid && rec.bootId !== currentBootId;
  const deadOtherPid = rec.pid !== process.pid && !isPidAlive(rec.pid);
  if (samePidWrongBoot || deadOtherPid) {
    return {
      ...rec,
      ...(rec.fanout
        ? {
            fanout: settleLegs(
              rec.fanout,
              "Interrupted: the owning server exited before this leg finished.",
            ),
          }
        : {}),
      ...(rec.steering
        ? { steering: dropPendingSteers(rec.steering, "the bridge process running it exited")! }
        : {}),
      state: "interrupted",
      error:
        rec.error ??
        `Owning antigravity-mcp server process (pid ${rec.pid}) exited before this run finished.`,
      finishedReason: rec.finishedReason ?? "server_exited",
    };
  }
  return rec;
}

/** Legs still queued or running when the owner died will never finish. */
/** Fails every leg still queued or running, so a settled parent has no live legs. */
export function settleLegs(fanout: FanoutSummary, error: string): FanoutSummary {
  const legs = fanout.legs.map((leg) =>
    leg.state === "queued" || leg.state === "running"
      ? { ...leg, state: "failed" as const, error: leg.error ?? error }
      : leg,
  );
  return { ...fanout, legs, completed: legs.length };
}

export function runsDir(env: Record<string, string | undefined> = process.env): string {
  return env.AGY_RUN_STORE_DIR || path.join(cacheDir(env), "runs");
}

/**
 * Atomic file-backed run registry shared across restarts and MCP sessions.
 *
 * Each run lives in `<dir>/<runId>.json` (0600 inside 0700 dir). Writes go to a
 * unique temp file and rename atomically so readers never see partial JSON.
 */
export class FileRunStore implements RunStore {
  private readonly dir: string;
  private saveFailureReported = false;
  private readonly retentionMs: number;
  private readonly maxRecords: number;
  private readonly bootId: string;
  private readonly renameOpts: RenameAtomicOptions | undefined;
  private writesSincePrune = 0;
  /**
   * Parsed records keyed by file name, validated against the file's identity on
   * every list. Writers replace a record by renaming a new temp file over it,
   * so a rewrite always changes the inode; size and both times guard the rest.
   * Other server processes share the directory, so nothing is trusted without
   * that per-file check.
   */
  private readonly cache = new Map<string, CachedRecord>();
  /** File bytes behind the cached records; parsing past the budget is not cached. */
  private cachedBytes = 0;

  private dropCached(name: string): void {
    const hit = this.cache.get(name);
    if (!hit) return;
    this.cachedBytes -= hit.size;
    this.cache.delete(name);
  }

  constructor(
    dir: string = runsDir(),
    opts: {
      retentionHours?: number;
      maxRecords?: number;
      bootId?: string;
      renameOpts?: RenameAtomicOptions;
    } = {},
  ) {
    this.dir = dir;
    this.renameOpts = opts.renameOpts;
    this.retentionMs = (opts.retentionHours ?? DEFAULT_RETENTION_HOURS) * 3_600_000;
    this.maxRecords = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
    this.bootId = opts.bootId ?? PROCESS_BOOT_ID;
  }

  private fileFor(runId: string): string | null {
    if (!isValidRunId(runId)) return null;
    return path.join(this.dir, `${runId}.json`);
  }

  save(record: RunRecord): void {
    const file = this.fileFor(record.runId);
    if (!file) return;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.dir, 0o700);
      } catch {
        // best effort on non-POSIX filesystems
      }
      const writeOnce = () => {
        const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        try {
          writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
          renameAtomicSync(tmp, file, this.renameOpts);
        } catch (err) {
          rmSync(tmp, { force: true });
          throw err;
        }
      };
      try {
        writeOnce();
      } catch (err) {
        // A writer stopped between its write and rename for longer than
        // TMP_LIVE_OWNER_STALE_MS can find its temporary file reaped: write again.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        writeOnce();
      }
      if (++this.writesSincePrune >= 25) {
        this.writesSincePrune = 0;
        this.prune();
      }
    } catch (err) {
      // Read-only cache directory degrades cleanly without breaking delegation,
      // but says so once rather than losing records without a word.
      if (!this.saveFailureReported) {
        this.saveFailureReported = true;
        const code = (err as NodeJS.ErrnoException).code ?? String(err);
        console.error(`antigravity-mcp: run records are not being saved in ${this.dir} (${code}).`);
      }
    }
  }

  get(runId: string): RunRecord | null {
    const file = this.fileFor(runId);
    if (!file) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
      if (!parsed || typeof parsed !== "object" || parsed.runId !== runId) return null;
      return healStaleRecord(parsed, this.bootId);
    } catch {
      return null;
    }
  }

  /** Parsed record for one file name, from the cache when the file is unchanged. Pre-heal, frozen. */
  private cachedRecord(name: string): RunRecord | null {
    const runId = name.slice(0, -5);
    const file = this.fileFor(runId);
    if (!file) return null;
    let st;
    try {
      st = statSync(file);
    } catch {
      this.dropCached(name);
      return null;
    }
    const hit = this.cache.get(name);
    if (
      hit &&
      hit.ino === st.ino &&
      hit.size === st.size &&
      hit.mtimeMs === st.mtimeMs &&
      hit.ctimeMs === st.ctimeMs
    ) {
      return hit.rec;
    }
    this.dropCached(name);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as RunRecord;
      if (!parsed || typeof parsed !== "object" || parsed.runId !== runId) return null;
      const rec = deepFreeze(parsed);
      if (this.cachedBytes + st.size > CACHE_BYTE_BUDGET) return rec;
      this.cachedBytes += st.size;
      this.cache.set(name, {
        ino: st.ino,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
        rec,
      });
      return rec;
    } catch {
      return null;
    }
  }

  list(limit = 50): RunRecord[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      this.cache.clear();
      this.cachedBytes = 0;
      return [];
    }
    const present = new Set<string>();
    const out: RunRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      present.add(name);
      const rec = this.cachedRecord(name);
      if (rec) out.push(rec);
    }
    for (const name of this.cache.keys()) if (!present.has(name)) this.dropCached(name);
    out.sort((a, b) => b.enqueuedAt - a.enqueuedAt);
    // Heal after the cut: healing never changes enqueuedAt, so the order is unaffected.
    return out.slice(0, Math.max(1, limit)).map((rec) => {
      const healed = healStaleRecord(rec, this.bootId);
      return healed === rec ? { ...rec } : healed;
    });
  }

  findByIdempotencyKey(key: string, fanoutParent = false): RunRecord | null {
    const all = this.list(this.maxRecords);
    return (
      all.find(
        (r) => r.idempotencyKey === key && r.state !== "cancelled" && sameRunRole(r, fanoutParent),
      ) ?? null
    );
  }

  findModelBySession(sessionId: string): string | undefined {
    const all = this.list(this.maxRecords);
    for (const rec of all) {
      if (rec.sessionId === sessionId && rec.model) return rec.model;
    }
    return undefined;
  }

  prune(now = Date.now()): void {
    const all = this.list(Number.MAX_SAFE_INTEGER);
    const cutoff = now - this.retentionMs;
    let keptTerminal = 0;
    for (const rec of all) {
      if (!isTerminalState(rec.state)) continue;
      const stamp = rec.finishedAt ?? rec.enqueuedAt;
      keptTerminal++;
      if (stamp < cutoff || keptTerminal > this.maxRecords) {
        const file = this.fileFor(rec.runId);
        if (file) rmSync(file, { force: true });
      }
    }
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      // Only save's own temporary files; anything else in the directory is not ours.
      const pidMatch = TMP_PID_RE.exec(name);
      if (!pidMatch) continue;
      const tmpPid = Number(pidMatch[1]);
      // A live owner may be paused between write and rename: its file is reaped
      // only once far older than any write. A dead-looking owner may only live in
      // another PID namespace (a container sharing the directory), so it must also
      // be old (PR #102 review).
      const ownerAlive = tmpPid !== process.pid && isPidAlive(tmpPid);
      const full = path.join(this.dir, name);
      let old = false;
      try {
        old = now - statSync(full).mtimeMs >= (ownerAlive ? TMP_LIVE_OWNER_STALE_MS : TMP_STALE_MS);
      } catch {
        old = false;
      }
      if (old) rmSync(full, { force: true });
    }
  }
}

export class MemoryRunStore implements RunStore {
  private readonly map = new Map<string, RunRecord>();
  private readonly retentionMs: number;
  private readonly maxRecords: number;

  constructor(opts: { retentionHours?: number; maxRecords?: number } = {}) {
    this.retentionMs = (opts.retentionHours ?? DEFAULT_RETENTION_HOURS) * 3_600_000;
    this.maxRecords = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
  }

  save(record: RunRecord): void {
    this.map.set(record.runId, structuredClone(record));
  }

  get(runId: string): RunRecord | null {
    const rec = this.map.get(runId);
    return rec ? structuredClone(rec) : null;
  }

  list(limit = 50): RunRecord[] {
    return [...this.map.values()]
      .sort((a, b) => b.enqueuedAt - a.enqueuedAt)
      .slice(0, Math.max(1, limit))
      .map((r) => structuredClone(r));
  }

  findByIdempotencyKey(key: string, fanoutParent = false): RunRecord | null {
    for (const rec of this.list(this.maxRecords)) {
      if (rec.idempotencyKey === key && rec.state !== "cancelled" && sameRunRole(rec, fanoutParent))
        return rec;
    }
    return null;
  }

  findModelBySession(sessionId: string): string | undefined {
    for (const rec of this.list(this.maxRecords)) {
      if (rec.sessionId === sessionId && rec.model) return rec.model;
    }
    return undefined;
  }

  prune(now = Date.now()): void {
    const all = this.list(Number.MAX_SAFE_INTEGER);
    const cutoff = now - this.retentionMs;
    let keptTerminal = 0;
    for (const rec of all) {
      if (!isTerminalState(rec.state)) continue;
      const stamp = rec.finishedAt ?? rec.enqueuedAt;
      keptTerminal++;
      if (stamp < cutoff || keptTerminal > this.maxRecords) {
        this.map.delete(rec.runId);
      }
    }
  }
}
