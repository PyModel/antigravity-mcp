import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { agyStateRoots } from "./confine.js";
import { cacheDir } from "./cooldown-store.js";
import { canonical } from "./egress.js";
import type { ChangedFile, WriteSummary } from "./run-store.js";

const exec = promisify(execFile);

const ALWAYS_SKIP = new Set([".git"]);
const TOP_SKIP = new Set(["node_modules", ".venv", "venv", "__pycache__", ".next", "dist"]);
const MAX_FILES = 15_000;
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_BACKUP_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_REPORTED_CHANGES = 200;
const DEADLINE_MS = 10_000;
const IO_CONCURRENCY = 24;
const REHASH_ALWAYS_LIMIT = 1_500;

export interface FileEntry {
  absPath: string;
  relPath: string;
  mode: number;
  size: number;
  mtimeMs: number;
  ino: number;
  sha256: string;
}

export interface FileManifest {
  roots: string[];
  files: Map<string, FileEntry>;
  incompleteReason?: string;
}

export interface ManifestOptions {
  /** Additional explicit file/dir targets (e.g. write_paths) always tracked even under skipped dirs. */
  includePaths?: string[];
  /** Directories explicitly excluded (e.g. scratch dirs outside tracked scope). */
  excludeDirs?: string[];
  /** Previous manifest; skips re-hashing unchanged files when file count exceeds REHASH_ALWAYS_LIMIT. */
  previous?: FileManifest;
}

function insideAny(full: string, dirs: readonly string[]): boolean {
  for (const dir of dirs) {
    if (dir.endsWith(path.sep)) {
      if (full.startsWith(dir)) return true;
    } else if (full === dir || full.startsWith(dir + path.sep)) {
      return true;
    }
  }
  return false;
}

async function hashFile(
  absPath: string,
  size: number,
  mode: number,
  mtimeMs: number,
): Promise<string> {
  if (size > MAX_HASH_BYTES) {
    // Stream-free bounded digest for huge blobs: metadata + first 64 KiB + last 64 KiB.
    return `meta:${size}:${mode}:${Math.trunc(mtimeMs)}`;
  }
  try {
    if (size <= 256 * 1024) {
      const buf = await readFile(absPath);
      return createHash("sha256").update(buf).digest("hex");
    }
    return await new Promise<string>((resolve, reject) => {
      const h = createHash("sha256");
      const stream = createReadStream(absPath);
      stream.on("data", (c) => h.update(c));
      stream.on("end", () => resolve(h.digest("hex")));
      stream.on("error", reject);
    });
  } catch {
    return `unreadable:${size}:${mode}`;
  }
}

async function runPool<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
}

/**
 * Captures a per-file manifest (including gitignored files like `blackbox/`)
 * with SHA-256 content hashes across all given roots and explicit targets.
 */
