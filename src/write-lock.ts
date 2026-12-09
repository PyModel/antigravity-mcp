import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathsOverlap } from "./concurrency.js";
import type { WriteLockMode } from "./config.js";
import type { WriteConfinementPlan } from "./delegation-policy.js";
import { canonical } from "./egress.js";

const GIT_TOPLEVEL_TIMEOUT_MS = 2_000;
/**
 * Server-wide cap on concurrent `git rev-parse` probes. One request may name
 * hundreds of directories before admission checks anything; this is separate
 * from the agy slots, so waiting for a lock never holds one (PR #102 review).
 */
export const MAX_GIT_PROBES = 8;
let activeProbes = 0;
const probeWaiters: (() => void)[] = [];

async function withProbeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeProbes >= MAX_GIT_PROBES) await new Promise<void>((r) => probeWaiters.push(r));
  else activeProbes++;
  try {
    return await fn();
  } finally {
    // Hand the slot straight to the next waiter, or give it back.
    const next = probeWaiters.shift();
    if (next) next();
    else activeProbes--;
  }
}

function gitToplevel(dir: string): Promise<string | undefined> {
  return withProbeSlot(() => probeToplevel(dir));
}

function probeToplevel(dir: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["rev-parse", "--show-toplevel"],
      { cwd: dir, timeout: GIT_TOPLEVEL_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        const trimmed = String(stdout ?? "").trim();
        if (err || !trimmed) {
          resolve(undefined);
          return;
        }
        resolve(canonical(trimmed));
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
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
 */
export async function resolveWriteLockKeys(
  roots: readonly string[],
  writePaths?: readonly string[],
  writePlan?: Pick<WriteConfinementPlan, "spec" | "allowedPaths">,
  mode: WriteLockMode = "overlap",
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

  const rawTargets = [...roots, ...(writePaths ?? []), ...(writePlan?.allowedPaths ?? [])].map(
    (p) => canonical(p),
  );
  const uniqueTargets = [...new Set(rawTargets)];
  const toplevelCache = new Map<string, Promise<string | undefined>>();

  const resolved = await Promise.all(
    uniqueTargets.map(async (target) => {
      const dir = nearestExistingDir(target);
      if (!dir) return target;
      let pending = toplevelCache.get(dir);
      if (!pending) {
        pending = gitToplevel(dir);
        toplevelCache.set(dir, pending);
      }
      return (await pending) ?? target;
    }),
  );

  return minimalCanonicalKeys(resolved);
}

export { pathsOverlap };
