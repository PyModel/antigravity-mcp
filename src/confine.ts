import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path, { basename, dirname, join, resolve } from "node:path";
import { isValidDenialTag } from "./sandbox-denials.js";

/**
 * macOS Seatbelt write confinement for both read-only and write-scoped runs.
 *
 * Read-only runs (`wrap`):
 * - `workspace` mode (default): allows writes outside the workspace (caches,
 *   sockets, MCP helpers) while strictly denying writes under `ROOT_*` and
 *   ancestor directory renames/unlinks, with carve-outs (`CARVE_*`) for state
 *   dirs nested inside a root and caller-approved writable scratch folders.
 * - `strict` mode (opt-in): denies all file writes by default, allows standard
 *   character & PTY devices (`/dev/null`, `/dev/tty`, `/dev/ptmx`, `/dev/ttys*`,
 *   `/dev/dtracehelper`, `/dev/zero`), agy's state dir (`~/.gemini`), system temp
 *   dirs, then denies every workspace root (`ROOT_*`) and ancestor rename/unlink,
 *   and applies the same carve-outs (`CARVE_*`).
 *
 * Write-scoped runs (`wrapWrite`):
 * - Denies all file writes by default except standard/PTY devices, agy's state dir,
 *   temp dirs, explicit scratch dirs, and either the workspace roots (`scope: "workspace"`)
 *   or exact named files/directories (`scope: "paths"`).
 */
export type ConfinementMode = "workspace" | "strict";

export interface ReadOnlyWrapOptions {
  /** Caller-approved writable scratch folders carved out of read-only confinement. */
  writableDirs?: string[];
  /** Override confinement mode for this call. */
  mode?: ConfinementMode;
  /** Per-run Seatbelt denial tag emitted via `(with message (param "DENIAL_TAG"))` (`AG-16`). */
  denialTag?: string;
}

export interface WriteConfinementSpec {
  scope: "workspace" | "paths";
  /** Workspace roots denied before narrow `allowedDirs`/`allowedFiles` carve-outs (essential when a workspace lives under tmpdir). */
  denyRoots?: string[];
  /** Directories allowed for recursive writes (`subpath`). */
  allowedDirs: string[];
  /** Individual files allowed for writes (`literal`). */
  allowedFiles: string[];
  /** Read-only reference directories explicitly denied even when under tmpdir or workspace roots (`S6`). */
  readonlyDirs?: string[];
  /** Paths inside `readonlyDirs` that stay writable. */
  readonlyExceptions?: string[];
  /** Per-run Seatbelt denial tag emitted via `(with message (param "DENIAL_TAG"))` (`AG-16`). */
  denialTag?: string;
}

export interface Confinement {
  /** True when runs can actually be confined on this machine. */
  readonly available: boolean;
  /** Scope of macOS read-only confinement when available (`workspace` default, `strict` deny-all). */
  readonly mode?: ConfinementMode;
  /** Why confinement is unavailable, for the response header and agy_status. */
  readonly reason?: string;
  /** Runs `file args` with writes under `roots` denied (read-only confinement). */
  wrap(
    file: string,
    args: string[],
    roots: string[],
    opts?: ReadOnlyWrapOptions,
  ): { file: string; args: string[] };
  /** Runs `file args` with writes restricted strictly to `spec` (write confinement). */
  wrapWrite?(
    file: string,
    args: string[],
    spec: WriteConfinementSpec,
  ): { file: string; args: string[] };
}

export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/** Where agy keeps its own state. A root that contains it must not break agy. */
export const AGY_STATE_DIR = join(homedir(), ".gemini");

/**
 * Character & PTY devices required by agy and its shell subcommands on macOS.
 * Without `/dev/ptmx` and `/dev/ttys[0-9]+`, `openpty()` fails under `(deny file-write*)`
 * with "failed to create PTY" / "out of pty devices".
 */
export const DEVICE_WRITE_RULE =
  '(allow file-write* (literal "/dev/null") (literal "/dev/tty") (literal "/dev/ptmx") ' +
  '(literal "/dev/dtracehelper") (literal "/dev/zero") (regex #"^/dev/ttys[0-9]+$"))';

export interface ProfileShape {
  roots: number;
  ancestors: number;
  carveOuts: number;
  writableDirs?: number;
  strict?: boolean;
  tagged?: boolean;
}

