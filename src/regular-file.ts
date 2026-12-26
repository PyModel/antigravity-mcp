import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";

/** What an open or a listing says about a path that holds no file or folder for git either. */
const NOTHING_THERE = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENXIO", "EOPNOTSUPP", "EISDIR"]);
export const nothingThere = (err: unknown): boolean =>
  NOTHING_THERE.has((err as NodeJS.ErrnoException)?.code ?? "");

const MAX_CONTENT_BYTES = 16 * 1024 * 1024;

/** Reads a regular file. Never blocks: a FIFO in its place must not hang the bridge. */
export async function readRegular(file: string) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(file, flags);
    const st = await handle.stat();
    if (!st.isFile()) return undefined;
    return { st, content: st.size > MAX_CONTENT_BYTES ? undefined : await handle.readFile() };
  } catch (err) {
    return nothingThere(err) ? undefined : ("unreadable" as const);
  } finally {
    await handle?.close().catch(() => {});
  }
}
