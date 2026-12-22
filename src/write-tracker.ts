import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, type Dirent, type Stats } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { agyStateRoots, confinedRoots, isEqualOrInside } from "./confine.js";
import { pathsOverlap } from "./concurrency.js";
import { canonical } from "./egress.js";
import {
  isControlled,
  mergeControl,
  nestedControl,
  readControl,
  readControlFile,
  repoControl,
  ROUTINE,
  type ControlScan,
  type ControlTarget,
} from "./git-control.js";
import { SAFE_GIT, safeGitEnv, startGit } from "./git-safe.js";
import { captureGitAfter, captureGitBefore, type GitBeforeSnapshot } from "./git-truth.js";
import type { ChangedFile, WriteSummary } from "./run-store.js";
import { ALWAYS_SKIP, isGone, matchesAnyDir, TOP_SKIP } from "./worktree.js";
import {
  createPreRunBackup,
  finalizeBackup,
  recordFullChanges,
  type BackupHandle,
} from "./write-backup.js";

const exec = promisify(execFile);

const MAX_FILES = 15_000;
const MAX_HASH_BYTES = 16 * 1024 * 1024;
const MAX_REPORTED_CHANGES = 200;
const DEADLINE_MS = 10_000;
const IO_CONCURRENCY = 24;
const REHASH_ALWAYS_LIMIT = 1_500;
/** After its time for hashing, the second look may still take this long for the other files. */
const STAT_GRACE_MS = 5_000;

export interface FileEntry {
  absPath: string;
  relPath: string;
  mode: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sha256: string;
  /** The scan had no time left to read the file, so `sha256` is no hash of its content. */
  unread?: true;
  /** For a git control file: equal for two versions that mean the same to git. */
  gitState?: string;
  /** Outside every root and not named by the caller: watched, but never copied to a backup. */
  watchOnly?: true;
}

