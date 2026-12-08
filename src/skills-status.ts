import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { sameStat, type StatFingerprint } from "./update.js";

export const SKILL_VERSION_FILE = ".antigravity-mcp-version";
export const BUNDLED_SKILL_NAMES = ["antigravity-mcp", "antigravity-mcp-routing"] as const;

export interface SkillTarget {
  name: string;
  dir: string;
}

export interface InstalledSkillReport {
  target: string;
  skill: string;
  state: "current" | "stale" | "symlink" | "untracked";
  installedVersion?: string;
}

const stampCache = new Map<string, { stat: StatFingerprint; version: string | null }>();

export function defaultSkillTargets(
  env: Record<string, string | undefined> = process.env,
  home: string = homedir(),
): SkillTarget[] {
  return [
    { name: "Claude Code", dir: path.join(home, ".claude", "skills") },
    { name: "Codex / shared agents", dir: path.join(home, ".agents", "skills") },
    {
      name: "OpenCode",
      dir: path.join(env.XDG_CONFIG_HOME || path.join(home, ".config"), "opencode", "skills"),
    },
    { name: "Pi", dir: path.join(home, ".pi", "agent", "skills") },
    { name: "zcode", dir: path.join(home, ".zcode", "skills") },
  ];
}

function readStampVersion(stampPath: string): string | null {
  try {
    const st = statSync(stampPath);
    const hit = stampCache.get(stampPath);
    if (hit && sameStat(hit.stat, st)) return hit.version;
    const raw = JSON.parse(readFileSync(stampPath, "utf8")) as { version?: unknown };
    const version =
      typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : null;
    if (stampCache.size > 64) stampCache.clear();
    stampCache.set(stampPath, {
      stat: { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size },
      version,
    });
    return version;
  } catch {
    stampCache.delete(stampPath);
    return null;
  }
}

/** Read-only scan of agent skill locations to detect stale copies after an upgrade. */
export function inspectInstalledSkills(
  serverVersion: string,
  targets: readonly SkillTarget[] = defaultSkillTargets(),
): InstalledSkillReport[] {
  const reports: InstalledSkillReport[] = [];
  for (const target of targets) {
    for (const skill of BUNDLED_SKILL_NAMES) {
      const dest = path.join(target.dir, skill);
      let st;
      try {
        st = lstatSync(dest);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        reports.push({ target: target.name, skill, state: "symlink" });
        continue;
      }
      if (!st.isDirectory()) continue;
      const installedVersion = readStampVersion(path.join(dest, SKILL_VERSION_FILE));
      reports.push(
        installedVersion
          ? {
              target: target.name,
              skill,
              state: installedVersion === serverVersion ? "current" : "stale",
              installedVersion,
            }
          : { target: target.name, skill, state: "untracked" },
      );
    }
  }
  return reports;
}

export function formatSkillsStatusLine(
  reports: readonly InstalledSkillReport[],
  serverVersion: string,
): string | undefined {
  if (!reports.length) return undefined;
  const stale = reports.filter((r) => r.state === "stale");
  if (stale.length) {
    const details = stale.map((r) => `${r.target}/${r.skill} (${r.installedVersion})`).join(", ");
    return `bundled skills: stale vs server ${serverVersion} (${details}) — run \`antigravity-mcp-install-skills\` to sync`;
  }
  const untracked = reports.filter((r) => r.state === "untracked").length;
  if (untracked)
    return `bundled skills: ${untracked} installed without version stamp — run \`antigravity-mcp-install-skills\` to refresh`;
  const symlinks = reports.filter((r) => r.state === "symlink").length;
  const current = reports.filter((r) => r.state === "current").length;
  if (current && symlinks)
    return `bundled skills: ${current} current (${serverVersion}), ${symlinks} symlinked checkout`;
  return symlinks
    ? `bundled skills: ${symlinks} symlinked checkout`
    : `bundled skills: up to date (${serverVersion})`;
}