/**
 * Generates a read-only Seatbelt profile. Every path is passed via `-D`, never
 * interpolated into the profile text, preventing Seatbelt syntax injection.
 *
 * In `workspace` mode (default), `(allow default)` leaves caches, sockets, and
 * MCP helpers outside the workspace working while denying writes under `ROOT_*`
 * and ancestor renames/unlinks. In `strict` mode, `(deny file-write*)` denies
 * all writes except standard/PTY devices and explicit `WRITABLE_*` dirs.
 * Carve-outs come last so later rules win for agy state or explicit scratch dirs.
 */
export function sandboxProfile(shape: ProfileShape): string {
  const strict = shape.strict ?? shape.writableDirs !== undefined;
  const writableCount = strict ? (shape.writableDirs ?? 0) : 0;
  const tagClause = shape.tagged ? ' (with message (param "DENIAL_TAG"))' : "";
  const rules = [
    ...(strict
      ? [
          `(deny file-write*${tagClause})`,
          DEVICE_WRITE_RULE,
          ...Array.from(
            { length: writableCount },
            (_, i) => `(allow file-write* (subpath (param "WRITABLE_${i}")))`,
          ),
        ]
      : []),
    ...Array.from(
      { length: shape.roots },
      (_, i) => `(deny file-write*${tagClause} (subpath (param "ROOT_${i}")))`,
    ),
    ...Array.from(
      { length: shape.ancestors },
      (_, i) => `(deny file-write-unlink${tagClause} (literal (param "ANCESTOR_${i}")))`,
    ),
    ...Array.from(
      { length: shape.carveOuts },
      (_, i) => `(allow file-write* (subpath (param "CARVE_${i}")))`,
    ),
  ];
  return ["(version 1)", "(allow default)", ...rules].join("\n");
}

/**
 * Generates a write-scoped Seatbelt profile: denies all writes by default, then
 * permits standard/PTY devices and base state/temp dirs, explicitly denies
 * `denyRoots` and ancestor directory renames/unlinks (so a workspace under `/tmp`
 * cannot escape `write_paths`), re-carves nested state dirs (`CARVE_*`) so agy
 * still works when the workspace encloses `~`, and finally permits only explicit
 * allowed directories (`subpath`) and files (`literal`).
 */
export function sandboxWriteProfile(shape: {
  baseWritableDirs?: number;
  denyRoots?: number;
  ancestors?: number;
  carveOuts?: number;
  allowedDirs: number;
  allowedFiles: number;
  readonlyDirs?: number;
  readonlyExceptions?: number;
  readonlyAncestors?: number;
  readonlyCarveOuts?: number;
  tagged?: boolean;
}): string {
  const tagClause = shape.tagged ? ' (with message (param "DENIAL_TAG"))' : "";
  const rules = [
    `(deny file-write*${tagClause})`,
    DEVICE_WRITE_RULE,
    ...Array.from(
      { length: shape.baseWritableDirs ?? 0 },
      (_, i) => `(allow file-write* (subpath (param "BASE_WRITABLE_${i}")))`,
    ),
    ...Array.from(
      { length: shape.denyRoots ?? 0 },
      (_, i) => `(deny file-write*${tagClause} (subpath (param "DENY_ROOT_${i}")))`,
    ),
    ...Array.from(
      { length: shape.ancestors ?? 0 },
      (_, i) => `(deny file-write-unlink${tagClause} (literal (param "ANCESTOR_${i}")))`,
    ),
    ...Array.from(
      { length: shape.carveOuts ?? 0 },
      (_, i) => `(allow file-write* (subpath (param "CARVE_${i}")))`,
    ),
    ...Array.from(
      { length: shape.allowedDirs },
      (_, i) => `(allow file-write* (subpath (param "ALLOW_DIR_${i}")))`,
    ),
    ...Array.from(
      { length: shape.allowedFiles },
      (_, i) => `(allow file-write* (literal (param "ALLOW_FILE_${i}")))`,
    ),
    ...Array.from(
      { length: shape.readonlyDirs ?? 0 },
      (_, i) => `(deny file-write*${tagClause} (subpath (param "READONLY_${i}")))`,
    ),
    ...Array.from(
      { length: shape.readonlyExceptions ?? 0 },
      (_, i) => `(allow file-write* (subpath (param "RO_EXCEPT_${i}")))`,
    ),
    ...Array.from(
      { length: shape.readonlyAncestors ?? 0 },
      (_, i) => `(deny file-write-unlink${tagClause} (literal (param "RO_ANCESTOR_${i}")))`,
    ),
    ...Array.from(
      { length: shape.readonlyCarveOuts ?? 0 },
      (_, i) => `(allow file-write* (subpath (param "RO_CARVE_${i}")))`,
    ),
  ];
  return ["(version 1)", "(allow default)", ...rules].join("\n");
}

