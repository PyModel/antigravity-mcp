import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { CooldownClearOptions, CooldownSource, CooldownStore } from "./quota.js";
import { CooldownClears, type CooldownGuard, modelHash } from "./cooldown-clears.js";
import { LEGACY_SERVER_NAME, SERVER_NAME } from "./identity.js";

export interface RenameAtomicOptions {
  platform?: NodeJS.Platform;
  rename?: (from: string, to: string) => void;
  sleepMs?: (ms: number) => void;
  maxAttempts?: number;
  baseDelayMs?: number;
}

const WIN_RETRYABLE_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(sleepBuf, 0, 0, ms);
}

/**
 * Renames `from` over `to`, retrying briefly on Windows when antivirus or
 * search indexers transiently hold the target with EPERM/EACCES/EBUSY.
 */
export function renameAtomicSync(from: string, to: string, opts: RenameAtomicOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const doRename = opts.rename ?? renameSync;
  if (platform !== "win32") {
    doRename(from, to);
    return;
  }
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 5);
  const baseDelayMs = opts.baseDelayMs ?? 15;
  const sleep = opts.sleepMs ?? sleepSyncMs;
  for (let attempt = 1; ; attempt++) {
    try {
      doRename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (attempt >= maxAttempts || !code || !WIN_RETRYABLE_RENAME_CODES.has(code)) {
        throw err;
      }
      sleep(baseDelayMs * attempt);
    }
  }
}

/** `$XDG_CACHE_HOME/antigravity-mcp`, or `~/.cache/antigravity-mcp`. */
export function cacheDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), SERVER_NAME);
}

export function legacyCacheDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.XDG_CACHE_HOME || path.join(homedir(), ".cache"), LEGACY_SERVER_NAME);
}

function parse(raw: string): Record<string, number> {
  const v: unknown = JSON.parse(raw);
  if (typeof v !== "object" || v === null) return {};
  return Object.fromEntries(
    Object.entries(v as Record<string, unknown>).filter(
      (e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
    ),
  );
}

const RECORD_FILE_RE = /^([a-f0-9]{64}\.\+?)([\d.e+-]+)\.json$/;

function parseRecordUntil(file: string): number | undefined {
  const match = RECORD_FILE_RE.exec(file);
  if (!match) return undefined;
  const until = Number(match[2]);
  return Number.isFinite(until) ? until : undefined;
}

// Keep the model hash and numeric expiry readable and clearable by v2.14.2.
// A leading plus marks a direct reset without changing the numeric value.
// This leaves a distinct immutable file for an estimate with the same expiry.
function recordKey(model: string, source: CooldownSource): string {
  const hash = modelHash(model);
  return source === "model_backoff" ? hash + ".+" : hash + ".";
}

interface CachedCooldownFile {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  entries: Record<string, number>;
}

/** Both sets of cooldowns, keeping the later expiry where they disagree. */
function merge(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [model, until] of Object.entries(b)) {
    if (until > (out[model] ?? 0)) out[model] = until;
  }
  return out;
}

/**
 * Cooldowns on disk, shared by every MCP client on the machine.
 *
 * A `Resets in 96h53m25s` lockout has to outlive the process that discovered it;
 * in memory it evaporated on restart and each client re-burned a call to learn
 * the same thing.
 *
 * Each model/expiry pair has its own immutable record. Concurrent writers
 * cannot replace each other's snapshots: load takes the maximum expiry across
 * records. A temporary file is atomically renamed only to an identical record
 * key, and cleanup removes expired records only. The older cooldowns.json is
 * still read for compatibility, but is never rewritten by this implementation.
 * The previous product's cache is also read on every load, taking the later
 * expiry across both directories. Writes and expiration cleanup only touch
 * the new directory. Explicit directories remain isolated unless a legacy
 * directory is also supplied.
 * An unwritable cache degrades to in-process cooldowns.
 */
export class FileCooldownStore implements CooldownStore {
  private readonly readDirs: string[];
  private readonly recordsDir: string;
  private readonly clears: CooldownClears;
  private readonly pending = new Map<
    string,
    { model: string; until: number; source: CooldownSource; guard: CooldownGuard }
  >();
  private readonly fileCache = new Map<string, CachedCooldownFile>();
  private cachedDisk: Record<string, number> | undefined;

