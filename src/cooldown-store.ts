import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import type { CooldownClearOptions, CooldownSource, CooldownStore, CooldownView } from "./quota.js";
import {
  ClearSnapshot,
  CooldownClears,
  cooldownFiles,
  type CooldownGuard,
  modelHash,
} from "./cooldown-clears.js";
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

interface CooldownData {
  entries: Record<string, number>;
  observed?: string[];
}

function parse(raw: string): CooldownData {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || Array.isArray(value)) return { entries: {} };
  const record = value as Record<string, unknown>;
  const entries = Object.fromEntries(
    Object.entries(record).filter(
      (e): e is [string, number] => typeof e[1] === "number" && Number.isFinite(e[1]),
    ),
  );
  const models = Object.keys(entries);
  const observed = models.length === 1 ? record[models[0] + ":clears"] : undefined;
  return Array.isArray(observed) && observed.every((id) => typeof id === "string")
    ? { entries, observed }
    : { entries };
}

const RECORD_FILE_RE = /^([a-f0-9]{64}\.\+?)([\d.e+-]+?)(?:--(\d+))?\.json$/;

// A generation must have a distinct name even when the expiry is identical.
// Use decimal digits so v2.14.2 still recognizes the record and falls back
// to the numeric JSON value for expiration and selective clears.
function publicationName(name: string, clears: string[]): string {
  if (!clears.length) return name;
  const digest = createHash("sha256").update(clears.join(",")).digest("hex").slice(0, 32);
  return name.slice(0, -5) + "--" + BigInt("0x" + digest) + ".json";
}

function parseRecordName(file: string) {
  const match = RECORD_FILE_RE.exec(file);
  if (!match) return;
  const value = Number(match[2]);
  const until = Number.isFinite(value) ? value : undefined;
  // Only v2.14.2 writes the canonical number. It does not observe markers,
  // so a marker cannot establish whether one of its writes is stale.
  const generation = match[3]
    ? "observed"
    : file.slice(65, -5) === String(value)
      ? "legacy"
      : "first";
  return { key: match[1]!, until, generation };
}

// A plus marks a direct reset without changing its expiry in v2.14.2.
function recordKey(model: string, source: CooldownSource): string {
  const hash = modelHash(model);
  return source === "model_backoff" ? hash + ".+" : hash + ".";
}

function recordName(model: string, until: number, source: CooldownSource, clears: string[]) {
  // A leading zero distinguishes first-generation estimates from legacy
  // writes without changing the numeric expiry for older readers.
  const value = source === "estimate" ? "0" + until : String(until);
  return publicationName(`${recordKey(model, source)}${value}.json`, clears);
}

function recordBody(model: string, until: number, clears: string[]): string {
  // Older readers accept only numeric values. The metadata key cannot
  // collide with the model name, and the array contains no account data.
  const record: Record<string, number | string[]> = { [model]: until };
  if (clears.length) record[model + ":clears"] = clears;
  return JSON.stringify(record);
}

function recordSource(name: string): CooldownSource {
  return name[65] === "+" ? "model_backoff" : "estimate";
}

interface CachedCooldownFile extends CooldownData {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
}

interface PendingCooldown {
  model: string;
  until: number;
  source: CooldownSource;
  guard: CooldownGuard;
}

// A writer can see both a new marker and its predecessor during compaction.
// The current set only needs to be a subset of the observation.
function superseded(
  name: string,
  until: number,
  observed: string[],
  snapshot: ClearSnapshot,
): boolean {
  return snapshot
    .matching(name.slice(0, 64), until, recordSource(name))
    .some((id) => !observed.includes(id));
}

/**
 * Offline downgrade to a reader that cannot interpret clear markers.
 * Retire only immutable records provably superseded by a persisted clear.
 * Never consult process-local observations or touch canonical legacy writes.
 */
