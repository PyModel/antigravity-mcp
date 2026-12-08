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
}

export interface RunStore {
  save(record: RunRecord): void;
  get(runId: string): RunRecord | null;
  list(limit?: number): RunRecord[];
  findByIdempotencyKey(key: string): RunRecord | null;
  findModelBySession(sessionId: string): string | undefined;
  prune(now?: number): void;
}

const SAFE_RUN_ID = /^run_[a-z0-9_-]{4,64}$/i;
const DEFAULT_RETENTION_HOURS = 168;
const DEFAULT_MAX_RECORDS = 500;
const TMP_STALE_MS = 60_000;
const TMP_PID_RE = /\.json\.(\d+)\.[a-f0-9]+\.tmp$/i;

/** Per-process boot identifier so crashed records from a recycled PID still heal. */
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

/** Normalizes active records left behind by a dead MCP server process. */
function healStaleRecord(rec: RunRecord, currentBootId: string = PROCESS_BOOT_ID): RunRecord {
  if (isTerminalState(rec.state)) return rec;
  const samePidWrongBoot = rec.pid === process.pid && rec.bootId !== currentBootId;
  const deadOtherPid = rec.pid !== process.pid && !isPidAlive(rec.pid);
  if (samePidWrongBoot || deadOtherPid) {
    return {
      ...rec,
      state: "interrupted",
      error:
        rec.error ??
        `Owning antigravity-mcp server process (pid ${rec.pid}) exited before this run finished.`,
      finishedReason: rec.finishedReason ?? "server_exited",
    };
  }
  return rec;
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
  private readonly retentionMs: number;
  private readonly maxRecords: number;
  private readonly bootId: string;
  private readonly renameOpts: RenameAtomicOptions | undefined;
  private writesSincePrune = 0;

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
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(record), { encoding: "utf8", mode: 0o600 });
        renameAtomicSync(tmp, file, this.renameOpts);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      if (++this.writesSincePrune >= 25) {
        this.writesSincePrune = 0;
        this.prune();
      }
    } catch {
      // Read-only cache directory degrades cleanly without breaking delegation.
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

  list(limit = 50): RunRecord[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    const out: RunRecord[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const runId = name.slice(0, -5);
      const rec = this.get(runId);
      if (rec) out.push(rec);
    }
    out.sort((a, b) => b.enqueuedAt - a.enqueuedAt);
    return out.slice(0, Math.max(1, limit));
  }

  findByIdempotencyKey(key: string): RunRecord | null {
    const all = this.list(this.maxRecords);
    return all.find((r) => r.idempotencyKey === key && r.state !== "cancelled") ?? null;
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
      if (!name.endsWith(".tmp")) continue;
      const full = path.join(this.dir, name);
      const pidMatch = TMP_PID_RE.exec(name);
      const tmpPid = pidMatch ? Number(pidMatch[1]) : undefined;
      let stale = tmpPid !== undefined && tmpPid !== process.pid && !isPidAlive(tmpPid);
      if (!stale) {
        try {
          stale = now - statSync(full).mtimeMs >= TMP_STALE_MS;
        } catch {
          stale = false;
        }
      }
      if (stale) rmSync(full, { force: true });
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

  findByIdempotencyKey(key: string): RunRecord | null {
    for (const rec of this.list(this.maxRecords)) {
      if (rec.idempotencyKey === key && rec.state !== "cancelled") return rec;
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