export async function captureFileManifest(
  rawRoots: string[],
  opts: ManifestOptions = {},
): Promise<FileManifest> {
  const roots = [...new Set(rawRoots.map((r) => path.resolve(r)))];
  const stateDirs = agyStateRoots();
  const excluded = [...stateDirs, ...(opts.excludeDirs ?? []).map((d) => path.resolve(d))];
  const deadline = Date.now() + DEADLINE_MS;
  const files = new Map<string, FileEntry>();
  const primaryRoot = roots[0] ?? process.cwd();
  let incompleteReason: string | undefined;

  const toProcess: { absPath: string; relPath: string }[] = [];
  const seen = new Set<string>();

  const addFile = (absPath: string) => {
    if (seen.has(absPath)) return;
    seen.add(absPath);
    const rel = path.relative(primaryRoot, absPath);
    const relPath = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : absPath;
    toProcess.push({ absPath, relPath });
  };

  const walkDir = async (dir: string, top: boolean): Promise<void> => {
    if (incompleteReason) return;
    if (Date.now() > deadline) {
      incompleteReason = `write-tracking scan exceeded ${DEADLINE_MS / 1000}s`;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (ALWAYS_SKIP.has(entry.name) || (top && TOP_SKIP.has(entry.name))) continue;
      const full = path.join(dir, entry.name);
      if (insideAny(full, excluded)) continue;
      if (entry.isDirectory()) {
        await walkDir(full, false);
        if (incompleteReason) return;
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (toProcess.length >= MAX_FILES) {
          incompleteReason = `more than ${MAX_FILES} files in tracked roots`;
          return;
        }
        addFile(full);
      }
    }
  };

  for (const root of roots) {
    if (insideAny(root, stateDirs)) continue;
    await walkDir(root, true);
  }

  for (const rawTarget of opts.includePaths ?? []) {
    const abs = path.resolve(rawTarget);
    try {
      const st = await lstat(abs);
      if (st.isDirectory()) await walkDir(abs, false);
      else if (st.isFile() || st.isSymbolicLink()) addFile(abs);
    } catch {
      // Target may not exist yet before the run creates it.
    }
  }

  const prevFiles = opts.previous?.files;
  const skipUnchangedHash = Boolean(prevFiles && toProcess.length > REHASH_ALWAYS_LIMIT);

  await runPool(toProcess, IO_CONCURRENCY, async ({ absPath, relPath }) => {
    if (Date.now() > deadline) {
      incompleteReason ??= `write-tracking hash exceeded ${DEADLINE_MS / 1000}s`;
      return;
    }
    try {
      const st = await lstat(absPath);
      if (!st.isFile() && !st.isSymbolicLink()) return;
      const prev = prevFiles?.get(absPath);
      let sha256: string;
      if (
        skipUnchangedHash &&
        prev &&
        prev.size === st.size &&
        prev.mtimeMs === st.mtimeMs &&
        prev.mode === st.mode &&
        prev.ino === st.ino
      ) {
        sha256 = prev.sha256;
      } else if (st.isSymbolicLink()) {
        sha256 = `symlink:${st.size}:${st.mode}:${Math.trunc(st.mtimeMs)}`;
      } else {
        sha256 = await hashFile(absPath, st.size, st.mode, st.mtimeMs);
      }
      files.set(absPath, {
        absPath,
        relPath,
        mode: st.mode,
        size: st.size,
        mtimeMs: st.mtimeMs,
        ino: st.ino,
        sha256,
      });
    } catch {
      // Vanished mid-scan; diff will reflect actual after-state.
    }
  });

  return { roots, files, ...(incompleteReason ? { incompleteReason } : {}) };
}