export function prepareCooldownRollback(dir = cacheDir()): number {
  if (!path.isAbsolute(dir)) throw new Error("Expected an absolute cache directory.");
  const records = path.join(dir, "cooldowns.d");
  for (const folder of [dir, records]) {
    const info = lstatSync(folder, { throwIfNoEntry: false });
    if (!info) return 0;
    if (!info.isDirectory()) throw new Error("Expected a cache directory.");
  }
  const remaining = new Set(readdirSync(records));
  const snapshot = new ClearSnapshot(remaining, true);
  const obsolete = new Map<string, Stats>();
  for (const file of remaining) {
    const name = parseRecordName(file);
    if (!name || name.generation === "legacy") continue;
    const { until } = name;
    const source = recordSource(file);
    if (until === undefined) throw new Error("Invalid cooldown expiry.");
    if (!snapshot.matching(file.slice(0, 64), until, source).length) continue;
    const full = path.join(records, file);
    const info = lstatSync(full);
    if (!info.isFile() || info.size > 1024 * 1024) throw new Error("Invalid cooldown file.");
    const raw = readFileSync(full, "utf8");
    const { entries, observed = [] } = parse(raw);
    const models = Object.keys(entries);
    const model = models[0];
    if (
      !model ||
      models.length !== 1 ||
      // Legacy reads tolerate extra fields. Removal requires our exact format.
      !observed.every((id) => /^[a-f0-9]{32}$/.test(id)) ||
      raw !== recordBody(model, until, observed) ||
      file !== recordName(model, until, source, observed)
    )
      throw new Error("Inconsistent cooldown file.");
    if (superseded(file, until, observed, snapshot)) obsolete.set(file, info);
  }
  // An interrupted cleanup is resumable. A detected concurrent change
  // invalidates the offline result even if the original sweep succeeded.
  for (const [file, prior] of obsolete) {
    const full = path.join(records, file);
    const current = lstatSync(full);
    if (
      !current.isFile() ||
      current.ino !== prior.ino ||
      current.dev !== prior.dev ||
      current.size !== prior.size ||
      current.ctimeMs !== prior.ctimeMs ||
      current.mtimeMs !== prior.mtimeMs
    )
      throw new Error("Cooldown record changed during rollback.");
    unlinkSync(full);
    remaining.delete(file);
  }
  const after = readdirSync(records);
  if (after.length !== remaining.size || after.some((file) => !remaining.has(file)))
    throw new Error("Cache changed during rollback.");
  return obsolete.size;
}

