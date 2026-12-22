/** Pre-run copies of the files a write run may change, and which of them to keep after it. */
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { cacheDir } from "./cooldown-store.js";
import type { ChangedFile, WriteSummary } from "./run-store.js";
import type { FileManifest } from "./write-tracker.js";

const MAX_BACKUP_FILE_BYTES = 16 * 1024 * 1024;
const MAX_BACKUP_TOTAL_BYTES = 50 * 1024 * 1024;
const DEFAULT_BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BACKUPS = 50;

/** What a `WriteSummary` leaves out: every change, and the files nothing is known about. */
export interface FullChanges {
  changes: readonly ChangedFile[];
  /** Relative paths that could not be looked at after the run: each may have changed too. */
  unverified: ReadonlySet<string>;
}

/**
 * Kept beside the summary, so `finalizeBackup` never deletes backups for changed or
 * deleted files #201+ even when callers forward only the `WriteSummary` object.
 */
const fullChanges = new WeakMap<WriteSummary, FullChanges>();

export function recordFullChanges(summary: WriteSummary, full: FullChanges): void {
  fullChanges.set(summary, full);
}

export interface BackupHandle {
  dir: string;
  copied: Map<string, string>;
}

export interface BackupRetentionOptions {
  maxBackups?: number;
  retentionMs?: number;
  now?: number;
  keepNames?: ReadonlySet<string>;
}

const RESERVED_BACKUP_PREFIX_RE = /^_(?:drive_(?:rel_)?[a-z]_|unc_|abs_|outside_|rel_)$/i;

function sanitizeBackupSegments(raw: string): string[] {
  return raw
    .split("/")
    .filter((seg) => seg !== "" && seg !== ".")
    .map((seg) => (seg === ".." ? "_up_" : seg));
}

/**
 * Sanitizes relative, POSIX-absolute, Windows drive-letter, and UNC paths for
 * backup storage into disjoint namespaces so repo-relative files can never
 * collide with absolute `write_paths` targets. Normalizes backslashes only when
 * `pathApi.sep === "\\"` so literal backslashes in POSIX filenames stay literal.
 */
export function safeBackupRelPath(relPath: string, pathApi: typeof path = path): string {
  const isWin = pathApi.sep === "\\";
  const normalized = isWin ? relPath.replaceAll("\\", "/") : relPath;

  let namespace: string | undefined;
  let rest = normalized;
  if (isWin && normalized.startsWith("//")) {
    namespace = "_unc_";
    rest = normalized.replace(/^\/+/, "");
  } else if (isWin) {
    const driveAbs = /^([A-Za-z]):\/(.*)$/.exec(normalized);
    const driveOnly = !driveAbs ? /^([A-Za-z]):$/.exec(normalized) : null;
    const driveRel = !driveAbs && !driveOnly ? /^([A-Za-z]):([^/].*)$/.exec(normalized) : null;
    if (driveAbs) {
      namespace = `_drive_${driveAbs[1]!.toUpperCase()}_`;
      rest = driveAbs[2]!;
    } else if (driveOnly) {
      namespace = `_drive_${driveOnly[1]!.toUpperCase()}_`;
      rest = "";
    } else if (driveRel) {
      namespace = `_drive_rel_${driveRel[1]!.toUpperCase()}_`;
      rest = driveRel[2]!;
    } else if (normalized.startsWith("/")) {
      namespace = "_abs_";
      rest = normalized.replace(/^\/+/, "");
    } else if (/^(\.\.\/)+/.test(normalized)) {
      namespace = "_outside_";
      rest = normalized.replace(/^(\.\.\/)+/, "");
    }
  } else if (normalized.startsWith("/")) {
    namespace = "_abs_";
    rest = normalized.replace(/^\/+/, "");
  } else if (/^(\.\.\/)+/.test(normalized)) {
    namespace = "_outside_";
    rest = normalized.replace(/^(\.\.\/)+/, "");
  }

  const segs = sanitizeBackupSegments(rest);
  if (namespace) {
    return segs.length > 0 ? `${namespace}/${segs.join("/")}` : `${namespace}/`;
  }
  if (segs.length === 0) return "";
  if (RESERVED_BACKUP_PREFIX_RE.test(segs[0]!)) {
    return `_rel_/${segs.join("/")}`;
  }
  return segs.join("/");
}

