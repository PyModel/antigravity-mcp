import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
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

function effectiveHome(env: Record<string, string | undefined>): string {
  return env.HOME || env.USERPROFILE || homedir();
}

export function defaultCanonicalSkillsDir(
  env: Record<string, string | undefined> = process.env,
  home: string = effectiveHome(env),
): string {
  return path.join(home, ".agents", "skills");
}

export function defaultSkillTargets(
  env: Record<string, string | undefined> = process.env,
  home: string = effectiveHome(env),
): SkillTarget[] {
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const claudeRoot = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  return [
    { name: "Claude Code", dir: path.join(claudeRoot, "skills") },
    { name: "Codex / shared agents", dir: path.join(home, ".agents", "skills") },
    { name: "Cursor", dir: path.join(home, ".cursor", "skills") },
    { name: "OpenCode", dir: path.join(xdgConfig, "opencode", "skills") },
    { name: "Pi", dir: path.join(home, ".pi", "agent", "skills") },
    { name: "Pi (legacy)", dir: path.join(home, ".pi", "skills") },
    { name: "Windsurf", dir: path.join(home, ".codeium", "windsurf", "skills") },
    { name: "GitHub Copilot", dir: path.join(home, ".copilot", "skills") },
    { name: "Cline", dir: path.join(home, ".cline", "skills") },
    { name: "Roo Code", dir: path.join(home, ".roo", "skills") },
    { name: "Goose", dir: path.join(xdgConfig, "goose", "skills") },
    { name: "zcode", dir: path.join(home, ".zcode", "skills") },
  ];
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

const MAX_STAMP_BYTES = 4096;
const SEMVER_STAMP_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?(?:\+[0-9A-Za-z.-]{1,32})?$/;

function readStampVersion(stampPath: string): string | null {
  try {
    const st = statSync(stampPath);
    if (!st.isFile() || st.size > MAX_STAMP_BYTES) return null;
    const hit = stampCache.get(stampPath);
    if (hit && sameStat(hit.stat, st)) return hit.version;
    const raw = JSON.parse(readFileSync(stampPath, "utf8")) as { version?: unknown };
    const candidate = typeof raw.version === "string" ? raw.version.trim() : "";
    const version = SEMVER_STAMP_RE.test(candidate) ? candidate : null;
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

/**
 * Read-only scan of agent skill locations to detect stale copies after an upgrade.
 *
 * Symlinks pointing into the canonical skills store (`~/.agents/skills/<name>` by
 * default) are managed links created by `antigravity-mcp-install-skills`, so their
 * canonical `.antigravity-mcp-version` stamp is inspected for drift. Symlinks
 * pointing elsewhere (e.g. a user-maintained git checkout) stay `"symlink"`.
 */
export function inspectInstalledSkills(
  serverVersion: string,
  targets: readonly SkillTarget[] = defaultSkillTargets(),
  canonicalSkillsDir: string = defaultCanonicalSkillsDir(),
): InstalledSkillReport[] {
  const canonicalRealRoot = safeRealpath(canonicalSkillsDir);
  const reports: InstalledSkillReport[] = [];
  for (const target of targets) {
    const targetRealDir = safeRealpath(target.dir);
    for (const skill of BUNDLED_SKILL_NAMES) {
      const dest = path.join(target.dir, skill);
      let st;
      try {
        st = lstatSync(dest);
      } catch {
        continue;
      }
      let inspectDir = dest;
      if (st.isSymbolicLink()) {
        const canonicalSkillPath = canonicalRealRoot ? path.join(canonicalRealRoot, skill) : null;
        let canonicalIsRealDir = false;
        if (canonicalSkillPath && targetRealDir !== canonicalRealRoot) {
          try {
            const canonicalStat = lstatSync(canonicalSkillPath);
            canonicalIsRealDir = !canonicalStat.isSymbolicLink() && canonicalStat.isDirectory();
          } catch {
            canonicalIsRealDir = false;
          }
        }
        const realDest = canonicalIsRealDir ? safeRealpath(dest) : null;
        const expectedCanonical =
          canonicalIsRealDir && canonicalSkillPath ? safeRealpath(canonicalSkillPath) : null;
        if (!realDest || !expectedCanonical || realDest !== expectedCanonical) {
          reports.push({ target: target.name, skill, state: "symlink" });
          continue;
        }
        inspectDir = realDest;
      } else if (!st.isDirectory()) {
        continue;
      }
      const installedVersion = readStampVersion(path.join(inspectDir, SKILL_VERSION_FILE));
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

export function formatStaleSkillsNotice(
  reports: readonly InstalledSkillReport[],
  serverVersion: string,
): string | undefined {
  const stale = reports.filter((r) => r.state === "stale");
  if (!stale.length) return undefined;
  const versions = [...new Set(stale.map((r) => r.installedVersion).filter(Boolean))] as string[];
  const shown = versions.slice(0, 3).map((v) => (v.length > 24 ? `${v.slice(0, 21)}...` : v));
  const extra = versions.length > shown.length ? `, +${versions.length - shown.length} more` : "";
  const targets = [...new Set(stale.map((r) => r.target))];
  const fromLabel = shown.length ? ` (installed ${shown.join(", ")}${extra})` : "";
  const where =
    targets.length <= 2 ? ` in ${targets.join(", ")}` : ` in ${targets.length} locations`;
  return `bundled skills stale vs v${serverVersion}${fromLabel}${where} — run \`antigravity-mcp-install-skills\` to sync`;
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
