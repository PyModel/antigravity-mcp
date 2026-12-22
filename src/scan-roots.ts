/** Workspace roots that are a file or a link, and what a scan has to read for them. */
import { readlink, stat } from "node:fs/promises";
import path from "node:path";
import { isEqualOrInside } from "./confine.js";
import { canonical } from "./egress.js";
import type { FileManifest } from "./write-tracker.js";

const MAX_LINKS = 40;
const SEPARATOR = path.sep === "\\" ? /[\\/]/ : "/";

/**
 * Where a link leads in the end, also when nothing is there, which `realpath` cannot tell.
 * Undefined for anything else than a link, and for links that only lead to each other.
 */
export async function placeBehind(link: string): Promise<string | undefined> {
  const targetOf = (file: string) => readlink(file).catch(() => undefined);
  if ((await targetOf(link)) === undefined) return undefined;
  let at = path.parse(link).root;
  const ahead = link.slice(at.length).split(SEPARATOR);
  for (let links = 0; ahead.length > 0;) {
    const name = ahead.shift()!;
    if (name === "..") at = path.dirname(at);
    if (name === "" || name === "." || name === "..") continue;
    const next = path.join(at, name);
    const target = await targetOf(next);
    if (target === undefined) {
      at = next;
      continue;
    }
    if (++links > MAX_LINKS) return undefined;
    const { root } = path.parse(target);
    if (root) at = root;
    ahead.unshift(...target.slice(root.length).split(SEPARATOR));
  }
  return at;
}

/** The name that a file has in a scan of `root`, which may itself be given through a link. */
function nameBelow(root: string, file: string): string[] {
  const dir = canonical(root);
  return file !== dir && isEqualOrInside(file, dir)
    ? [path.join(root, path.relative(dir, file))]
    : [];
}

export interface RootFiles {
  files: string[];
  /** The root now leads to a file that the first scan did not look at. */
  unseen?: true;
}

/**
 * A root that is a file, and the file behind it when it is a link. None for a folder.
 *
 * When the root led elsewhere before the run, the file behind it can be an old one. It is then
 * listed only if its change time says that the run wrote it. A run starts after the first
 * scan, so the same millisecond is still before it.
 */
export async function filesOfRoot(
  root: string,
  leadsTo: ReadonlyMap<string, string>,
  previous: FileManifest | undefined,
): Promise<RootFiles> {
  try {
    const st = await stat(root);
    if (!st.isFile()) return { files: [] };
    const place = leadsTo.get(root);
    if (place === undefined) return { files: [root] };
    const target = canonical(root);
    if (!previous || previous.leadsTo?.get(root) === place || previous.files.has(target)) {
      return { files: [root, target] };
    }
    const names = previous.roots.flatMap((dir) => nameBelow(dir, target));
    if (names.some((name) => previous.files.has(name))) return { files: [root] };
    const isOld = Math.trunc(st.ctimeMs) <= (previous.startedAt ?? -Infinity);
    const isNew = !isOld && names.length > 0;
    return { files: isOld ? [root] : [root, target], ...(isNew ? {} : { unseen: true }) };
  } catch {
    return { files: [] };
  }
}