export interface FileManifest {
  roots: string[];
  /** When the scan began. */
  startedAt?: number;
  /** The file behind each root that is a link to one. */
  leadsTo?: ReadonlyMap<string, string>;
  /** Those of `roots` that were read as such: none of them for a scan of `includePaths` only. */
  scannedRoots?: readonly string[];
  files: Map<string, FileEntry>;
  incompleteReason?: string;
  /** Folders that are there, but could not be listed. */
  unlistedDirs?: ReadonlySet<string>;
  /** What `includePaths` named, as it was named: a link or another spelling may lead there. */
  named?: ReadonlySet<string>;
  /**
   * Files found by their own name in their own folder. Git and a caller can also name a file
   * by another spelling, or by a link that leads to it.
   */
  onTree?: ReadonlySet<string>;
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

/**
 * A write, a rename or a chmod moves `ctimeMs`. Unlike `mtimeMs`, a program cannot put it
 * back, except on file systems that do not keep one, such as FAT.
 */
type FileStat = Pick<Stats, "mode" | "size" | "mtimeMs" | "ctimeMs" | "ino">;

const untouched = (a: FileStat, b: FileStat): boolean =>
  a.ino === b.ino &&
  a.ctimeMs === b.ctimeMs &&
  a.mtimeMs === b.mtimeMs &&
  a.size === b.size &&
  a.mode === b.mode;

/** The entry of a file, with its content hash unless there is no time left for it. */
async function readEntry(
  file: Pick<FileEntry, "absPath" | "relPath">,
  st: Stats,
  late: boolean,
): Promise<FileEntry> {
  const { mode, size, mtimeMs, ctimeMs, ino } = st;
  const sha256 = late
    ? `unread:${size}:${ctimeMs}`
    : st.isSymbolicLink()
      ? `symlink:${size}:${mode}:${Math.trunc(mtimeMs)}`
      : await hashFile(file.absPath, size, mode, mtimeMs);
  const { absPath, relPath } = file;
  return {
    absPath,
    relPath,
    mode,
    size,
    mtimeMs,
    ctimeMs,
    ino,
    sha256,
    ...(late ? { unread: true } : {}),
  };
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

/** The file behind a root that is a link, however many links lead there. */
async function fileBehind(root: string): Promise<string | undefined> {
  try {
    const isLink = (await lstat(root)).isSymbolicLink();
    return isLink && (await stat(root)).isFile() ? canonical(root) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A root that is a file, and the file behind it when it is a link. None for a folder. A target
 * that the first scan did not see is no new file, unless its change time says that the run
 * wrote it. A run starts after that scan, so the same millisecond is still before it.
 */
async function filesOfRoot(
  root: string,
  target: string | undefined,
  previous: FileManifest | undefined,
): Promise<string[]> {
  try {
    const st = await stat(root);
    if (!st.isFile()) return [];
    if (target === undefined) return [root];
    const isOld = Math.trunc(st.ctimeMs) <= (previous?.startedAt ?? -Infinity);
    return isOld && !previous?.files.has(target) ? [root] : [root, target];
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
  const startedAt = Date.now();
  const deadline = startedAt + DEADLINE_MS;
  const files = new Map<string, FileEntry>();
  const primaryRoot = roots[0] ?? process.cwd();
  let incompleteReason: string | undefined;
  let gitignoredSkipped = false;
  const gitSeededRoots = new Set<string>();

  const toProcess: { absPath: string; relPath: string }[] = [];
  const seen = new Set<string>();
  const nestedDotGits: string[] = [];
  const unlistedDirs = new Set<string>();
  const onTree = new Set<string>();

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
    } catch (err) {
      if (!isGone(err)) unlistedDirs.add(dir);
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
        onTree.add(full);
      }
    }
  };

  // Only-included with nothing included would track nothing and report a clean
  // run whatever it wrote: fall back to the roots instead.
  const onlyIncluded = opts.includeOnly === true && (opts.includePaths?.length ?? 0) > 0;
  const activeRoots = (onlyIncluded ? [] : roots).filter(
    (root) => !confinedRoots([root]).some((p) => matchesAnyDir(p, stateDirs)),
  );
  const leadsTo = new Map<string, string>();
  for (const root of activeRoots) {
    const target = await fileBehind(root);
    if (target !== undefined) leadsTo.set(root, target);
  }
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
      const own = await filesOfRoot(root, leadsTo.get(root), opts.previous);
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

  const named = new Set<string>();
  const walkedTargets: string[] = [];
  for (const rawTarget of opts.includePaths ?? []) {
    // Relative targets are anchored at the primary root, as documented.
    const abs = path.resolve(roots[0] ?? process.cwd(), rawTarget);
    try {
      const st = await lstat(abs);
      named.add(abs);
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
  const entryAt = treeLookup(activeRoots, named);

  await runPool(toProcess, IO_CONCURRENCY, async (file) => {
    const late = Date.now() > deadline;
    if (late) incompleteReason ??= `write-tracking hash exceeded ${DEADLINE_MS / 1000}s`;
    try {
      const st = await lstat(file.absPath);
      if (!st.isFile() && !st.isSymbolicLink()) return;
      if (!onTree.has(file.absPath)) {
        const entry = await entryAt(file.absPath).catch(() => undefined);
        if (entry) onTree.add(file.absPath);
      }
      const prev = skipUnchangedHash ? prevFiles?.get(file.absPath) : undefined;
      const known = prev && !prev.unread && untouched(prev, st);
      files.set(file.absPath, known ? prev : await readEntry(file, st, late));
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
    startedAt,
    files,
    control: control.targets,
    ...(incompleteReason ? { incompleteReason } : {}),
    ...(unlistedDirs.size ? { unlistedDirs } : {}),
    scannedRoots: activeRoots,
    ...(leadsTo.size ? { leadsTo } : {}),
    ...(named.size ? { named } : {}),
    onTree,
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
 * Looks up a path the way a scan finds it: folder by folder, by its exact name, and never
 * through a link. `lstat` alone also finds a file by another spelling of its name on some
 * disks, and by a link that took the place of its folder. A root is read wherever it leads,
 * and a folder that the caller `named` as long as it is one. With `throughLinks`, a folder on
 * the way may be a link.
 */
function treeLookup(
  roots: readonly string[],
  named: ReadonlySet<string> = new Set(),
  throughLinks = false,
) {
  const anchors = [...roots, ...named];
  const listings = new Map<string, Promise<Map<string, Dirent> | undefined>>();
  const read = async (dir: string) => {
    const isStart =
      roots.includes(dir) ||
      dir === path.dirname(dir) ||
      !anchors.some((anchor) => isEqualOrInside(dir, anchor));
    try {
      if (!isStart) {
        const own = named.has(dir) ? await lstat(dir) : await entryAt(dir);
        const leadsOn = own?.isDirectory() || (throughLinks && own?.isSymbolicLink());
        if (!leadsOn) return undefined;
      }
      const entries = await readdir(dir, { withFileTypes: true });
      return new Map(entries.map((entry) => [entry.name, entry]));
    } catch (err) {
      if (isGone(err)) return undefined;
      throw err;
    }
  };
  const entryAt = async (file: string): Promise<Dirent | undefined> => {
    const dir = path.dirname(file);
    let listing = listings.get(dir);
    if (!listing) listings.set(dir, (listing = read(dir)));
    return (await listing)?.get(path.basename(file));
  };
  return entryAt;
}

/**
 * The files after the run, with what the later scan missed because it ran out of time or a
 * limit cut it off, and without the files that only a link or another spelling still leads
 * to. `unknown` holds the files that could not be looked at.
 */
async function completeScan(before: FileManifest, after: FileManifest) {
  const files = new Map(after.files);
  const unknown = new Set<string>();
  // Only a file that was found by its own name must still have it.
  const needsName = ({ absPath, gitState }: FileEntry) =>
    gitState !== undefined || Boolean(before.onTree?.has(absPath) && !before.named?.has(absPath));
  const second: FileEntry[] = [];
  for (const b of before.files.values()) {
    const a = after.files.get(b.absPath);
    const lostName = b.gitState === undefined && needsName(b) && !after.onTree?.has(b.absPath);
    if (!a || lostName || (a.unread && !untouched(b, a))) second.push(b);
  }
  const controlDirs = second.filter((b) => b.gitState).map((b) => path.dirname(b.absPath));
  const roots = before.scannedRoots ?? before.roots;
  const inTree = treeLookup([...roots, ...controlDirs], before.named);
  // A root that is a file is read wherever its folder leads, as a root that is a folder is.
  const asRoot = treeLookup(roots, before.named, true);
  const entryAt = (file: string) => (roots.includes(file) ? asRoot(file) : inTree(file));
  const deadline = Date.now() + DEADLINE_MS;
  await runPool(second, IO_CONCURRENCY, async (b) => {
    const { absPath, relPath } = b;
    const a = after.files.get(absPath);
    const now = Date.now();
    if (now > deadline + STAT_GRACE_MS) {
      // One that the scan found by its name is reported as it is.
      if (!a || !after.onTree?.has(absPath)) unknown.add(relPath);
      return;
    }
    files.delete(absPath);
    try {
      if (needsName(b) && !(await entryAt(absPath))) return;
      if (a && !a.unread) {
        files.set(absPath, a);
        return;
      }
      const st = await lstat(absPath);
      if (!st.isFile() && !st.isSymbolicLink()) return;
      if (b.gitState !== undefined) {
        const read = await readControlFile({ path: absPath, kind: "file" });
        if (read) files.set(absPath, { ...b, ...read, gitState: read.state });
        return;
      }
      files.set(absPath, untouched(b, st) ? b : await readEntry(b, st, now > deadline));
    } catch (err) {
      if (isGone(err)) return;
      if (a) files.set(absPath, a);
      unknown.add(relPath);
    }
  });
  return { files, unknown };
}

/**
 * True when a root leads to another file than before, also when only a link on the way changed.
 * A target that came or went at the same place is a change of that file, not of the root.
 */
function leadsElsewhere(
  root: string,
  before: FileManifest,
  after: FileManifest,
  afterFiles: ReadonlyMap<string, FileEntry>,
): boolean {
  const was = before.leadsTo?.get(root);
  const is = after.leadsTo?.get(root);
  if (was === is) return false;
  if (was === undefined) return !afterFiles.has(is!);
  return is !== undefined || afterFiles.has(was);
}

/** Why a report can miss a change, or name one that was none. */
function doubtAbout(before: FileManifest, after: FileManifest, unknown: number) {
  const unseen = [...(after.leadsTo ?? [])].filter(
    ([root, file]) =>
      before.leadsTo?.get(root) !== file &&
      !before.files.has(file) &&
      !before.roots.some((dir) => isEqualOrInside(file, dir)),
  );
  const was = before.unlistedDirs ?? new Set<string>();
  const is = after.unlistedDirs ?? new Set<string>();
  const locked = [...new Set([...was, ...is])].filter((dir) => was.has(dir) !== is.has(dir));
  const reasons = [
    before.incompleteReason ?? after.incompleteReason,
    unknown && `${unknown} file(s) could not be checked after the run`,
    locked.length && `${locked.length} folder(s) could not be listed before or after the run`,
    unseen.length &&
      `${unseen.length} root(s) now lead to a file that was not looked at before the run`,
  ];
  return reasons.filter(Boolean).join("; ") || undefined;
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
  const { files: afterFiles, unknown } = await completeScan(before, after);
  const allPaths = new Set([...before.files.keys(), ...afterFiles.keys()]);
  const rawChanges: { absPath: string; entry: ChangedFile }[] = [];
  const isOutside = (file: string) => !before.roots.some((root) => isEqualOrInside(file, root));

  for (const absPath of [...allPaths].sort()) {
    const b = before.files.get(absPath);
    const a = afterFiles.get(absPath);
    // A linked worktree that came or went, as `git worktree add` and `remove` do.
    if ((b ?? a)?.gitState === ROUTINE && !(b && a)) continue;
    // The first scan did not look there, so nothing says that the file is new.
    if (!b && a?.gitState && isOutside(absPath) && !isControlled(before.control ?? [], absPath)) {
      continue;
    }
    if (b && !a && unknown.has(b.relPath)) continue;
    if (b && a && (b.unread || a.unread) && untouched(b, a)) continue;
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
      const sameToGit = b.gitState !== undefined && b.gitState === a.gitState;
      const differs = b.sha256 !== a.sha256 && !sameToGit;
      if (differs || leadsElsewhere(absPath, before, after, afterFiles)) {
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
  const reason = doubtAbout(before, after, unknown.size);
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
  recordFullChanges(summary, { changes: allEntries, unverified: unknown });
  return summary;
}

/** Reports what the run wrote. For one that `neverRan` it only removes the backup. */
export type CollectWrites = (run?: { neverRan: boolean }) => Promise<WriteSummary | undefined>;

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
}): Promise<CollectWrites> {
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
  return async (run) => {
    if (run?.neverRan) {
      await finalizeBackup(backupHandle, { changedFiles: [], totalChanged: 0 });
      return undefined;
    }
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