/** True iff `dest` resolves strictly inside `filesDir` without escaping or matching `filesDir` itself. */
export function isBackupDestContained(
  filesDir: string,
  dest: string,
  pathApi: typeof path = path,
): boolean {
  if (!dest || dest.includes("\0")) return false;
  const resolvedRoot = pathApi.resolve(filesDir);
  const resolvedDest = pathApi.resolve(dest);
  const rel = pathApi.relative(resolvedRoot, resolvedDest);
  return Boolean(
    rel &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(rel),
  );
}

/**
 * Resolves the backup destination for `relPath` beneath `filesDir` using native
 * separators and returns `undefined` if the path is empty, invalid, or escapes `filesDir`.
 */
export function resolveBackupDest(
  filesDir: string,
  relPath: string,
  pathApi: typeof path = path,
): string | undefined {
  if (!relPath || relPath.includes("\0")) return undefined;
  const safeRel = safeBackupRelPath(relPath, pathApi);
  if (!safeRel || safeRel.endsWith("/")) return undefined;
  const dest = pathApi.resolve(filesDir, safeRel);
  if (!isBackupDestContained(filesDir, dest, pathApi)) return undefined;
  return dest;
}

/**
 * Copies a single regular file without following symlinks (lstat + O_NOFOLLOW) and
 * enforces a strict byte cap so external targets and growing files cannot bypass
 * backup limits. Returns bytes written, or undefined if skipped.
 */
async function copyRegularFileBounded(
  absPath: string,
  dest: string,
  maxBytes: number,
  filesDir?: string,
): Promise<number | undefined> {
  if (filesDir !== undefined && !isBackupDestContained(filesDir, dest)) {
    return undefined;
  }
  const pre = await lstat(absPath);
  if (!pre.isFile() || pre.size > maxBytes) return undefined;
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fh = await open(absPath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) return undefined;
    await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const out = await open(dest, "w", 0o600);
    let written = 0;
    try {
      const buf = Buffer.allocUnsafe(Math.min(Math.max(st.size, 1), 64 * 1024));
      while (true) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (bytesRead === 0) break;
        if (written + bytesRead > maxBytes) {
          await out.close().catch(() => {});
          await rm(dest, { force: true }).catch(() => {});
          return undefined;
        }
        await out.write(buf, 0, bytesRead);
        written += bytesRead;
      }
    } finally {
      await out.close().catch(() => {});
    }
    return written;
  } finally {
    await fh.close().catch(() => {});
  }
}

/**
 * Prunes backup directories under `backupsRoot` that exceed `retentionMs` or
 * `maxBackups` (keeping the newest entries plus any explicitly protected `keepNames`).
 * Only finalized backups (those with `manifest.json`) count toward and are cut by
 * `maxBackups`: a backup without one belongs to a run still going, possibly in
 * another server, and only age removes it (PR #102 review).
 */