/**
 * Cooldowns on disk, shared by every MCP client on the machine.
 *
 * A `Resets in 96h53m25s` lockout has to outlive the process that discovered it;
 * in memory it evaporated on restart and each client re-burned a call to learn
 * the same thing.
 *
 * Each model, expiry, source and clear generation has an immutable record. Concurrent writers
 * cannot replace each other's snapshots: load takes the maximum expiry across
 * records. A temporary file is atomically renamed only to an identical record
 * key. Expiry and successful clears remove obsolete records. The older cooldowns.json is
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
  // Equal expiries can straddle a peer clear. Keep their guards independent
  // while disk scans cannot determine which observation is still valid.
  private readonly pending = new Set<PendingCooldown>();
  private readonly deferred = new Set<PendingCooldown>();
  private readonly fileCache = new Map<string, CachedCooldownFile>();

  constructor(
    dir?: string,
    legacyDir?: string,
    private readonly renameOpts?: RenameAtomicOptions,
  ) {
    const currentDir = dir ?? cacheDir();
    const previousDir = legacyDir ?? (dir === undefined ? legacyCacheDir() : undefined);
    this.readDirs = [...new Set([currentDir, ...(previousDir === undefined ? [] : [previousDir])])];
    this.recordsDir = path.join(currentDir, "cooldowns.d");
    this.clears = new CooldownClears(this.recordsDir);
  }

  private read(file: string): Record<string, number> {
    try {
      return parse(readFileSync(file, "utf8")).entries;
    } catch {
      return {};
    }
  }

  private readCached(file: string): CachedCooldownFile | undefined {
    try {
      const { ino, size, mtimeMs, ctimeMs } = statSync(file);
      const hit = this.fileCache.get(file);
      if (
        hit &&
        hit.ino === ino &&
        hit.size === size &&
        hit.mtimeMs === mtimeMs &&
        hit.ctimeMs === ctimeMs
      )
        return hit;
      const parsed = parse(readFileSync(file, "utf8"));
      const data = { ino, size, mtimeMs, ctimeMs, ...parsed };
      this.fileCache.set(file, data);
      return data;
    } catch {
      this.fileCache.delete(file);
      return undefined;
    }
  }

  private records(dir: string = this.recordsDir): string[] {
    return (cooldownFiles(dir) ?? []).filter((file) => RECORD_FILE_RE.test(file));
  }

  private fromDisk(source?: CooldownSource): Map<string, number> {
    const present = new Set<string>();
    const entries = new Map<string, number>();
    const include = (data: CooldownData) => {
      for (const [model, until] of Object.entries(data.entries)) {
        if (until > (entries.get(model) ?? 0)) entries.set(model, until);
      }
    };
    for (const dir of this.readDirs) {
      const legacy = path.join(dir, "cooldowns.json");
      const data = this.readCached(legacy);
      if (data) {
        present.add(legacy);
        if (source !== "model_backoff") include(data);
      }
      const recordsDir = path.join(dir, "cooldowns.d");
      let current: ClearSnapshot | undefined;
      for (const file of this.records(recordsDir)) {
        const full = path.join(recordsDir, file);
        present.add(full);
        if (source && recordSource(file) !== source) continue;
        const record = this.readCached(full);
        if (!record) continue;
        // A clear may have failed to remove the file. Recheck the markers
        // even when the file itself didn't change since the last load.
        if (recordsDir === this.recordsDir) {
          const name = parseRecordName(file);
          if (name?.until === undefined) continue;
          if (name.generation !== "legacy") {
            current ??= this.clears.snapshot();
            if (!current.verified) continue;
            const observed = name.generation === "first" ? [] : record.observed;
            if (!observed || superseded(file, name.until, observed, current)) continue;
          }
        }
        include(record);
      }
    }
    for (const file of this.fileCache.keys()) {
      if (!present.has(file)) this.fileCache.delete(file);
    }
    return entries;
  }

  observe(): CooldownGuard {
    return this.clears.observe();
  }

  private revalidate(view?: CooldownView): PendingCooldown[] {
    const visible: PendingCooldown[] = [];
    for (const entries of [this.pending, this.deferred]) {
      for (const entry of entries) {
        const state = entry.guard(entry.model, entry.until, entry.source);
        if (state === undefined) entries.delete(entry);
        else if (
          state !== "unavailable" ||
          (view === "routing" && entry.source === "model_backoff")
        )
          visible.push(entry);
      }
    }
    return visible;
  }

  load(view?: CooldownView): Record<string, number> {
    const visible = this.revalidate(view);
    const source = view === "routing" ? undefined : view;
    const entries = this.fromDisk(source);
    for (const { model, until, source: kind } of visible) {
      if (source && source !== kind) continue;
      if (until > (entries.get(model) ?? 0)) entries.set(model, until);
    }
    return Object.fromEntries(entries);
  }

  record(
    model: string,
    until: number,
    now: number,
    source: CooldownSource,
    guard = this.observe(),
    defer = false,
  ): void | ((now?: number) => void) {
    if (defer) {
      // A fingerprint in progress must not see this write. Reserve by attempt
      // identity so an unrelated flush or identical expiry cannot release it.
      if (!Number.isFinite(until) || until <= now || guard(model, until, source) === undefined)
        return;
      const entry = { model, until, source, guard };
      this.deferred.add(entry);
      return (at = now) => {
        if (!this.deferred.delete(entry) || until <= at) return;
        this.pending.add(entry);
        this.flush(at);
      };
    }
    this.queue(model, until, source, guard);
    this.flush(now);
  }

  save(entries: Record<string, number>, now: number): void {
    const guard = this.observe();
    for (const [model, until] of Object.entries(entries))
      this.queue(model, until, "estimate", guard);
    this.flush(now);
  }

  private queue(model: string, until: number, source: CooldownSource, guard: CooldownGuard): void {
    if (!Number.isFinite(until) || until <= 0) return;
    this.pending.add({ model, until, source, guard });
  }

  private flush(now: number): void {
    this.revalidate();
    for (const entry of this.pending) {
      if (entry.until <= now) this.pending.delete(entry);
    }
    try {
      mkdirSync(this.recordsDir, { recursive: true, mode: 0o700 });
    } catch {
      return; // A read-only cache dir degrades to in-process cooldowns; not fatal.
    }
    // Once published, only disk owns the record. A peer can clear it at any time.
    for (const entry of this.pending) {
      if (this.write(entry)) this.pending.delete(entry);
    }
    for (const file of this.records()) {
      const fullPath = path.join(this.recordsDir, file);
      const parsedUntil = parseRecordName(file)?.until;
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
        } catch {
          /* Best-effort expiration only. */
        }
      }
    }
  }

  clear(models: readonly string[], opts?: CooldownClearOptions, now?: number): void {
    if (models.length === 0) return;
    this.clears.clear(models, opts, now);
    const keys = new Set<string>();
    for (const model of models) {
      keys.add(recordKey(model, "estimate"));
      if (!opts?.keepModelBackoffs) keys.add(recordKey(model, "model_backoff"));
    }
    this.revalidate();
    // Invalidate staged writes first. A rename that wins the race is visible
    // in the second pass. Both passes must respect later observations.
    const staged = cooldownFiles(this.recordsDir);
    if (!staged) return;
    // Each marker snapshot must follow its directory listing. Another clear
    // can supersede this one and admit new observations between the passes.
    const beforeRename = this.clears.snapshot();
    if (!beforeRename.verified) return;
    for (const tmp of staged) {
      const name = /^(.+\.json)\.\d+\.[0-9a-f-]{36}\.tmp$/.exec(tmp)?.[1];
      if (name) this.removeCleared(tmp, name, keys, beforeRename, opts?.minUntilMs);
    }
    const published = this.records();
    const afterRename = this.clears.snapshot();
    if (!afterRename.verified) return;
    for (const file of published)
      this.removeCleared(file, file, keys, afterRename, opts?.minUntilMs);
  }

  private removeCleared(
    file: string,
    name: string,
    keys: Set<string>,
    current: ClearSnapshot,
    min?: number,
  ): void {
    const record = parseRecordName(name);
    if (!record || !keys.has(record.key)) return;
    const fullPath = path.join(this.recordsDir, file);
    const { until } = record;
    if (min !== undefined) {
      if (until !== undefined) {
        if (!(until > min)) return;
      } else {
        const stored = Object.values(this.read(fullPath));
        if (stored.length > 0 && !stored.some((expiry) => expiry > min)) return;
      }
    }
    try {
      if (record.generation === "observed" && until !== undefined) {
        // Incomplete staged writes still check the guard before rename.
        const { observed } = parse(readFileSync(fullPath, "utf8"));
        if (!observed || !superseded(name, until, observed, current)) return;
      }
      rmSync(fullPath, { force: true });
      this.fileCache.delete(fullPath);
    } catch {
      // A staged publication may be incomplete or have already been renamed.
    }
  }

  private write({ model, until, source, guard }: PendingCooldown): boolean {
    const clears = guard(model, until, source);
    if (!Array.isArray(clears)) return clears === undefined;
    const file = path.join(this.recordsDir, recordName(model, until, source, clears));
    if (existsSync(file)) return true;
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, recordBody(model, until, clears), {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      const current = guard(model, until, source);
      if (!Array.isArray(current)) {
        rmSync(tmp, { force: true });
        return current === undefined;
      }
      renameAtomicSync(tmp, file, this.renameOpts);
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
