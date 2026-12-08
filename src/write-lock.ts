import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { pathsOverlap } from "./concurrency.js";
import { canonical } from "./egress.js";

const GIT_TOPLEVEL_TIMEOUT_MS = 2_000;

function gitToplevel(dir: string): Promise<string | undefined> {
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

/**
 * Resolves the minimal canonical write-lock root set for a write delegation.
 *
 * Inside a git repository, every subdirectory resolves to the canonical git
 * toplevel so concurrent writes in sibling subdirectories serialize. Outside a
 * git repository, each canonical root (and any write_paths target outside them)
 * is kept so `OverlapMutex` serializes overlapping parent/child or shared roots.
 */
export async function resolveWriteLockKeys(
  roots: readonly string[],
  writePaths?: readonly string[],
): Promise<string[]> {
  const rawTargets = [...roots, ...(writePaths ?? [])].map((p) => canonical(p));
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

  const deduped = [...new Set(resolved)].sort();
  // Drop any root strictly enclosed by another root already in this run's lock set.
  return deduped.filter(
    (candidate) =>
      !deduped.some((other) => other !== candidate && isStrictlyInside(candidate, other)),
  );
}

export { pathsOverlap };
