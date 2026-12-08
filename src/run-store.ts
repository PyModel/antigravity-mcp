import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { cacheDir } from "./cooldown-store.js";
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

export interface RunRecord {
  runId: string;
  pid: number;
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
function healStaleRecord(rec: RunRecord): RunRecord {
  if (!isTerminalState(rec.state) && rec.pid !== process.pid && !isPidAlive(rec.pid)) {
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
  private writesSincePrune = 0;

  constructor(
    dir: string = runsDir(),
    opts: { retentionHours?: number; maxRecords?: number } = {},
  ) {
    this.dir = dir;
    this.retentionMs = (opts.retentionHours ?? DEFAULT_RETENTION_HOURS) * 3_600_000;
    this.maxRecords = opts.maxRecords ?? DEFAULT_MAX_RECORDS;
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
        renameSync(tmp, file);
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
      return healStaleRecord(parsed);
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
    const all = this.list(this.maxRecords * 2);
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
  }
}

export class MemoryRunStore implements RunStore {
  private readonly map = new Map<string, RunRecord>();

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
    for (const rec of this.list(500)) {
      if (rec.idempotencyKey === key && rec.state !== "cancelled") return rec;
    }
    return null;
  }

  findModelBySession(sessionId: string): string | undefined {
    for (const rec of this.list(500)) {
      if (rec.sessionId === sessionId && rec.model) return rec.model;
    }
    return undefined;
  }

  prune(): void {
    // Bounded by test lifetime.
  }
}
