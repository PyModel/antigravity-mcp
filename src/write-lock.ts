import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathsOverlap } from "./concurrency.js";
import type { WriteLockMode } from "./config.js";
import type { WriteConfinementPlan } from "./delegation-policy.js";
import { canonical } from "./egress.js";
import { safeGitEnv, startGit } from "./git-safe.js";

const GIT_TOPLEVEL_TIMEOUT_MS = 2_000;
/**
 * Server-wide cap on concurrent `git rev-parse` probes. One request may name
 * hundreds of directories before admission checks anything; this is separate
 * from the agy slots, so waiting for a lock never holds one (PR #102 review).
 */
export const MAX_GIT_PROBES = 8;
let activeProbes = 0;
const probeWaiters: (() => void)[] = [];

function cancelled(): Error {
  return new Error("agy run cancelled by client.");
}

async function withProbeSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw cancelled();
  if (activeProbes >= MAX_GIT_PROBES) {
    await new Promise<void>((resolve, reject) => {
      const take = () => {
        signal?.removeEventListener("abort", leave);
        resolve();
      };
      const leave = () => {
        const at = probeWaiters.indexOf(take);
        if (at >= 0) probeWaiters.splice(at, 1);
        reject(cancelled());
      };
      probeWaiters.push(take);
      signal?.addEventListener("abort", leave, { once: true });
    });
  } else activeProbes++;
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next waiter, or give it back.
    const next = probeWaiters.shift();
    if (next) next();
    else activeProbes--;
  }
}

function gitToplevel(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  return withProbeSlot(() => probeToplevel(dir, signal), signal);
}

function probeToplevel(dir: string, signal?: AbortSignal): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = startGit(
      ["rev-parse", "--show-toplevel"],
      {
        cwd: dir,
        timeout: GIT_TOPLEVEL_TIMEOUT_MS,
        windowsHide: true,
        env: safeGitEnv(),
        ...(signal ? { signal } : {}),
      },
      (err, stdout) => {
        if (signal?.aborted) {
          reject(cancelled());
          return;
        }
        const trimmed = stdout.trim();
        if (err || !trimmed) {
          resolve(undefined);
          return;
        }
        resolve(canonical(trimmed));
      },
    );
    child?.stdin?.on("error", () => {});
    child?.stdin?.end();
  });
}

function nearestExistingDir(target: string): string | undefined {
  let cur = target;
  while (cur !== path.dirname(cur)) {
    if (existsSync(cur)) {
      try {
        return statSync(cur).isDirectory() ? cur : path.dirname(cur);
      } catch {
        return undefined;
      }
    }
    cur = path.dirname(cur);
  }
  return undefined;
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function minimalCanonicalKeys(paths: readonly string[]): string[] {
  const deduped = [...new Set(paths)].sort();
  // Drop any root strictly enclosed by another root already in this run's lock set.
  return deduped.filter(
    (candidate) =>
      !deduped.some((other) => other !== candidate && isStrictlyInside(candidate, other)),
  );
}

/**
 * Resolves the minimal canonical write-lock root set for a write delegation.
 *
 * - `mode === "off"`: disables write locking (`[]`).
 * - `mode === "overlap"` (default) with an enforced confinement plan (`writePlan.spec`):
 *   locks only the canonical `allowedPaths` (`write_paths + writable_dirs` for `"paths"`,
 *   or `roots + writable_dirs` for `"workspace"`) without git-toplevel expansion, so
 *   disjoint confined writes inside the same git repository run in parallel.
 * - `mode === "repo"`, unrestricted runs, or unenforced confinement: conservatively
 *   expands each target to its canonical git toplevel (falling back to the canonical
 *   path outside git) so concurrent writes in the same repository serialize.
 *   A target inside an ancestor target's toplevel takes it without a probe: a run
 *   naming many directories of one repository costs one `git` call, not one each.
 *   A nested repository then locks its parent's toplevel, which is coarser and so
 *   still safe. `signal` stops the probes.
 */
export async function resolveWriteLockKeys(
  roots: readonly string[],
  writePaths?: readonly string[],
  writePlan?: Pick<WriteConfinementPlan, "spec" | "allowedPaths">,
  mode: WriteLockMode = "overlap",
  signal?: AbortSignal,
  scratchDirs?: readonly string[],
): Promise<string[]> {
  if (mode === "off") return [];

  if (mode === "overlap" && writePlan?.spec) {
    const allowed = writePlan.allowedPaths ?? [
      ...writePlan.spec.allowedDirs,
      ...writePlan.spec.allowedFiles,
    ];
    if (allowed.length > 0) {
      return minimalCanonicalKeys(allowed.map((p) => canonical(p)));
    }
  }

  // Scratch dirs lock their own canonical directory without git-toplevel expansion,
  // so distinct per-lane scratch folders under a shared repo never serialize
  // independent git worktrees, while shared scratch dirs still serialize (I1/E2).
  // Exclude scratch dirs from writePlan.allowedPaths too so unconfined workspace/repo
  // modes do not re-expand them via git rev-parse --show-toplevel.
  const canonicalScratch = (scratchDirs ?? []).map((p) => canonical(p));
  const scratchSet = new Set(canonicalScratch);
  const extraAllowed = (writePlan?.allowedPaths ?? [])
    .map((p) => canonical(p))
    .filter((p) => !scratchSet.has(p));
  const rawTargets = [
    ...[...roots, ...(writePaths ?? [])].map((p) => canonical(p)),
    ...extraAllowed,
  ];
  // Parents first, so each target can find an ancestor's probe already started.
  const uniqueTargets = [...new Set(rawTargets)].sort((a, b) => a.length - b.length);
  const probes = new Map<string, Promise<string | undefined>>();
  const toplevelOf = async (dir: string): Promise<string | undefined> => {
    // A snapshot: the live map gains this target's own probe once this call
    // returns, and awaiting that from here would never settle.
    for (const [probed, pending] of [...probes]) {
      if (!isStrictlyInside(dir, probed)) continue;
      const top = await pending;
      if (top && (dir === top || isStrictlyInside(dir, top))) return top;
    }
    return gitToplevel(dir, signal);
  };
  const resolved = await Promise.all(
    uniqueTargets.map((target) => {
      const dir = nearestExistingDir(target);
      if (!dir) return Promise.resolve(target);
      let pending = probes.get(dir);
      if (!pending) {
        pending = toplevelOf(dir);
        probes.set(dir, pending);
      }
      return pending.then((top) => top ?? target);
    }),
  );

  return minimalCanonicalKeys([...resolved, ...canonicalScratch]);
}

export { pathsOverlap };
