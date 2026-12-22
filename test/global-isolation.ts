import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Gives the whole suite its own cache and config directories. Without this, tests that use the
 * defaults write to the developer's real run store and backups, and prune the oldest ones, and a
 * saved model preference on the machine can change results. Workers inherit these variables.
 */
export default function setup(): () => void {
  const root = mkdtempSync(path.join(tmpdir(), "agy-suite-"));
  process.env.XDG_CACHE_HOME = path.join(root, "cache");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  return () => rmSync(root, { recursive: true, force: true });
}
