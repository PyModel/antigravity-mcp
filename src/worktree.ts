import { execFile, spawn } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, readdir, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { agyStateRoots, confinedRoots } from "./confine.js";

const exec = promisify(execFile);

/**
 * Evidence about whether a run changed the workspace.
 *
 * `changed: undefined` means the snapshot could not cover the tree, which is
 * reported as unknown rather than as proof of either outcome.
 */
export interface TreeSnapshot {
  /** Opaque digest of the tree's observable state, or undefined when uncovered. */
  digest?: string;
  /** How the snapshot was taken, for the message the caller sees. */
  method: "git" | "scan" | "none";
  /** The method of every root, when several were combined. */
  methods?: string;
  /** Why coverage is incomplete, when it is. */
  reason?: string;
}

export interface SnapshotOptions {
  /** Extra directories excluded from read-only violation detection (e.g. scratch_dir). */
  excludeDirs?: string[];
}

export const ALWAYS_SKIP: ReadonlySet<string> = new Set([".git"]);
export const TOP_SKIP: ReadonlySet<string> = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
]);
const MAX_ENTRIES = 20_000;
const IGNORED_DIR_ENTRIES = 1_000;
const DEADLINE_MS = 10_000;
const GIT_TIMEOUT_MS = DEADLINE_MS;

function normalizeDirPath(p: string, isWin: boolean): string {
  const s = isWin ? p.replaceAll("/", "\\").toLowerCase() : p;
  if (!isWin) return s.replace(/\/+/g, "/");
  return s.startsWith("\\\\") ? `\\\\${s.slice(2).replace(/\\+/g, "\\")}` : s.replace(/\\+/g, "\\");
}

export function matchesAnyDir(
  full: string,
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const isWin = platform === "win32";
  const sep = isWin ? "\\" : "/";
  const target = normalizeDirPath(full, isWin);
  for (const rawDir of dirs) {
    const dir = normalizeDirPath(rawDir, isWin);
    if (!dir) continue;
    const isRoot =
      dir === sep || (isWin && (/^[a-z]:\\$/.test(dir) || /^\\\\[^\\]+\\[^\\]+\\?$/.test(dir)));
    if (isRoot) {
      const rootPrefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
      if (target === dir || target === rootPrefix || target.startsWith(rootPrefix)) return true;
      continue;
    }
    const base = dir.endsWith(sep) ? dir.slice(0, -1) : dir;
    if (target === base || target.startsWith(`${base}${sep}`)) return true;
  }
  return false;
}

/** Streams `git <args>` into a SHA-256 hex digest; resolves undefined on failure/timeout. */
function hashGitDigest(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const child = spawn("git", ["--no-optional-locks", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (d: Buffer) => hash.update(d));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 && signal === null ? hash.digest("hex") : undefined);
    });
  });
}

const MAX_LISTING_BYTES = 64 * 1024 * 1024;

/** Collects `git <args>` stdout; resolves undefined on failure, timeout, or past 64 MiB. */
function gitStdout(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    const child = spawn("git", ["--no-optional-locks", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    timer.unref();
    child.stdout.on("data", (d: Buffer) => {
      bytes += d.length;
      if (bytes > MAX_LISTING_BYTES) child.kill("SIGKILL");
      else chunks.push(d);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 && signal === null ? Buffer.concat(chunks).toString("utf8") : undefined);
    });
  });
}

interface Budget {
  seen: number;
  max: number;
  deadline: number;
}

type Stop = "entries" | "deadline" | "unreadable";

function overBudget(budget: Budget): Stop | undefined {
  if (++budget.seen > budget.max) return "entries";
  if (Date.now() > budget.deadline) return "deadline";
  return undefined;
}

const describe = (stop: Stop): string =>
  stop === "entries"
    ? `more than ${MAX_ENTRIES} entries`
    : stop === "unreadable"
      ? "a workspace path could not be read"
      : `scan exceeded ${DEADLINE_MS / 1000}s`;

/**
 * Hashes the metadata of every entry under `dir`, depth first, in sorted name order.
 * Runs `lstat` concurrently per directory while feeding the hash in deterministic order.
 */