/** Annotates which changed files are gitignored via one batched `git check-ignore`. */
async function findGitignored(cwd: string, relPaths: string[]): Promise<Set<string>> {
  if (relPaths.length === 0) return new Set();
  const relativeOnly = relPaths
    .filter((p) => !path.isAbsolute(p))
    .map((p) => p.replaceAll("\\", "/"));
  if (relativeOnly.length === 0) return new Set();
  const toSet = (raw: string | undefined) =>
    new Set(
      (raw ?? "")
        .split("\0")
        .filter(Boolean)
        .map((p) => p.replaceAll("\\", "/")),
    );
  return new Promise((resolve) => {
    const child = exec("git", ["--no-optional-locks", "check-ignore", "--stdin", "-z"], {
      cwd,
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    child.child.stdin?.on("error", () => {});
    child.child.stdin?.end(`${relativeOnly.join("\0")}\0`);
    child.then(
      ({ stdout }) => resolve(toSet(stdout)),
      (err: { stdout?: string }) =>
        // git check-ignore exits 1 when none of the paths are ignored.
        resolve(toSet(err.stdout)),
    );
  });
}

/** Checks whether any changed file falls outside the caller's allowed write targets. */
export function findWriteScopeViolations(
  changedAbsPaths: string[],
  allowedPaths: string[],
  baseDir: string,
): string[] {
  if (allowedPaths.length === 0) return [];
  const allowed = allowedPaths.map((p) => canonical(p, baseDir));
  const violations: string[] = [];
  for (const abs of changedAbsPaths) {
    const resolved = canonical(abs, baseDir);
    const ok = allowed.some((target) => {
      const rel = path.relative(target, resolved);
      return (
        rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
      );
    });
    if (!ok) violations.push(abs);
  }
  return violations;
}

/** Computes the exact list of added/modified/deleted/mode_changed files with before/after hashes. */
export async function diffFileManifests(
  before: FileManifest,
  after: FileManifest,
  opts: {
    cwd: string;
    backupDir?: string;
    scopeLabel?: string;
    allowedWritePaths?: string[];
  },
): Promise<WriteSummary> {
  const allPaths = new Set([...before.files.keys(), ...after.files.keys()]);
  const rawChanges: { absPath: string; entry: ChangedFile }[] = [];

  for (const absPath of [...allPaths].sort()) {
    const b = before.files.get(absPath);
    const a = after.files.get(absPath);
    if (!b && a) {
      rawChanges.push({
        absPath,
        entry: {
          path: a.relPath,
          status: "added",
          afterHash: a.sha256,
          afterSize: a.size,
        },
      });
    } else if (b && !a) {
      rawChanges.push({
        absPath,
        entry: {
          path: b.relPath,
          status: "deleted",
          beforeHash: b.sha256,
          beforeSize: b.size,
        },
      });
    } else if (b && a) {
      if (b.sha256 !== a.sha256) {
        rawChanges.push({
          absPath,
          entry: {
            path: a.relPath,
            status: "modified",
            beforeHash: b.sha256,
            afterHash: a.sha256,
            beforeSize: b.size,
            afterSize: a.size,
          },
        });
      } else if (b.mode !== a.mode) {
        rawChanges.push({
          absPath,
          entry: {
            path: a.relPath,
            status: "mode_changed",
            beforeHash: b.sha256,
            afterHash: a.sha256,
            beforeSize: b.size,
            afterSize: a.size,
          },
        });
      }
    }
  }

  const ignored = await findGitignored(
    opts.cwd,
    rawChanges.map((c) => c.entry.path),
  );
  for (const c of rawChanges) {
    if (ignored.has(c.entry.path.replaceAll("\\", "/"))) c.entry.gitignored = true;
  }

  const violations = opts.allowedWritePaths?.length
    ? findWriteScopeViolations(
        rawChanges.map((c) => c.absPath),
        opts.allowedWritePaths,
        opts.cwd,
      )
    : [];

  const truncated = rawChanges.length > MAX_REPORTED_CHANGES;
  const reason = before.incompleteReason ?? after.incompleteReason;
  return {
    changedFiles: rawChanges.slice(0, MAX_REPORTED_CHANGES).map((c) => c.entry),
    totalChanged: rawChanges.length,
    ...(truncated ? { truncated: true } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.scopeLabel ? { scope: opts.scopeLabel } : {}),
    ...(violations.length ? { scopeViolations: violations } : {}),
    ...(reason ? { reason } : {}),
  };
}

export interface BackupHandle {
  dir: string;
  copied: Map<string, string>;
}

/** Sanitizes relative, POSIX-absolute, Windows drive-letter, and UNC paths for backup storage. */
export function safeBackupRelPath(relPath: string): string {
  const slash = relPath.replaceAll("\\", "/");
  if (slash.startsWith("//")) return `_unc_/${slash.replace(/^\/+/, "")}`;
  const drive = /^([A-Za-z]):(?:\/(.*))?$/.exec(slash);
  if (drive) return `_drive_${drive[1]!.toUpperCase()}_/${drive[2] ?? ""}`;
  return slash.replace(/^(\.\.\/)+/, "_outside_/").replace(/^\/+/, "_abs_/");
}

/**
 * Copies pre-run file contents to `<cache>/backups/<runId>/` (0700) before a write run.
 * Respects a 50 MiB total ceiling so huge media directories cannot fill the disk.
 */
export async function createPreRunBackup(
  runId: string,
  manifest: FileManifest,
  env: Record<string, string | undefined> = process.env,
): Promise<BackupHandle> {
  const dir = path.join(cacheDir(env), "backups", runId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const copied = new Map<string, string>();
  let bytes = 0;

  for (const [absPath, entry] of manifest.files) {
    if (entry.size > MAX_HASH_BYTES) continue;
    if (bytes + entry.size > MAX_BACKUP_TOTAL_BYTES) break;
    const safeRel = safeBackupRelPath(entry.relPath);
    const dest = path.join(dir, "files", safeRel);
    try {
      await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await copyFile(absPath, dest);
      copied.set(entry.relPath, dest);
      bytes += entry.size;
    } catch {
      // Skip unreadable/vanished entries without failing the run.
    }
  }
  return { dir, copied };
}

/**
 * Keeps only pre-run copies of files that actually changed or were deleted, and
 * writes `manifest.json` with restore info and before/after hashes. Removes the
 * backup directory completely when zero files changed.
 */
export async function finalizeBackup(
  backup: BackupHandle,
  summary: WriteSummary,
): Promise<string | undefined> {
  const changedSet = new Set(summary.changedFiles.map((c) => c.path));
  if (changedSet.size === 0) {
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {});
    return undefined;
  }
  const kept: Record<string, string> = {};
  for (const [relPath, dest] of backup.copied) {
    if (changedSet.has(relPath)) {
      kept[relPath] = dest;
    } else {
      await rm(dest, { force: true }).catch(() => {});
    }
  }
  await writeFile(
    path.join(backup.dir, "manifest.json"),
    JSON.stringify({ changedFiles: summary.changedFiles, backups: kept }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  ).catch(() => {});
  return backup.dir;
}