/**
 * The kernel matches a rule against the resolved path, so a rule on /tmp/x never
 * fires for a write it sees as /private/tmp/x. A path that does not exist yet
 * resolves through its nearest existing ancestor.
 */
function resolvedSpelling(abs: string): string {
  let head = abs;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const up = dirname(head);
    if (up === head) return abs;
    tail.unshift(basename(head));
    head = up;
  }
  try {
    return join(realpathSync(head), ...tail);
  } catch {
    return abs;
  }
}

/** Every root in both its given and its resolved spelling. */
export function confinedRoots(roots: string[]): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    const abs = resolve(root);
    out.add(abs);
    out.add(resolvedSpelling(abs));
  }
  return [...out];
}

let cachedStateRoots: string[] | undefined;

/** Cached spellings of `AGY_STATE_DIR` so tight file-walk loops avoid repeated `realpathSync`. */
export function agyStateRoots(): readonly string[] {
  cachedStateRoots ??= confinedRoots([AGY_STATE_DIR]);
  return cachedStateRoots;
}

/** Every directory above any root, excluding the filesystem root itself. */
export function rootAncestors(roots: string[]): string[] {
  const out = new Set<string>();
  for (const root of roots) {
    for (let dir = dirname(root); dir !== dirname(dir); dir = dirname(dir)) out.add(dir);
  }
  return [...out];
}

export function isStrictlyInside(
  child: string,
  parent: string,
  pathApi: typeof path = path,
): boolean {
  const rel = pathApi.relative(parent, child);
  return (
    rel !== "" && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
  );
}

export function isEqualOrInside(
  child: string,
  parent: string,
  pathApi: typeof path = path,
): boolean {
  const rel = pathApi.relative(parent, child);
  return (
    rel === "" || (rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel))
  );
}

/**
 * A root at or inside agy's state directory cannot be confined: agy must write
 * there to run at all, so blocking it breaks agy and exempting it blocks nothing.
 */
export function rootInsideState(roots: string[], stateDirs: string[] = [AGY_STATE_DIR]): boolean {
  const state = confinedRoots(stateDirs);
  return confinedRoots(roots).some((root) => state.some((dir) => isEqualOrInside(root, dir)));
}

/**
 * True when any scratch/writable directory equals or encloses a read-only root.
 * Carving out a parent of a read-only root would silently unconfine the whole root.
 */
export function writableDirCoversRoot(writableDirs: string[], roots: string[]): boolean {
  const writable = confinedRoots(writableDirs);
  const confined = confinedRoots(roots);
  return confined.some((root) => writable.some((dir) => isEqualOrInside(root, dir)));
}

/** State directories that sit strictly inside a root, in every spelling. */
export function carveOuts(roots: string[], stateDirs: string[]): string[] {
  const out = new Set<string>();
  for (const dir of confinedRoots(stateDirs)) {
    if (roots.some((root) => isStrictlyInside(dir, root))) out.add(dir);
  }
  return [...out];
}

/** Classifies caller `write_paths` into directories (`subpath`) vs files (`literal`). */
export function classifyWriteTargets(paths: string[]): { dirs: string[]; files: string[] } {
  const dirs: string[] = [];
  const files: string[] = [];
  for (const raw of paths) {
    const trailingSlash = raw.endsWith("/") || raw.endsWith("\\");
    const abs = resolve(raw);
    if (trailingSlash) {
      dirs.push(abs);
      continue;
    }
    try {
      if (statSync(abs).isDirectory()) dirs.push(abs);
      else files.push(abs);
    } catch {
      files.push(abs);
    }
  }
  return { dirs, files };
}

