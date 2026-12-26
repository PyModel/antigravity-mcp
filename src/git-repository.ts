import { lstat, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { readRegular } from "./regular-file.js";

/** A git directory, and the folder that relative paths in its configuration start from. */
export interface Repository {
  dotGit: string;
  top: string;
}

/** A branch, or a commit. A link leads to a branch, which need not exist yet. */
async function isHead(file: string): Promise<boolean> {
  const link = await readlink(file).catch(() => undefined);
  if (link?.startsWith("refs/")) return true;
  const read = await readRegular(file);
  const text = read === "unreadable" ? undefined : read?.content?.toString("latin1");
  return /^(?:ref:\s*refs\/|[0-9a-fA-F]{40})/.test(text ?? "");
}

/** Git takes a folder with these three for a repository, whatever its name is. */
async function isBareRepository(dir: string): Promise<boolean> {
  if (path.basename(dir) === ".git") return false;
  for (const name of ["objects", "refs"]) {
    const st = await stat(path.join(dir, name)).catch(() => undefined);
    if (!st?.isDirectory()) return false;
  }
  return isHead(path.join(dir, "HEAD"));
}

async function repositoryAbove(start: string): Promise<Repository | undefined> {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, ".git");
    if (await lstat(candidate).catch(() => undefined)) return { dotGit: candidate, top: dir };
    if (await isBareRepository(dir)) return { dotGit: dir, top: dir };
    if (dir === path.dirname(dir)) return undefined;
  }
}

/**
 * The repository that git uses in `workspace`. Git looks above the folder that a link leads
 * to, not above the link. The caller's spelling is kept where both find the same one.
 */
export async function repositoryOf(
  workspace: string,
): Promise<{ found?: Repository; root: string }> {
  const named = path.resolve(workspace);
  const real = await realpath(named).catch(() => named);
  const found = await repositoryAbove(real);
  if (!found) return { root: named };
  if (real === named) return { found, root: named };
  const spelled = await repositoryAbove(named);
  const top = spelled && (await realpath(spelled.top).catch(() => undefined));
  return top === found.top ? { found: spelled!, root: named } : { found, root: real };
}