async function walk(
  hash: Hash,
  dir: string,
  budget: Budget,
  top: boolean,
  excludedDirs: readonly string[],
): Promise<Stop | undefined> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return "unreadable";
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const kept: { full: string; isDir: boolean }[] = [];
  for (const e of entries) {
    if (ALWAYS_SKIP.has(e.name) || (top && TOP_SKIP.has(e.name))) continue;
    const full = path.join(dir, e.name);
    if (matchesAnyDir(full, excludedDirs)) continue;
    kept.push({ full, isDir: e.isDirectory() });
  }

  // Charge budget & stat in parallel batches of 32 for fast I/O without over-statting past cap.
  const stats = new Array<{ mode: number; size: number; mtimeMs: number } | null>(kept.length);
  for (let start = 0; start < kept.length; start += 32) {
    const end = Math.min(kept.length, start + 32);
    if (Date.now() > budget.deadline) return "deadline";
    const batch = kept.slice(start, end);
    const results = await Promise.all(
      batch.map((item) =>
        lstat(item.full).then(
          (st) => ({ mode: st.mode, size: st.size, mtimeMs: st.mtimeMs }),
          () => null,
        ),
      ),
    );
    for (let i = 0; i < results.length; i++) stats[start + i] = results[i]!;
  }

  for (let i = 0; i < kept.length; i++) {
    const over = overBudget(budget);
    if (over) return over;
    const item = kept[i]!;
    const st = stats[i];
    if (!st) return "unreadable";
    hash.update(item.full).update("\0").update(`${st.mode}:${st.size}:${st.mtimeMs}`).update("\0");
    if (item.isDir) {
      const incomplete = await walk(hash, item.full, budget, false, excludedDirs);
      if (incomplete) return incomplete;
    }
  }
  return undefined;
}

/**
 * True when `rel` names a top-level dependency/build tree directly beneath
 * `root`. Normalizing `root` matters on Windows where `git rev-parse
 * --show-toplevel` returns forward slashes while `path.dirname` returns
 * backslashes.
 */
export function isTopLevelSkip(root: string, rel: string, pathApi: typeof path = path): boolean {
  const normalizedRoot = pathApi.resolve(root);
  const full = pathApi.join(normalizedRoot, rel);
  return TOP_SKIP.has(pathApi.basename(full)) && pathApi.dirname(full) === normalizedRoot;
}

/**
 * Hashes the paths git lists but will not read for us: untracked directories
 * (a nested repository), ignored files, and ignored directories. A file is one
 * lstat. A directory is walked by metadata up to IGNORED_DIR_ENTRIES, then
 * hashed as truncated, except a dependency or build tree at the repository top
 * (`node_modules`, `.venv`, `dist`…), which counts as a single entry: its mtime
 * moves when a direct child comes or goes, and a rewrite deeper inside it is
 * the accepted blind spot.
 */
async function hashListed(
  hash: Hash,
  root: string,
  rels: string[],
  budget: Budget,
  excludedDirs: readonly string[],
): Promise<Stop | undefined> {
  const candidates: { rel: string; full: string }[] = [];
  for (const rel of rels) {
    const full = path.join(root, rel);
    if (matchesAnyDir(full, excludedDirs)) continue;
    candidates.push({ rel, full });
  }
  const stats = await Promise.all(
    candidates.map(({ full }) =>
      lstat(full).then(
        async (st) => ({
          mode: st.mode,
          size: st.size,
          mtimeMs: st.mtimeMs,
          target: st.isSymbolicLink() ? await readlink(full).catch(() => "") : "",
        }),
        () => null,
      ),
    ),
  );
  for (let i = 0; i < candidates.length; i++) {
    const over = overBudget(budget);
    if (over) return over;
    const { rel, full } = candidates[i]!;
    const st = stats[i];
    if (!st) return "unreadable";
    hash
      .update(full)
      .update("\0")
      .update(`${st.mode}:${st.size}:${st.mtimeMs}:${st.target}`)
      .update("\0");
    if (!rel.endsWith("/")) continue;
    if (isTopLevelSkip(root, rel)) continue;
    const inner: Budget = { seen: 0, max: IGNORED_DIR_ENTRIES, deadline: budget.deadline };
    const stop = await walk(hash, full, inner, false, excludedDirs);
    budget.seen += inner.seen;
    if (stop === "deadline" || stop === "unreadable") return stop;
    if (stop === "entries") hash.update("truncated\0");
  }
  return undefined;
}