export function sandboxConfinement(
  stateDirs: string[] = [AGY_STATE_DIR],
  writableDirsOrOpts: string[] | { mode?: ConfinementMode; writableDirs?: string[] } = {},
): Confinement {
  const defaultMode: ConfinementMode = Array.isArray(writableDirsOrOpts)
    ? "strict"
    : (writableDirsOrOpts.mode ?? "workspace");
  const baseWritableDirs = Array.isArray(writableDirsOrOpts)
    ? writableDirsOrOpts
    : (writableDirsOrOpts.writableDirs ?? [...stateDirs, tmpdir(), "/tmp"]);

  return {
    available: true,
    mode: defaultMode,
    wrap(file, args, roots, opts) {
      const mode = opts?.mode ?? defaultMode;
      const strict = mode === "strict";
      const resolved = confinedRoots(roots);
      if (!resolved.length) throw new Error("confinement needs at least one root");
      const writable = strict ? confinedRoots(baseWritableDirs) : [];
      const ancestors = rootAncestors(resolved);
      const stateCarves = carveOuts(resolved, stateDirs);
      const extraCarves = opts?.writableDirs?.length ? confinedRoots(opts.writableDirs) : [];
      const carved = [...new Set([...stateCarves, ...extraCarves])];
      const tag = isValidDenialTag(opts?.denialTag) ? opts.denialTag : undefined;
      const defines = [
        ...(tag ? ["-D", `DENIAL_TAG=${tag}`] : []),
        ...writable.flatMap((p, i) => ["-D", `WRITABLE_${i}=${p}`]),
        ...resolved.flatMap((p, i) => ["-D", `ROOT_${i}=${p}`]),
        ...ancestors.flatMap((p, i) => ["-D", `ANCESTOR_${i}=${p}`]),
        ...carved.flatMap((p, i) => ["-D", `CARVE_${i}=${p}`]),
      ];
      const profile = sandboxProfile({
        strict,
        ...(strict ? { writableDirs: writable.length } : {}),
        roots: resolved.length,
        ancestors: ancestors.length,
        carveOuts: carved.length,
        ...(tag ? { tagged: true } : {}),
      });
      return { file: SANDBOX_EXEC, args: [...defines, "-p", profile, file, ...args] };
    },
    wrapWrite(file, args, spec) {
      const baseWritable = confinedRoots(baseWritableDirs);
      const denyRoots = spec.denyRoots?.length ? confinedRoots(spec.denyRoots) : [];
      const ancestors = denyRoots.length ? rootAncestors(denyRoots) : [];
      const carved = denyRoots.length ? carveOuts(denyRoots, stateDirs) : [];
      const allowedDirs = confinedRoots(spec.allowedDirs);
      const allowedFiles = confinedRoots(spec.allowedFiles);
      const readonlyDirs = spec.readonlyDirs?.length ? confinedRoots(spec.readonlyDirs) : [];
      const readonlyExceptions = readonlyDirs.length
        ? confinedRoots(spec.readonlyExceptions ?? [])
        : [];
      const readonlyAncestors = readonlyDirs.length ? rootAncestors(readonlyDirs) : [];
      const readonlyCarves = readonlyDirs.length ? carveOuts(readonlyDirs, stateDirs) : [];
      if (!allowedDirs.length && !allowedFiles.length) {
        throw new Error("write confinement needs at least one allowed target");
      }
      const tag = isValidDenialTag(spec.denialTag) ? spec.denialTag : undefined;
      const defines = [
        ...(tag ? ["-D", `DENIAL_TAG=${tag}`] : []),
        ...baseWritable.flatMap((p, i) => ["-D", `BASE_WRITABLE_${i}=${p}`]),
        ...denyRoots.flatMap((p, i) => ["-D", `DENY_ROOT_${i}=${p}`]),
        ...ancestors.flatMap((p, i) => ["-D", `ANCESTOR_${i}=${p}`]),
        ...carved.flatMap((p, i) => ["-D", `CARVE_${i}=${p}`]),
        ...allowedDirs.flatMap((p, i) => ["-D", `ALLOW_DIR_${i}=${p}`]),
        ...allowedFiles.flatMap((p, i) => ["-D", `ALLOW_FILE_${i}=${p}`]),
        ...readonlyDirs.flatMap((p, i) => ["-D", `READONLY_${i}=${p}`]),
        ...readonlyExceptions.flatMap((p, i) => ["-D", `RO_EXCEPT_${i}=${p}`]),
        ...readonlyAncestors.flatMap((p, i) => ["-D", `RO_ANCESTOR_${i}=${p}`]),
        ...readonlyCarves.flatMap((p, i) => ["-D", `RO_CARVE_${i}=${p}`]),
      ];
      const profile = sandboxWriteProfile({
        baseWritableDirs: baseWritable.length,
        denyRoots: denyRoots.length,
        ancestors: ancestors.length,
        carveOuts: carved.length,
        allowedDirs: allowedDirs.length,
        allowedFiles: allowedFiles.length,
        ...(readonlyDirs.length
          ? {
              readonlyDirs: readonlyDirs.length,
              readonlyExceptions: readonlyExceptions.length,
              readonlyAncestors: readonlyAncestors.length,
              readonlyCarveOuts: readonlyCarves.length,
            }
          : {}),
        ...(tag ? { tagged: true } : {}),
      });
      return { file: SANDBOX_EXEC, args: [...defines, "-p", profile, file, ...args] };
    },
  };
}

