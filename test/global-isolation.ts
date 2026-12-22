import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Gives the whole suite its own cache and config directories. Without this, tests that use the
 * defaults write to the developer's real run store and backups, and prune the oldest ones, and a
 * saved model preference on the machine can change results. Workers inherit these variables.
 *
 * Git tells its hooks which repository they belong to. A suite that a hook starts must not pass
 * that on, or the git commands of the tests change the real repository.
 */
export default function setup(): () => void {
  const root = mkdtempSync(path.join(tmpdir(), "agy-suite-"));
  process.env.XDG_CACHE_HOME = path.join(root, "cache");
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  const local = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  for (const name of local.split(/\s+/).filter(Boolean)) delete process.env[name];
  return () => rmSync(root, { recursive: true, force: true });
}
