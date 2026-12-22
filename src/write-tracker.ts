import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { agyStateRoots, confinedRoots, isEqualOrInside } from "./confine.js";
import { pathsOverlap } from "./concurrency.js";
import { cacheDir } from "./cooldown-store.js";
import { canonical } from "./egress.js";
import {
  isControlled,
  mergeControl,
  nestedControl,
  readControl,
  repoControl,
  ROUTINE,
  type ControlScan,
  type ControlTarget,
} from "./git-control.js";
import { SAFE_GIT, safeGitEnv, startGit } from "./git-safe.js";
import { captureGitAfter, captureGitBefore, type GitBeforeSnapshot } from "./git-truth.js";
import type { ChangedFile, WriteSummary } from "./run-store.js";
import { ALWAYS_SKIP, matchesAnyDir, TOP_SKIP } from "./worktree.js";

const exec = promisify(execFile);

const MAX_FILES = 15_000;
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_BACKUP_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_REPORTED_CHANGES = 200;
const DEFAULT_BACKUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_BACKUPS = 50;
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
  /** For a git control file: equal for two versions that mean the same to git. */
  gitState?: string;
  /** Outside every root and not named by the caller: watched, but never copied to a backup. */
  watchOnly?: true;
}

export interface FileManifest {
  roots: string[];
  files: Map<string, FileEntry>;
  incompleteReason?: string;
  /** True when git tracked/untracked files were captured and the extra gitignored walk was skipped on cap. */
  gitignoredSkipped?: boolean;
  /** Where git's hooks and configuration were read from; the next scan looks there again. */
  control?: ControlTarget[];
  /** Dependency and build folders at the top of a root, which the walk leaves out. */
  unscannedDirs?: string[];
}

export interface ManifestOptions {
  /** Additional explicit file/dir targets (e.g. write_paths) always tracked even under skipped dirs. */
  includePaths?: string[];
  /** Directories explicitly excluded (e.g. scratch dirs outside tracked scope). */
  excludeDirs?: string[];
  /** Previous manifest; skips re-hashing unchanged files when file count exceeds REHASH_ALWAYS_LIMIT. */
  previous?: FileManifest;
  /**
   * Scan only `includePaths`; `roots` then only anchor relative paths. For an
   * enforced path-scoped run, which may share its checkout with a parallel writer.
   */
  includeOnly?: boolean;
  /** Optional cap on scanned files (defaults to MAX_FILES). */
  maxFiles?: number;
}

/**
 * Returns `absPath` relative to `primaryRoot` when inside it, else `absPath`.
 * Names like `..foo` are children, not parent traversals; cross-drive relative
 * paths on Windows are absolute and stay absolute.
 */