  constructor(
    dir?: string,
    legacyDir?: string,
    private readonly renameOpts?: RenameAtomicOptions,
  ) {
    const currentDir = dir ?? cacheDir();
    const previousDir = legacyDir ?? (dir === undefined ? legacyCacheDir() : undefined);
    this.readDirs = [...new Set([currentDir, ...(previousDir === undefined ? [] : [previousDir])])];
    this.recordsDir = path.join(currentDir, "cooldowns.d");
    this.clears = new CooldownClears(path.join(currentDir, "cooldown-clears.d"));
  }

  private read(file: string): Record<string, number> {
    try {
      return parse(readFileSync(file, "utf8"));
    } catch {
      return {};
    }
  }

  private readCached(
    file: string,
  ):
    | { exists: false; changed: boolean }
    | { exists: true; entries: Record<string, number>; changed: boolean } {
    let st;
    try {
      st = statSync(file);
    } catch {
      return { exists: false, changed: this.fileCache.delete(file) };
    }
    const hit = this.fileCache.get(file);
    if (
      hit &&
      hit.ino === st.ino &&
      hit.size === st.size &&
      hit.mtimeMs === st.mtimeMs &&
      hit.ctimeMs === st.ctimeMs
    ) {
      return { exists: true, entries: hit.entries, changed: false };
    }
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      this.fileCache.delete(file);
      return { exists: false, changed: true };
    }
    let entries: Record<string, number>;
    try {
      entries = parse(raw);
    } catch {
      entries = {};
    }
    this.fileCache.set(file, {
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      entries,
    });
    return { exists: true, entries, changed: true };
  }

  private records(dir: string = this.recordsDir): string[] {
    try {
      return readdirSync(dir).filter((file) => RECORD_FILE_RE.test(file));
    } catch {
      return [];
    }
  }

  private fromDisk(): Record<string, number> {
    const present = new Set<string>();
    const chunks: Record<string, number>[] = [];
    let changed = this.cachedDisk === undefined;

    for (const dir of this.readDirs) {
      const snapshot = path.join(dir, "cooldowns.json");
      const snapRes = this.readCached(snapshot);
      if (snapRes.exists) {
        present.add(snapshot);
        chunks.push(snapRes.entries);
      }
      if (snapRes.changed) changed = true;

      const recordsDir = path.join(dir, "cooldowns.d");
      for (const file of this.records(recordsDir)) {
        const full = path.join(recordsDir, file);
        const recRes = this.readCached(full);
        if (recRes.exists) {
          present.add(full);
          chunks.push(recRes.entries);
        }
        if (recRes.changed) changed = true;
      }
    }

    for (const cachedPath of this.fileCache.keys()) {
      if (!present.has(cachedPath)) {
        this.fileCache.delete(cachedPath);
        changed = true;
      }
    }

    if (!changed && this.cachedDisk !== undefined) return this.cachedDisk;

    let entries: Record<string, number> = {};
    for (const chunk of chunks) entries = merge(entries, chunk);
    this.cachedDisk = entries;
    return entries;
  }

  observe(): CooldownGuard {
    return this.clears.observe();
  }

  private discardCleared(): void {
    for (const [file, { model, until, source, guard }] of this.pending)
      if (!guard(model, until, source)) this.pending.delete(file);
  }

  load(): Record<string, number> {
    this.discardCleared();
    const entries = { ...this.fromDisk() };
    for (const { model, until } of this.pending.values()) {
      if (until > (entries[model] ?? 0)) entries[model] = until;
    }
    return entries;
  }

  record(
    model: string,
    until: number,
    now: number,
    source: CooldownSource,
    guard?: CooldownGuard,
  ): void {
    this.queue(model, until, source, guard);
    this.flush(now);
  }

  save(entries: Record<string, number>, now: number): void {
    const guard = this.observe();
    for (const [model, until] of Object.entries(entries))
      this.queue(model, until, "estimate", guard);
    this.flush(now);
  }

  private queue(
    model: string,
    until: number,
    source: CooldownSource,
    guard = this.observe(),
  ): void {
    if (!Number.isFinite(until) || until <= 0 || !guard(model, until, source)) return;
    // A selective peer clear can discard a long estimate but leave a shorter one.
    const file = `${recordKey(model, source)}${until}.json`;
    this.pending.set(file, { model, until, source, guard });
  }

  private flush(now: number): void {
    this.discardCleared();
    for (const [file, entry] of this.pending) {
      if (entry.until <= now) this.pending.delete(file);
    }
    try {
      mkdirSync(this.recordsDir, { recursive: true, mode: 0o700 });
    } catch {
      return; // A read-only cache dir degrades to in-process cooldowns; not fatal.
    }
    // Once published, only disk owns the record. A peer can clear it at any time.
    for (const [file, { model, until, source, guard }] of this.pending) {
      if (this.write(file, model, until, source, guard)) this.pending.delete(file);
    }
    for (const file of this.records()) {
      const fullPath = path.join(this.recordsDir, file);
      const parsedUntil = parseRecordUntil(file);
      const expired =
        parsedUntil !== undefined
          ? parsedUntil <= now
          : (() => {
              const stored = Object.values(this.read(fullPath));
              return stored.length > 0 && stored.every((until) => until <= now);
            })();
      if (expired) {
        try {
          rmSync(fullPath, { force: true });
          this.fileCache.delete(fullPath);
          this.cachedDisk = undefined;
        } catch {
          /* Best-effort expiration only. */
        }
      }
    }
  }

  clear(models: readonly string[], opts?: CooldownClearOptions, now?: number): void {
    if (models.length === 0) return;
    this.clears.clear(models, opts, now);
    const min = opts?.minUntilMs;
    const keys = new Set<string>();
    for (const model of models) {
      keys.add(recordKey(model, "estimate"));
      if (!opts?.keepModelBackoffs) keys.add(recordKey(model, "model_backoff"));
    }
    this.discardCleared();
    // Invalidate staged writes before scanning published files. A rename that
    // wins the race is visible in the second pass. One that loses cannot commit.
    let staged: string[] = [];
    try {
      staged = readdirSync(this.recordsDir);
    } catch {
      return;
    }
    for (const tmp of staged) {
      const match = /^(.+\.json)\.\d+\.[0-9a-f-]{36}\.tmp$/.exec(tmp);
      if (!match) continue;
      const key = RECORD_FILE_RE.exec(match[1]!)?.[1];
      if (!key || !keys.has(key)) continue;
      if (min !== undefined && !((parseRecordUntil(match[1]!) ?? 0) > min)) continue;
      try {
        rmSync(path.join(this.recordsDir, tmp), { force: true });
      } catch {
        // The writer may have already committed.
      }
    }
    for (const file of this.records()) {
      const key = RECORD_FILE_RE.exec(file)?.[1];
      if (!key || !keys.has(key)) continue;
      const fullPath = path.join(this.recordsDir, file);
      if (min !== undefined) {
        const parsedUntil = parseRecordUntil(file);
        if (parsedUntil !== undefined) {
          if (!(parsedUntil > min)) continue;
        } else {
          const stored = Object.values(this.read(fullPath));
          if (stored.length > 0 && !stored.some((until) => until > min)) continue;
        }
      }
      try {
        rmSync(fullPath, { force: true });
        this.fileCache.delete(fullPath);
        this.cachedDisk = undefined;
      } catch {
        /* Best-effort cleanup only. */
      }
    }
  }

  private write(
    name: string,
    model: string,
    until: number,
    source: CooldownSource,
    guard: CooldownGuard,
  ): boolean {
    const file = path.join(this.recordsDir, name);
    if (existsSync(file)) return true;
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ [model]: until }), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      if (!guard(model, until, source)) {
        rmSync(tmp, { force: true });
        return true;
      }
      renameAtomicSync(tmp, file, this.renameOpts);
      this.cachedDisk = undefined;
      return true;
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        /* Keep the in-process entry. */
      }
      return false;
    }
  }
}