export function unavailableConfinement(reason: string): Confinement {
  return {
    available: false,
    reason,
    wrap() {
      throw new Error(`read-only confinement is unavailable: ${reason}`);
    },
    wrapWrite() {
      throw new Error(`write confinement is unavailable: ${reason}`);
    },
  };
}

export type ProbeRun = (file: string, args: string[], signal?: AbortSignal) => Promise<void>;

export const CONFINEMENT_PROBE_PREFIX = "agy-confine-probe-";

const activeProbeDirs = new Set<string>();
let probeExitRegistered = false;

/** Synchronously removes any in-flight confinement probe temp dirs (for process shutdown). */
export function cleanupConfinementProbes(): void {
  for (const dir of [...activeProbeDirs]) {
    activeProbeDirs.delete(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort shutdown cleanup; sweepStaleLogs catches leftovers.
    }
  }
}

const realRun: ProbeRun = (file, args, signal) =>
  new Promise((ok, fail) => {
    execFile(
      file,
      args,
      { timeout: 10_000, windowsHide: true, ...(signal ? { signal } : {}) },
      (err) => (err ? fail(err) : ok()),
    );
  });

/**
 * Proves confinement works here: a trivial command must run under the real
 * profile, and a write into a confined root must be refused. A bridge that is
 * itself sandboxed cannot nest a second sandbox, so the binary's presence alone
 * proves nothing.
 */
export async function probeConfinement(
  platform: NodeJS.Platform = process.platform,
  run: ProbeRun = realRun,
  mode: ConfinementMode = "workspace",
  opts: { signal?: AbortSignal } = {},
): Promise<Confinement> {
  if (platform !== "darwin") {
    return unavailableConfinement(`no write confinement is implemented for ${platform}`);
  }
  if (opts.signal?.aborted) {
    return unavailableConfinement("confinement probe aborted before start");
  }
  const confinement = sandboxConfinement([AGY_STATE_DIR], { mode });
  const root = mkdtempSync(join(tmpdir(), `${CONFINEMENT_PROBE_PREFIX}${process.pid}-`));
  activeProbeDirs.add(root);
  if (!probeExitRegistered) {
    probeExitRegistered = true;
    process.once("exit", cleanupConfinementProbes);
  }
  const target = join(root, "probe");
  try {
    const ok = confinement.wrap("/usr/bin/true", [], [root]);
    await run(ok.file, ok.args, opts.signal);
    const write = confinement.wrap("/usr/bin/touch", [target], [root]);
    // touch exits 1 when the write is refused. A timeout or a signal also
    // rejects, and must not pass for a refusal.
    const refused = await run(write.file, write.args, opts.signal).then(
      () => false,
      (err: { code?: unknown; killed?: boolean; signal?: unknown }) =>
        err.code === 1 && !err.killed && !err.signal,
    );
    if (opts.signal?.aborted) {
      return unavailableConfinement("confinement probe aborted");
    }
    // Fail closed if the probe directory vanished mid-run (touch exits 1 on ENOENT
    // for a missing parent dir, which must never be mistaken for a sandbox denial).
    if (!existsSync(root)) {
      return unavailableConfinement("confinement probe directory removed during check");
    }
    if (!refused || existsSync(target)) {
      return unavailableConfinement(`${SANDBOX_EXEC} did not block a write in its probe`);
    }
    return confinement;
  } catch (err) {
    return unavailableConfinement(`${SANDBOX_EXEC} failed its probe: ${(err as Error).message}`);
  } finally {
    activeProbeDirs.delete(root);
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; sweepStaleLogs catches leftovers.
    }
  }
}