export function toRelativeTrackedPath(
  primaryRoot: string,
  absPath: string,
  pathApi: typeof path = path,
): string {
  const rel = pathApi.relative(primaryRoot, absPath);
  return rel && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
    ? rel
    : absPath;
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

/** Lists tracked and untracked non-ignored files under `root` via git, or null outside git. */
async function listGitNonIgnored(root: string): Promise<string[] | null> {
  try {
    const { stdout } = await exec(
      "git",
      [...SAFE_GIT, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        timeout: 5_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: safeGitEnv(),
      },
    );
    return stdout.split("\0").filter(Boolean);
  } catch {
    return null;
  }
}

/** A root that is a file, and what it leads to when it is a link. None for a folder. */
async function filesOfRoot(root: string): Promise<string[]> {
  try {
    if (!(await stat(root)).isFile()) return [];
    return (await lstat(root)).isSymbolicLink() ? [root, canonical(root)] : [root];
  } catch {
    return [];
  }
}

/**
 * Captures a per-file manifest (including gitignored files like `blackbox/`)
 * with SHA-256 content hashes across all given roots and explicit targets.
 * Inside git repositories, tracked and untracked non-ignored files are seeded
 * first so large gitignored build/cache trees cannot starve real edits.
 */
export async function captureFileManifest(
  rawRoots: string[],
  opts: ManifestOptions = {},
): Promise<FileManifest> {
  const roots = [...new Set(rawRoots.map((r) => path.resolve(r)))];
  const stateDirs = agyStateRoots();
  const excluded = [
    ...new Set([
      ...stateDirs,
      ...(opts.excludeDirs?.length ? confinedRoots(opts.excludeDirs) : []),
    ]),
  ];
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const deadline = Date.now() + DEADLINE_MS;
  const files = new Map<string, FileEntry>();
  const primaryRoot = roots[0] ?? process.cwd();
  let incompleteReason: string | undefined;
  let gitignoredSkipped = false;
  const gitSeededRoots = new Set<string>();

  const toProcess: { absPath: string; relPath: string }[] = [];
  const seen = new Set<string>();
  const nestedDotGits: string[] = [];

  const addFile = (absPath: string) => {
    if (seen.has(absPath)) return;
    seen.add(absPath);
    const relPath = toRelativeTrackedPath(primaryRoot, absPath);
    toProcess.push({ absPath, relPath });
  };

  const walkDir = async (
    dir: string,
    top: boolean,
    walkOpts: { ignoreIncomplete?: boolean; phase2?: boolean; cap?: number } = {},
  ): Promise<void> => {
    const cap = walkOpts.cap ?? maxFiles;
    if (!walkOpts.ignoreIncomplete && incompleteReason) return;
    if (Date.now() > deadline) {
      incompleteReason ??= `write-tracking scan exceeded ${DEADLINE_MS / 1000}s`;
      return;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (top && TOP_SKIP.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (matchesAnyDir(full, excluded)) continue;
      if (ALWAYS_SKIP.has(entry.name)) {
        nestedDotGits.push(full);
      } else if (entry.isDirectory()) {
        await walkDir(full, false, walkOpts);
        if (!walkOpts.ignoreIncomplete && incompleteReason) return;
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        if (toProcess.length >= cap) {
          incompleteReason ??= walkOpts.phase2
            ? `more than ${maxFiles} files in tracked roots (git tracked/untracked files captured; gitignored scan skipped)`
            : `more than ${maxFiles} files in tracked roots`;
          return;
        }
        addFile(full);
      }
    }
  };

  // Only-included with nothing included would track nothing and report a clean
  // run whatever it wrote: fall back to the roots instead.
  const onlyIncluded = opts.includeOnly === true && (opts.includePaths?.length ?? 0) > 0;
  const activeRoots = (onlyIncluded ? [] : roots).filter(
    (root) => !confinedRoots([root]).some((p) => matchesAnyDir(p, stateDirs)),
  );
  const rootControl = Promise.all(activeRoots.map((root) => repoControl(root)));
  // It is awaited much later; until then an error must not count as unhandled.
  rootControl.catch(() => {});
  // Phase 1: seed tracked + untracked non-ignored files first inside git repos,
  // and walk non-git roots directly so another root's gitignored overflow never drops them.
  for (const root of activeRoots) {
    if (incompleteReason) break;
    const gitFiles = await listGitNonIgnored(root);
    if (gitFiles && gitFiles.length > 0) {
      gitSeededRoots.add(root);
      for (const rel of gitFiles) {
        if (Date.now() > deadline) {
          incompleteReason = `write-tracking scan exceeded ${DEADLINE_MS / 1000}s`;
          break;
        }
        const segs = rel.split("/");
        if (segs.some((s) => ALWAYS_SKIP.has(s))) continue;
        const full = path.join(root, ...segs);
        if (matchesAnyDir(full, excluded)) continue;
        if (toProcess.length >= maxFiles) {
          incompleteReason = `more than ${maxFiles} files in tracked roots`;
          break;
        }
        addFile(full);
      }
    } else {
      const own = await filesOfRoot(root);
      for (const file of own.filter((f) => !matchesAnyDir(f, excluded))) {
        if (toProcess.length < maxFiles) addFile(file);
        else incompleteReason = `more than ${maxFiles} files in tracked roots`;
      }
      if (own.length === 0) await walkDir(root, true);
    }
  }
  const phase1Count = toProcess.length;
  const phase1Incomplete = Boolean(incompleteReason);
  // Phase 2: walk git-seeded roots with any remaining budget to capture gitignored dirs
  // (e.g. blackbox/). If the previous manifest skipped gitignored files or this walk
  // overflows the cap/deadline, drop any unstable partial gitignored tail so large build
  // caches never cause phantom adds/deletes or starve hashing of real repo edits.
  if (gitSeededRoots.size > 0 && !phase1Incomplete) {
    if (opts.previous?.gitignoredSkipped) {
      gitignoredSkipped = true;
      incompleteReason ??= opts.previous.incompleteReason;
    } else {
      for (const root of gitSeededRoots) {
        if (incompleteReason) break;
        await walkDir(root, true, { phase2: true });
      }
      if (incompleteReason) {
        for (let i = phase1Count; i < toProcess.length; i++) {
          seen.delete(toProcess[i]!.absPath);
        }
        toProcess.length = phase1Count;
        gitignoredSkipped = true;
      }
    }
  }

  const walkedTargets: string[] = [];
  for (const rawTarget of opts.includePaths ?? []) {
    // Relative targets are anchored at the primary root, as documented.
    const abs = path.resolve(roots[0] ?? process.cwd(), rawTarget);
    try {
      const st = await lstat(abs);
      if (st.isDirectory()) {
        await walkDir(abs, false, { ignoreIncomplete: true, cap: maxFiles + 1_000 });
        if (!incompleteReason) walkedTargets.push(abs);
      } else if (st.isFile() || st.isSymbolicLink()) {
        addFile(abs);
      }
    } catch {
      // Target may not exist yet before the run creates it.
    }
  }

  const unscannedDirs: string[] = [];
  for (const full of activeRoots.flatMap((root) => [...TOP_SKIP].map((n) => path.join(root, n)))) {
    const st = await lstat(full).catch(() => undefined);
    const walked = st?.isDirectory() && walkedTargets.some((dir) => isEqualOrInside(full, dir));
    if (st && !walked) unscannedDirs.push(toRelativeTrackedPath(primaryRoot, full));
  }

  // Outside every cap: a planted hook must show however large the tree is. Beside the
  // hashing, so that it does not use up the time the files have.
  const scanControl = async () => {
    const own = await rootControl;
    const relativeHooks = own.some((scan) => scan.relativeHooks);
    const nested: ControlScan[] = [];
    await runPool([...new Set(nestedDotGits)], IO_CONCURRENCY, async (dotGit) => {
      nested.push(await nestedControl(dotGit, relativeHooks));
    });
    const earlier = { targets: opts.previous?.control ?? [] };
    const scan = mergeControl([earlier, ...own, ...nested]);
    return { targets: scan.targets, ...(await readControl(scan)) };
  };
  const controlScan = scanControl();
  controlScan.catch(() => {});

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
  const control = await controlScan;
  incompleteReason ??= control.unknown;
  for (const { path: absPath, state, doubt: _doubt, ...file } of control.files) {
    const relPath = toRelativeTrackedPath(primaryRoot, absPath);
    const asked = seen.has(absPath) || roots.some((root) => isEqualOrInside(absPath, root));
    const watchOnly = asked ? {} : { watchOnly: true as const };
    files.set(absPath, { absPath, relPath, ...file, gitState: state, ...watchOnly });
  }

  return {
    roots,
    files,
    control: control.targets,
    ...(incompleteReason ? { incompleteReason } : {}),
    ...(gitignoredSkipped ? { gitignoredSkipped: true } : {}),
    ...(unscannedDirs.length ? { unscannedDirs } : {}),
  };
}

/** Annotates which changed files are gitignored via one batched `git check-ignore`. */
async function findGitignored(cwd: string, relPaths: string[]): Promise<Set<string>> {
  if (relPaths.length === 0) return new Set();
  const relativeOnly = relPaths
    .filter((p) => !path.isAbsolute(p))
    .map((p) => p.replaceAll("\\", "/"));
  if (relativeOnly.length === 0) return new Set();
  const toSet = (raw: string) =>
    new Set(
      raw
        .split("\0")
        .filter(Boolean)
        .map((p) => p.replaceAll("\\", "/")),
    );
  return new Promise((resolve) => {
    const child = startGit(
      [...SAFE_GIT, "check-ignore", "--stdin", "-z"],
      {
        cwd,
        env: safeGitEnv(),
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      // git check-ignore exits 1 when none of the paths are ignored.
      (_err, stdout) => resolve(toSet(stdout)),
    );
    child?.stdin?.on("error", () => {});
    child?.stdin?.end(`${relativeOnly.join("\0")}\0`);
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

/**
 * Full untruncated change list per `WriteSummary` produced by `diffFileManifests`,
 * so `finalizeBackup` never deletes backups for changed/deleted files #201+ even
 * when callers forward only the `WriteSummary` object.
 */
const fullChangesBySummary = new WeakMap<WriteSummary, readonly ChangedFile[]>();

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
  const isOutside = (file: string) => !before.roots.some((root) => isEqualOrInside(file, root));

  for (const absPath of [...allPaths].sort()) {
    const b = before.files.get(absPath);
    const a = after.files.get(absPath);
    // A linked worktree that came or went, as `git worktree add` and `remove` do.
    if ((b ?? a)?.gitState === ROUTINE && !(b && a)) continue;
    // The first scan did not look there, so nothing says that the file is new.
    if (!b && a?.gitState && isOutside(absPath) && !isControlled(before.control ?? [], absPath)) {
      continue;
    }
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
      if (after.gitignoredSkipped) {
        try {
          await lstat(absPath);
          continue; // Still on disk; only absent from `after` because gitignored walk was skipped.
        } catch {
          // Genuinely deleted on disk.
        }
      }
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
      const sameToGit = b.gitState !== undefined && b.gitState === a.gitState;
      if (b.sha256 !== a.sha256 && !sameToGit) {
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

  // Ask each root's own repository: a change under an extra `dirs` root is
  // reported by absolute path and is ignored, or not, by that root's rules.
  const byRoot = new Map<string, { rel: string; entry: ChangedFile }[]>();
  const rootsDeepestFirst = [...new Set([opts.cwd, ...before.roots])].sort(
    (a, b) => b.length - a.length,
  );
  for (const c of rawChanges) {
    const root = rootsDeepestFirst.find((r) => {
      const rel = path.relative(r, c.absPath);
      return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    });
    if (!root) continue;
    const list = byRoot.get(root) ?? [];
    list.push({ rel: path.relative(root, c.absPath), entry: c.entry });
    byRoot.set(root, list);
  }
  await Promise.all(
    [...byRoot].map(async ([root, list]) => {
      const ignored = await findGitignored(
        root,
        list.map((c) => c.rel),
      );
      for (const c of list) if (ignored.has(c.rel.replaceAll("\\", "/"))) c.entry.gitignored = true;
    }),
  );
  // The run's own edits are rarely gitignored; list them before build output and caches.
  rawChanges.sort(
    (a, b) => Number(a.entry.gitignored ?? false) - Number(b.entry.gitignored ?? false),
  );

  const violations = opts.allowedWritePaths?.length
    ? findWriteScopeViolations(
        rawChanges.map((c) => c.absPath),
        opts.allowedWritePaths,
        opts.cwd,
      )
    : [];

  const truncated = rawChanges.length > MAX_REPORTED_CHANGES;
  const reason = before.incompleteReason ?? after.incompleteReason;
  const unscannedDirs = [
    ...new Set([...(before.unscannedDirs ?? []), ...(after.unscannedDirs ?? [])]),
  ];
  const allEntries = rawChanges.map((c) => c.entry);
  const summary: WriteSummary = {
    changedFiles: allEntries.slice(0, MAX_REPORTED_CHANGES),
    totalChanged: rawChanges.length,
    ...(truncated ? { truncated: true } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.scopeLabel ? { scope: opts.scopeLabel } : {}),
    ...(violations.length ? { scopeViolations: violations } : {}),
    ...(reason ? { reason } : {}),
    ...(unscannedDirs.length ? { unscannedDirs } : {}),
  };
  fullChangesBySummary.set(summary, allEntries);
  return summary;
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
    if (entry.size > MAX_HASH_BYTES) continue;
    const remaining = MAX_BACKUP_TOTAL_BYTES - bytes;
    if (remaining <= 0) break;
    if (entry.size > remaining) continue;
    const dest = resolveBackupDest(filesDir, entry.relPath);
    if (!dest) continue;
    try {
      const written = await copyRegularFileBounded(
        absPath,
        dest,
        Math.min(MAX_HASH_BYTES, remaining),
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
 * Keeps only pre-run copies of files that actually changed or were deleted, and
 * writes `manifest.json` with restore info and before/after hashes. Removes the
 * backup directory completely when zero files changed.
 */
export async function finalizeBackup(
  backup: BackupHandle | undefined,
  summary: WriteSummary,
  allChangedPaths?: Iterable<string>,
): Promise<string | undefined> {
  if (!backup) return undefined;
  const recorded = fullChangesBySummary.get(summary);
  const changedSet = allChangedPaths
    ? new Set(allChangedPaths)
    : recorded
      ? new Set(recorded.map((c) => c.path))
      : summary.truncated || summary.totalChanged > summary.changedFiles.length
        ? undefined
        : new Set(summary.changedFiles.map((c) => c.path));

  if (summary.totalChanged === 0 && (changedSet?.size ?? 0) === 0) {
    await rm(backup.dir, { recursive: true, force: true }).catch(() => {});
    return undefined;
  }

  const kept: Record<string, string> = {};
  for (const [relPath, dest] of backup.copied) {
    if (!changedSet || changedSet.has(relPath)) {
      kept[relPath] = dest;
    } else {
      await rm(dest, { force: true }).catch(() => {});
    }
  }
  // A directory something else removed is not a backup: never report its path.
  const saved = await writeFile(
    path.join(backup.dir, "manifest.json"),
    JSON.stringify({ changedFiles: recorded ?? summary.changedFiles, backups: kept }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  ).then(
    () => true,
    () => false,
  );
  return saved ? backup.dir : undefined;
}

/** Captures pre-run manifest, git truth (`HEAD`/branch), and optional backup; returns post-run collector (`AG-23`). */
export async function startWriteTracking(opts: {
  runId: string;
  roots: string[];
  cwd: string;
  writePaths?: string[];
  writableDirs?: string[];
  backup: boolean;
  scopeLabel?: string;
  allowedPaths?: string[];
  /**
   * The sandbox confines this run to `allowedPaths`, and the write lock lets a
   * disjoint writer share its checkout: attribute and back up only that scope,
   * or the other writer's files show up as this run's changes (PR #102 review).
   */
  scopeOnly?: boolean;
  onGitBefore?: (before: GitBeforeSnapshot) => void;
  onSummary: (summary: WriteSummary) => void;
}): Promise<() => Promise<WriteSummary | undefined>> {
  const canonWritePaths = (opts.writePaths ?? []).map((p) => canonical(p, opts.cwd));
  const excludeScratch = (opts.writableDirs ?? [])
    .map((dir) => path.resolve(opts.cwd, dir))
    .filter((resolvedDir) => {
      const cDir = canonical(resolvedDir, opts.cwd);
      return !canonWritePaths.some((wp) => pathsOverlap(cDir, wp));
    });
  const scoped = opts.scopeOnly === true && (opts.allowedPaths?.length ?? 0) > 0;
  const manifestOpts = scoped
    ? {
        includePaths: opts.writePaths?.length ? opts.writePaths : opts.allowedPaths,
        includeOnly: true,
        ...(excludeScratch.length ? { excludeDirs: excludeScratch } : {}),
      }
    : {
        includePaths: opts.writePaths,
        ...(excludeScratch.length ? { excludeDirs: excludeScratch } : {}),
      };
  const [beforeManifest, beforeGit] = await Promise.all([
    captureFileManifest(opts.roots, manifestOpts),
    captureGitBefore(opts.cwd),
  ]);
  if (beforeGit) opts.onGitBefore?.(beforeGit);
  const backupHandle: BackupHandle | undefined = opts.backup
    ? await createPreRunBackup(opts.runId, beforeManifest)
    : undefined;
  return async () => {
    const [afterManifest, gitTruth] = await Promise.all([
      captureFileManifest(opts.roots, {
        ...manifestOpts,
        previous: beforeManifest,
      }),
      captureGitAfter(beforeGit),
    ]);
    const summary = await diffFileManifests(beforeManifest, afterManifest, {
      cwd: opts.cwd,
      scopeLabel: opts.scopeLabel,
      allowedWritePaths: opts.allowedPaths,
    });
    if (gitTruth) summary.git = gitTruth;
    if (backupHandle) {
      const keptDir = await finalizeBackup(backupHandle, summary);
      if (keptDir) summary.backupDir = keptDir;
    }
    opts.onSummary(summary);
    return summary;
  };
}