export async function pruneBackups(
  backupsRoot: string,
  opts: BackupRetentionOptions = {},
): Promise<number> {
  const maxBackups = Math.max(1, opts.maxBackups ?? DEFAULT_MAX_BACKUPS);
  const retentionMs = opts.retentionMs ?? DEFAULT_BACKUP_RETENTION_MS;
  const now = opts.now ?? Date.now();
  const cutoff = now - retentionMs;
  const keepNames = opts.keepNames;

  let entries;
  try {
    entries = await readdir(backupsRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  let protectedCount = 0;
  const candidates: { full: string; mtimeMs: number; active: boolean }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (keepNames?.has(entry.name)) {
      protectedCount++;
      continue;
    }
    const full = path.join(backupsRoot, entry.name);
    const st = await lstat(full).catch(() => null);
    if (!st || !st.isDirectory()) continue;
    const finalized = await lstat(path.join(full, "manifest.json")).then(
      () => true,
      () => false,
    );
    candidates.push({ full, mtimeMs: st.mtimeMs, active: !finalized });
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let kept = protectedCount;
  let pruned = 0;
  for (const item of candidates) {
    if (item.active) {
      if (item.mtimeMs < cutoff) {
        await rm(item.full, { recursive: true, force: true }).catch(() => {});
        pruned++;
      }
      continue;
    }
    if (item.mtimeMs < cutoff || kept >= maxBackups) {
      await rm(item.full, { recursive: true, force: true }).catch(() => {});
      pruned++;
    } else {
      kept++;
    }
  }
  return pruned;
}

/**
 * Copies pre-run regular file contents to `<cache>/backups/<runId>/` (0700) before
 * a write run. Skips symlinks and non-regular files, enforces the 16/50 MiB caps,
 * prunes stale backups, and degrades cleanly (returning undefined) if the cache
 * directory is read-only or unwritable.
 */
export async function createPreRunBackup(
  runId: string,
  manifest: FileManifest,
  env: Record<string, string | undefined> = process.env,
  opts: Omit<BackupRetentionOptions, "keepNames"> = {},
): Promise<BackupHandle | undefined> {
  if (!runId || runId === "." || runId === ".." || /[/\\]/.test(runId)) return undefined;
  const backupsRoot = path.join(cacheDir(env), "backups");
  const dir = path.join(backupsRoot, runId);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  } catch {
    // Read-only or unwritable cache directory degrades cleanly without aborting the write run.
    return undefined;
  }
  await pruneBackups(backupsRoot, { ...opts, keepNames: new Set([runId]) }).catch(() => {});

  const filesDir = path.join(dir, "files");
  const copied = new Map<string, string>();
  let bytes = 0;

  for (const [absPath, entry] of manifest.files) {
    if (entry.watchOnly || entry.sha256.startsWith("symlink:")) continue;
    if (entry.size > MAX_BACKUP_FILE_BYTES) continue;
    const remaining = MAX_BACKUP_TOTAL_BYTES - bytes;
    if (remaining <= 0) break;
    if (entry.size > remaining) continue;
    const dest = resolveBackupDest(filesDir, entry.relPath);
    if (!dest) continue;
    try {
      const written = await copyRegularFileBounded(
        absPath,
        dest,
        Math.min(MAX_BACKUP_FILE_BYTES, remaining),
        filesDir,
      );
      if (written !== undefined) {
        copied.set(entry.relPath, dest);
        bytes += written;
      }
    } catch {
      // Skip unreadable/vanished/symlink entries without failing the run.
    }
  }
  return { dir, copied };
}

/**
 * Keeps only pre-run copies of files that changed, were deleted or could not be
 * checked, and writes `manifest.json` with restore info and before/after hashes.
 * Removes the backup directory completely when there are none.
 */
export async function finalizeBackup(
  backup: BackupHandle | undefined,
  summary: WriteSummary,
  allChangedPaths?: Iterable<string>,
): Promise<string | undefined> {
  if (!backup) return undefined;
  const recorded = fullChanges.get(summary);
  const changedSet = allChangedPaths
    ? new Set(allChangedPaths)
    : recorded
      ? new Set(recorded.changes.map((c) => c.path))
      : summary.truncated || summary.totalChanged > summary.changedFiles.length
        ? undefined
        : new Set(summary.changedFiles.map((c) => c.path));

  const inDoubt = [...backup.copied.keys()].filter((p) => recorded?.unverified.has(p));
  if (summary.totalChanged === 0 && (changedSet?.size ?? 0) === 0 && inDoubt.length === 0) {
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {});
    return undefined;
  }

  const kept: Record<string, string> = {};
  for (const [relPath, dest] of backup.copied) {
    if (!changedSet || changedSet.has(relPath) || recorded?.unverified.has(relPath)) {
      kept[relPath] = dest;
    } else {
      await rm(dest, { force: true }).catch(() => {});
    }
  }
  // A directory something else removed is not a backup: never report its path.
  const saved = await writeFile(
    path.join(backup.dir, "manifest.json"),
    JSON.stringify(
      { changedFiles: recorded?.changes ?? summary.changedFiles, backups: kept },
      null,
      2,
    ),
    { encoding: "utf8", mode: 0o600 },
  ).then(
    () => true,
    () => false,
  );
  return saved ? backup.dir : undefined;
}