/** Pathspecs leaving excluded dirs out of every git listing, when inside the repository. */
export function gitExclusions(
  root: string,
  excludedDirs: readonly string[],
  pathApi: typeof path = path,
): string[] {
  const normalizedRoot = pathApi.resolve(root);
  const specs: string[] = [];
  const seen = new Set<string>();
  for (const dir of excludedDirs) {
    const rel = pathApi.relative(normalizedRoot, pathApi.resolve(dir));
    if (rel && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)) {
      const posixRel = pathApi.sep === "\\" ? rel.replaceAll("\\", "/") : rel;
      if (!seen.has(posixRel)) {
        seen.add(posixRel);
        specs.push(`:(exclude,top,literal)${posixRel}`);
      }
    }
  }
  return specs.length ? ["--", ".", ...specs] : [];
}

function hashContentsDigest(root: string, files: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    const hash = createHash("sha256");
    const child = spawn(
      "git",
      ["--no-optional-locks", "-c", "core.quotePath=false", "hash-object", "--stdin-paths"],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    timer.unref();
    child.stdin.on("error", () => {});
    child.stdout.on("data", (d: Buffer) => hash.update(d));
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 && signal === null ? hash.digest("hex") : undefined);
    });
    child.stdin.end(`${files.join("\n")}\n`);
  });
}

async function gitSnapshot(
  cwd: string,
  excludedDirs: readonly string[],
): Promise<TreeSnapshot | undefined> {
  try {
    const budget: Budget = { seen: 0, max: MAX_ENTRIES, deadline: Date.now() + DEADLINE_MS };
    const { stdout: top } = await exec("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
    });
    const root = path.resolve(top.trim());
    const skip = gitExclusions(root, excludedDirs);

    // Wave 1: one status walk lists tracked changes, untracked files (`??`) and
    // ignored paths (`!!`, a matching directory collapsed to `dir/`), replacing
    // the separate status and two ls-files walks. `diff HEAD` starts at once too;
    // only an unborn HEAD needs the `--cached` form, rerun below.
    const diffTail = ["--binary", "--no-ext-diff", "--no-color", ...skip];
    const [head, statusOut, headDiff] = await Promise.all([
      exec("git", ["rev-parse", "HEAD"], {
        cwd: root,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
      })
        .then((r) => r.stdout)
        .catch(() => ""),
      gitStdout(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        ...skip,
      ]),
      hashGitDigest(root, ["diff", "HEAD", ...diffTail]),
    ]);
    if (statusOut === undefined) return undefined;
    // Ignored entries stay out of the status digest: git does not apply the
    // exclude pathspecs to them, and they are hashed by metadata below, where
    // excluded directories are dropped.
    const status = createHash("sha256");
    const untracked: string[] = [];
    const ignored: string[] = [];
    const fields = statusOut.split("\0");
    for (let i = 0; i < fields.length; i++) {
      const entry = fields[i]!;
      if (entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      if (xy === "!!") {
        ignored.push(entry.slice(3));
        continue;
      }
      status.update(entry).update("\0");
      if (xy === "??") untracked.push(entry.slice(3));
      else if (xy.includes("R") || xy.includes("C")) {
        // rename/copy: the next field is the source path
        status.update(fields[++i] ?? "").update("\0");
      }
    }
    const statusDigest = status.digest("hex");

    // Route directories, control-char / leading-quote paths (which git hash-object
    // tries to C-unquote even with core.quotePath=false), symlinks, and non-regular
    // files (FIFOs, sockets, devices) to metadata hashing via lstat.
    const byMeta: string[] = [];
    const candidates: string[] = [];
    for (const f of untracked) {
      if (f.endsWith("/") || f.includes("\n") || f.includes("\r") || f.startsWith('"')) {
        byMeta.push(f);
      } else {
        candidates.push(f);
      }
    }
    if (candidates.length > MAX_ENTRIES) return undefined;

    const byContent: string[] = [];
    for (let start = 0; start < candidates.length; start += 32) {
      if (Date.now() > budget.deadline) return undefined;
      const batch = candidates.slice(start, start + 32);
      const isRegular = await Promise.all(
        batch.map((f) =>
          lstat(path.join(root, f)).then(
            (st) => st.isFile(),
            () => false,
          ),
        ),
      );
      for (let i = 0; i < batch.length; i++) {
        if (isRegular[i]) byContent.push(batch[i]!);
        else byMeta.push(batch[i]!);
      }
    }
    byMeta.sort();

    // Wave 2: untracked content hashing + metadata walks run in parallel (the
    // diff already ran in wave 1 unless HEAD is unborn).
    const metaHash = createHash("sha256");
    const [diffDigest, contentDigest, metaStop] = await Promise.all([
      head ? Promise.resolve(headDiff) : hashGitDigest(root, ["diff", "--cached", ...diffTail]),
      byContent.length ? hashContentsDigest(root, byContent) : Promise.resolve(""),
      (async (): Promise<Stop | undefined> => {
        const s1 = await hashListed(metaHash, root, byMeta, budget, excludedDirs);
        if (s1) return s1;
        metaHash.update("\0");
        return hashListed(metaHash, root, ignored, budget, excludedDirs);
      })(),
    ]);

    if (diffDigest === undefined || contentDigest === undefined || metaStop) return undefined;

    const hash = createHash("sha256");
    hash
      .update(head)
      .update("\0")
      .update(diffDigest)
      .update("\0")
      .update(statusDigest)
      .update("\0")
      .update(contentDigest)
      .update("\0")
      .update(metaHash.digest("hex"));
    return { method: "git", digest: hash.digest("hex") };
  } catch {
    return undefined;
  }
}

async function scanSnapshot(cwd: string, excludedDirs: readonly string[]): Promise<TreeSnapshot> {
  const hash = createHash("sha256");
  const budget: Budget = { seen: 0, max: MAX_ENTRIES, deadline: Date.now() + DEADLINE_MS };
  const stop = await walk(hash, cwd, budget, true, excludedDirs);
  if (stop) return { method: "none", reason: `${describe(stop)}; not fingerprinted` };
  return { method: "scan", digest: hash.digest("hex") };
}

/**
 * Fingerprints `cwd`. Git when the directory is inside a repository, because
 * it is ignore-aware and content-exact; a bounded metadata walk otherwise.
 */
export async function snapshotTree(
  given: string,
  opts: SnapshotOptions = {},
): Promise<TreeSnapshot> {
  const resolved = path.resolve(given);
  let cwd = resolved;
  try {
    cwd = realpathSync.native(resolved);
  } catch {
    // Nonexistent or unreadable path falls back to lexical resolution.
  }
  const stateDirs = agyStateRoots();
  if (confinedRoots([resolved, cwd]).some((p) => matchesAnyDir(p, stateDirs))) {
    return { method: "none", reason: "inside agy's own state directory; not fingerprinted" };
  }
  const excludedDirs = opts.excludeDirs?.length
    ? [...new Set([...stateDirs, ...confinedRoots(opts.excludeDirs)])]
    : stateDirs;
  return (await gitSnapshot(cwd, excludedDirs)) ?? (await scanSnapshot(cwd, excludedDirs));
}

export function combineSnapshots(snaps: TreeSnapshot[]): TreeSnapshot {
  const uncovered = snaps.find((s) => !s.digest);
  if (uncovered) {
    return { method: "none", ...(uncovered.reason ? { reason: uncovered.reason } : {}) };
  }
  if (snaps.length === 1) return snaps[0]!;
  const hash = createHash("sha256");
  for (const s of snaps) hash.update(s.method).update(":").update(s.digest!).update("\0");
  return {
    method: snaps[0]!.method,
    methods: snaps.map((s) => s.method).join(","),
    digest: hash.digest("hex"),
  };
}

export function treeChanged(before: TreeSnapshot, after: TreeSnapshot): boolean | undefined {
  if (!before.digest || !after.digest) return undefined;
  if ((before.methods ?? before.method) !== (after.methods ?? after.method)) return undefined;
  return before.digest !== after.digest;
}
