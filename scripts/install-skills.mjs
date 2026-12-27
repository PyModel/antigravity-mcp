#!/usr/bin/env node
/**
 * Installs the skills bundled with Antigravity MCP across coding agents.
 *
 * The MCP server gives an agent the *tools*; a skill tells it when and how to
 * use them. Shipping both in one package means installing the server is enough,
 * instead of asking every user to find and vendor the skill separately.
 *
 * By default this uses a skills.sh-style canonical store (`~/.agents/skills/`
 * globally, or `.agents/skills/` with `--project`) and creates relative symlinks
 * into every detected coding agent's skills directory. Agents already covered by
 * an active native `antigravity-mcp` plugin (Claude Code or Codex) are skipped
 * automatically to prevent duplicate skill loading (pass `--force` to override).
 *
 * The package exposes this as its own bin, so it is a package selection rather
 * than a subcommand. `npx @pymodel/antigravity-mcp-install-skills` looks like a
 * package name to npx and 404s; `npx @pymodel/antigravity-mcp install-skills`
 * exits with status 2 because `install-skills` is not a server subcommand.
 *
 *   npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills
 *   npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills --list
 *   npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills --agent claude-code,cursor
 *   npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills --project
 *   npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills --dir DIR
 *
 * Already installed, globally or in a project: `antigravity-mcp-install-skills`.
 * The legacy claude-agy-mcp-install-skills executable remains an alias.
 */
import { realpathSync, rmSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { constants, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCE = path.join(HERE, "..", "skills");
const SKILL_VERSION_FILE = ".antigravity-mcp-version";
const effectiveHome = (e = process.env) => e.HOME || e.USERPROFILE || homedir();

async function packageMeta() {
  try {
    const raw = JSON.parse(await readFile(path.join(HERE, "..", "package.json"), "utf8"));
    if (typeof raw?.version === "string" && raw.version.trim()) {
      return {
        package: typeof raw.name === "string" ? raw.name : "@pymodel/antigravity-mcp",
        version: raw.version.trim(),
      };
    }
  } catch {
    // Synthetic test fixtures may copy only scripts/ and skills/ without package.json.
  }
  return null;
}

/**
 * Supported coding-agent skill locations.
 *
 * Antigravity CLI (`agy`) directories under `~/.gemini/` are intentionally
 * omitted because `agy` itself must ignore these delegation skills.
 */
export function buildAgentCatalog(home, env = process.env, cwd = process.cwd()) {
  home ??= effectiveHome(env);
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const claudeRoot = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const codexRoot = env.CODEX_HOME || path.join(home, ".codex");
  return [
    {
      id: "codex",
      name: "Codex / shared agents, incl. agy 1.5.16+",
      universal: true,
      pluginHost: "codex",
      globalDir: path.join(home, ".agents", "skills"),
      projectDir: path.join(cwd, ".agents", "skills"),
      detectDirs: [path.join(home, ".agents", "skills"), path.join(home, ".agents"), codexRoot],
    },
    {
      id: "claude-code",
      name: "Claude Code",
      universal: false,
      pluginHost: "claude",
      globalDir: path.join(claudeRoot, "skills"),
      projectDir: path.join(cwd, ".claude", "skills"),
      detectDirs: [path.join(claudeRoot, "skills"), claudeRoot],
    },
    {
      id: "cursor",
      name: "Cursor",
      universal: false,
      globalDir: path.join(home, ".cursor", "skills"),
      projectDir: path.join(cwd, ".cursor", "skills"),
      detectDirs: [path.join(home, ".cursor", "skills"), path.join(home, ".cursor")],
    },
    {
      // OpenCode natively reads ~/.agents/skills. Only link ~/.config/opencode/skills
      // when that legacy skills directory already exists (to keep old copies in sync)
      // or when the user explicitly selects `--agent opencode`.
      id: "opencode",
      name: "OpenCode",
      universal: false,
      globalDir: path.join(xdgConfig, "opencode", "skills"),
      projectDir: path.join(cwd, ".opencode", "skills"),
      detectDirs: [path.join(xdgConfig, "opencode", "skills")],
    },
    {
      id: "pi",
      name: "Pi",
      universal: false,
      globalDir: path.join(home, ".pi", "agent", "skills"),
      projectDir: path.join(cwd, ".pi", "skills"),
      detectDirs: [path.join(home, ".pi", "agent", "skills"), path.join(home, ".pi", "agent")],
    },
    {
      // Keep an existing legacy ~/.pi/skills directory in sync without creating it.
      id: "pi-legacy",
      name: "Pi (legacy)",
      universal: false,
      globalDir: path.join(home, ".pi", "skills"),
      projectDir: path.join(cwd, ".pi", "skills"),
      detectDirs: [path.join(home, ".pi", "skills")],
    },
    {
      id: "windsurf",
      name: "Windsurf",
      universal: false,
      globalDir: path.join(home, ".codeium", "windsurf", "skills"),
      projectDir: path.join(cwd, ".windsurf", "skills"),
      detectDirs: [
        path.join(home, ".codeium", "windsurf", "skills"),
        path.join(home, ".codeium", "windsurf"),
      ],
    },
    {
      id: "copilot",
      name: "GitHub Copilot",
      universal: false,
      globalDir: path.join(home, ".copilot", "skills"),
      projectDir: path.join(cwd, ".github", "skills"),
      detectDirs: [path.join(home, ".copilot", "skills"), path.join(home, ".copilot")],
    },
    {
      id: "cline",
      name: "Cline",
      universal: false,
      globalDir: path.join(home, ".cline", "skills"),
      projectDir: path.join(cwd, ".cline", "skills"),
      detectDirs: [path.join(home, ".cline", "skills"), path.join(home, ".cline")],
    },
    {
      id: "roo",
      name: "Roo Code",
      universal: false,
      globalDir: path.join(home, ".roo", "skills"),
      projectDir: path.join(cwd, ".roo", "skills"),
      detectDirs: [path.join(home, ".roo", "skills"), path.join(home, ".roo")],
    },
    {
      id: "goose",
      name: "Goose",
      universal: false,
      globalDir: path.join(xdgConfig, "goose", "skills"),
      projectDir: path.join(cwd, ".goose", "skills"),
      detectDirs: [path.join(xdgConfig, "goose", "skills"), path.join(xdgConfig, "goose")],
    },
    {
      id: "zcode",
      name: "zcode",
      universal: false,
      globalDir: path.join(home, ".zcode", "skills"),
      projectDir: path.join(cwd, ".zcode", "skills"),
      detectDirs: [path.join(home, ".zcode", "skills"), path.join(home, ".zcode")],
    },
  ];
}

async function isDir(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

let stdoutClosed = false;

function log(line = "") {
  if (stdoutClosed) return;
  try {
    console.log(line);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EPIPE") {
      stdoutClosed = true;
      return;
    }
    throw err;
  }
}

async function safeRealpath(p) {
  const resolved = path.resolve(p);
  try {
    return await realpath(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(await safeRealpath(parent), path.basename(resolved));
  }
}

const TOML_KEY_RE = /^(?:"((?:\\.|[^"\\])*)"|'([^']*)'|([A-Za-z0-9_-]+))(.*)$/;

function stripTomlComment(line) {
  return /^(?:[^"'#]|"(?:\\.|[^"\\])*"|'[^']*')*/.exec(line)?.[0] ?? line;
}

function parseTomlKey(raw) {
  const m = TOML_KEY_RE.exec(raw.trimStart());
  if (!m) return null;
  const key = m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m[2] ?? m[3]);
  return { key, rest: m[4].trimStart() };
}

function parseInlineEnabled(rhs) {
  const s = rhs.trim();
  if (!s.startsWith("{") || !s.endsWith("}")) return null;
  const scrubbed = s.slice(1, -1).replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, " ");
  const m = /\benabled\s*=\s*(true|false)\b/i.exec(scrubbed);
  return m ? m[1].toLowerCase() === "true" : null;
}

/** Read-only check for active native antigravity-mcp plugins in Claude Code and Codex. */
export async function detectActivePlugins(home, env = process.env) {
  home ??= effectiveHome(env);
  const active = { claude: null, codex: null };

  // Claude Code: ~/.claude/plugins/installed_plugins.json + settings.json enabledPlugins
  const claudeRoot = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  try {
    const installed = JSON.parse(
      await readFile(path.join(claudeRoot, "plugins", "installed_plugins.json"), "utf8"),
    );
    let enabledPlugins = {};
    try {
      const settings = JSON.parse(await readFile(path.join(claudeRoot, "settings.json"), "utf8"));
      if (settings && typeof settings.enabledPlugins === "object" && settings.enabledPlugins) {
        enabledPlugins = settings.enabledPlugins;
      }
    } catch {
      // Missing or unreadable settings.json: treat installed plugin as active by default.
    }
    const pluginsMap = installed?.plugins;
    if (pluginsMap && typeof pluginsMap === "object") {
      for (const [key, entries] of Object.entries(pluginsMap)) {
        if (!/^antigravity-mcp(?:@|$)/.test(key)) continue;
        if (!Array.isArray(entries) || entries.length === 0) continue;
        const hasUserScope = entries.some(
          (entry) => entry && typeof entry === "object" && entry.scope === "user",
        );
        if (!hasUserScope) continue;
        if (enabledPlugins[key] === false) continue;
        active.claude = key;
        break;
      }
    }
  } catch {
    // No Claude Code plugin registry present.
  }

  // Codex: ~/.codex/config.toml [plugins."antigravity-mcp@..."] or inline tables under [plugins]
  const codexRoot = env.CODEX_HOME || path.join(home, ".codex");
  try {
    const toml = await readFile(path.join(codexRoot, "config.toml"), "utf8");
    let sectionKind = "root";
    let currentPlugin = null;
    const setPluginState = (pluginId, enabled) => {
      if (enabled === true) active.codex = pluginId;
      else if (enabled === false && active.codex === pluginId) active.codex = null;
    };
    for (const rawLine of toml.split(/\r?\n/)) {
      const line = stripTomlComment(rawLine).trim();
      if (!line) continue;
      if (line.startsWith("[[") && line.endsWith("]]")) {
        // An array-of-tables entry ([[...]]) starts a new table: a key after it
        // belongs to that entry, never to the plugin section above it.
        sectionKind = "other";
        currentPlugin = null;
        continue;
      }
      if (line.startsWith("[") && line.endsWith("]") && !line.startsWith("[[")) {
        const inner = line.slice(1, -1).trim();
        currentPlugin = null;
        if (inner === "plugins") {
          sectionKind = "plugins";
        } else if (inner.startsWith("plugins.")) {
          const parsed = parseTomlKey(inner.slice("plugins.".length));
          const ok = parsed && !parsed.rest && /^antigravity-mcp(?:@|$)/.test(parsed.key);
          sectionKind = ok ? "plugin_entry" : "other";
          if (ok) currentPlugin = parsed.key;
        } else {
          sectionKind = "other";
        }
        continue;
      }
      if (sectionKind === "plugin_entry" && currentPlugin) {
        const m = /^enabled\s*=\s*(true|false)\b/i.exec(line);
        if (m) setPluginState(currentPlugin, m[1].toLowerCase() === "true");
        continue;
      }
      if (sectionKind === "plugins" || (sectionKind === "root" && line.startsWith("plugins."))) {
        const tail = sectionKind === "plugins" ? line : line.slice("plugins.".length);
        const parsed = parseTomlKey(tail);
        if (parsed && /^antigravity-mcp(?:@|$)/.test(parsed.key)) {
          if (parsed.rest.startsWith("=")) {
            setPluginState(parsed.key, parseInlineEnabled(parsed.rest.slice(1)));
          } else {
            const dotted = /^\.\s*enabled\s*=\s*(true|false)\b/i.exec(parsed.rest);
            if (dotted) setPluginState(parsed.key, dotted[1].toLowerCase() === "true");
          }
        }
      }
    }
  } catch {
    // No Codex config.toml present.
  }

  return active;
}

/** Extracts `description` from YAML frontmatter, supporting block scalars and hyphenated keys. */
export function parseFrontmatterDescription(markdown) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!fmMatch) return "";
  const lines = fmMatch[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^description:[ \t]*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const head = m[1].trim();
    const isBlockScalar = /^[>|](?:[+-]?\d*|\d*[+-]?)$/.test(head);
    const parts = [];
    if (!isBlockScalar && head) {
      if (
        (head.startsWith('"') && head.endsWith('"') && head.length >= 2) ||
        (head.startsWith("'") && head.endsWith("'") && head.length >= 2)
      ) {
        return head.slice(1, -1).replace(/\s+/g, " ").trim();
      }
      parts.push(head);
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (/^[A-Za-z0-9_-]+\s*:/.test(next)) break;
      if (/^[ \t]+/.test(next)) parts.push(next.trim());
      else if (next.trim() === "" && isBlockScalar) continue;
      else break;
    }
    return parts.join(" ").replace(/\s+/g, " ").trim();
  }
  return "";
}

/** The skills this package ships, read from disk rather than hardcoded. */
async function bundledSkills() {
  const names = (await readdir(SOURCE, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  return Promise.all(
    names.map(async (name) => {
      const text = await readFile(path.join(SOURCE, name, "SKILL.md"), "utf8");
      const summary = parseFrontmatterDescription(text);
      return { name, summary: summary.slice(0, 100) };
    }),
  );
}

async function isSymlink(dest) {
  try {
    return (await lstat(dest)).isSymbolicLink();
  } catch {
    return false;
  }
}

async function entryRealpath(p) {
  const resolved = path.resolve(p);
  return path.join(await safeRealpath(path.dirname(resolved)), path.basename(resolved));
}

async function isManagedCanonicalLink(linkPath, canonicalTarget) {
  try {
    const st = await lstat(linkPath);
    if (!st.isSymbolicLink()) return false;
    const [linkEntry, canonicalEntry] = await Promise.all([
      entryRealpath(linkPath),
      entryRealpath(canonicalTarget),
    ]);
    // The canonical entry itself (even reached via an aliased parent dir) is never
    // a managed link to itself.
    if (linkEntry === canonicalEntry) return false;
    // If the canonical slot itself is a symlink (e.g. to a user-maintained checkout),
    // do not treat links referencing it as installer-owned canonical copies.
    try {
      if ((await lstat(canonicalTarget)).isSymbolicLink()) return false;
    } catch {
      // Missing canonical target (dangling managed link) may still be replaced in copy mode.
    }
    const rawTarget = await readlink(linkPath);
    const resolvedTarget = path.resolve(path.dirname(linkEntry), rawTarget);
    const targetEntry = await entryRealpath(resolvedTarget);
    return targetEntry === canonicalEntry;
  } catch {
    return false;
  }
}

/** Inspect legacy entries themselves; never traverse or replace a user's old copy. */
async function reportLegacySkills(parent) {
  const renamed = [];
  for (const [previous, current] of [
    ["agy-delegate", "antigravity-mcp"],
    ["agy-delegation", "antigravity-mcp-routing"],
  ]) {
    try {
      const entry = await lstat(path.join(parent, previous));
      if (entry.isDirectory() || entry.isSymbolicLink()) renamed.push(`${previous} → ${current}`);
    } catch {
      // A missing or unreadable legacy entry must not prevent a new installation.
    }
  }
  if (renamed.length) {
    log(`Legacy skills in ${parent}: ${renamed.join("; ")}.`);
    log(
      "Existing copies are left untouched, including with --force. Migrate custom changes, " +
        "then remove old copies yourself to avoid loading duplicate skills.",
    );
  }
}

async function assertNotOverSource(parent) {
  const sourceRoot = await realpath(SOURCE);
  const targetRoot = await realpath(parent);
  if (targetRoot === sourceRoot || targetRoot.startsWith(`${sourceRoot}${path.sep}`)) {
    throw new Error("the install directory cannot be the bundled skills source or inside it");
  }
}

const activeInstallLocks = new Set();
const lockSignalHandlers = new Map();

function detachLockSignals() {
  for (const [sig, handler] of lockSignalHandlers) process.off(sig, handler);
  lockSignalHandlers.clear();
}

function registerLockSignals() {
  if (lockSignalHandlers.size > 0) return;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    const handler = () => {
      for (const lock of activeInstallLocks) rmSync(lock, { recursive: true, force: true });
      activeInstallLocks.clear();
      detachLockSignals();
      process.exit(128 + (constants.signals[sig] || 15));
    };
    lockSignalHandlers.set(sig, handler);
    process.on(sig, handler);
  }
}

async function withSkillLock(parent, skillName, fn) {
  await mkdir(parent, { recursive: true });
  await assertNotOverSource(parent);
  const lock = path.join(parent, `.${skillName}.install-lock`);
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`another installation owns ${lock}; inspect it before retrying`);
    }
    throw error;
  }
  activeInstallLocks.add(lock);
  registerLockSignals();
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
    activeInstallLocks.delete(lock);
    if (activeInstallLocks.size === 0) detachLockSignals();
  }
}

/**
 * Publishes `next` at `dest`: moves any existing entry aside into `staging`,
 * renames `next` into place, and moves the old entry back if that fails. When
 * the move back fails too, the error carries `preserveBackup` so the caller
 * keeps `staging`, which then holds the only copy of the previous skill.
 */
async function publishBeside(next, dest, staging, what) {
  let previous;
  try {
    await lstat(dest);
    previous = path.join(staging, "previous");
    await rename(dest, previous);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    previous = undefined;
  }
  try {
    await rename(next, dest);
  } catch (error) {
    if (previous) {
      try {
        await rename(previous, dest);
      } catch (rollbackError) {
        throw Object.assign(
          new Error(
            `${what} failed (${error.message}); rollback failed (${rollbackError.message}); ` +
              `the previous skill is preserved at ${previous}`,
          ),
          { preserveBackup: true },
        );
      }
    }
    throw error;
  }
}

async function installCopy(skill, parent, force, ownedTarget) {
  const dest = path.join(parent, skill.name);
  return withSkillLock(parent, skill.name, async () => {
    let staging;
    let preserveBackup = false;
    try {
      const alreadyOwned = ownedTarget ? await isManagedCanonicalLink(dest, ownedTarget) : false;
      if (!force && !alreadyOwned && (await isSymlink(dest))) return { dest, skipped: "symlink" };
      staging = await mkdtemp(path.join(parent, `.${skill.name}.install-`));
      const next = path.join(staging, "next");
      // Finish copying before touching the installed version. Staging beside the
      // destination keeps both publication renames on the same filesystem.
      await cp(path.join(SOURCE, skill.name), next, { recursive: true });
      await readFile(path.join(next, "SKILL.md"), "utf8");
      const meta = await packageMeta();
      if (meta) {
        await writeFile(
          path.join(next, SKILL_VERSION_FILE),
          `${JSON.stringify({ ...meta, installedAt: new Date().toISOString() }, null, 2)}\n`,
          "utf8",
        );
      }
      await publishBeside(next, dest, staging, "publication");
      return { dest, mode: "copied" };
    } catch (error) {
      if (error?.preserveBackup) preserveBackup = true;
      throw error;
    } finally {
      if (staging && !preserveBackup) await rm(staging, { recursive: true, force: true });
    }
  });
}

const LINK_FALLBACK_CODES = new Set(["EPERM", "EACCES", "EROFS", "ENOSYS", "ENOTSUP"]);

/**
 * Creates a directory symlink (POSIX) or NTFS junction with an absolute target
 * (Windows, avoiding the Developer Mode privilege requirement), falling back to
 * copy mode when linking is unavailable or denied.
 */
export async function createSkillLink(
  { relTarget, realCanonicalDest },
  nextLink,
  { platform = process.platform, symlinkFn = symlink } = {},
) {
  const linkTarget = platform === "win32" ? realCanonicalDest : relTarget;
  const linkType = platform === "win32" ? "junction" : "dir";
  try {
    await symlinkFn(linkTarget, nextLink, linkType);
    return { linkTarget };
  } catch (err) {
    if (err && LINK_FALLBACK_CODES.has(err.code)) {
      return { fallbackCopy: true };
    }
    throw err;
  }
}

async function installSymlink(skill, parent, canonicalDest, force) {
  const dest = path.join(parent, skill.name);
  return withSkillLock(parent, skill.name, async () => {
    const [realParent, realCanonicalParent] = await Promise.all([
      safeRealpath(parent),
      safeRealpath(path.dirname(canonicalDest)),
    ]);
    if (realParent === realCanonicalParent) {
      return { dest, mode: "canonical" };
    }
    const alreadyOwned = await isManagedCanonicalLink(dest, canonicalDest);
    if (!force && !alreadyOwned && (await isSymlink(dest))) {
      return { dest, skipped: "symlink" };
    }
    const realCanonicalDest = await safeRealpath(canonicalDest);
    const relTarget = path.relative(realParent, realCanonicalDest);
    let staging;
    let preserveBackup = false;
    try {
      staging = await mkdtemp(path.join(parent, `.${skill.name}.link-`));
      const nextLink = path.join(staging, "next");
      const linkRes = await createSkillLink({ relTarget, realCanonicalDest }, nextLink);
      if (linkRes.fallbackCopy) {
        await rm(staging, { recursive: true, force: true });
        staging = undefined;
        return { fallbackCopy: true };
      }
      await publishBeside(nextLink, dest, staging, "link publication");
      return { dest, mode: "linked", linkTarget: linkRes.linkTarget };
    } catch (error) {
      if (error?.preserveBackup) preserveBackup = true;
      throw error;
    } finally {
      if (staging && !preserveBackup) await rm(staging, { recursive: true, force: true });
    }
  });
}

export function parseArgs(args) {
  const options = {
    explicit: undefined,
    agents: [],
    listOnly: false,
    force: false,
    copy: false,
    project: false,
    global: false,
    yes: false,
    help: false,
  };
  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case "--dir": {
        if (options.explicit !== undefined) throw new Error("--dir may be supplied only once");
        const value = args[++i];
        if (!value?.trim() || value.startsWith("-"))
          throw new Error("--dir requires a directory path");
        options.explicit = value;
        break;
      }
      case "--agent":
      case "-a": {
        const value = args[++i];
        if (!value?.trim() || value.startsWith("-"))
          throw new Error("--agent requires one or more agent IDs");
        for (const item of value.split(",")) {
          const id = item.trim().toLowerCase();
          if (!id) throw new Error("--agent contains an empty agent ID");
          if (!options.agents.includes(id)) options.agents.push(id);
        }
        break;
      }
      case "--copy":
        options.copy = true;
        break;
      case "--project":
      case "-p":
        options.project = true;
        break;
      case "--global":
      case "-g":
        options.global = true;
        break;
      case "--yes":
      case "-y":
        options.yes = true;
        break;
      case "--list":
        options.listOnly = true;
        break;
      case "--force":
        options.force = true;
        break;
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown argument: ${args[i]}`);
    }
  }
  if (options.project && options.global) {
    throw new Error("--project and --global cannot be combined");
  }
  if (options.explicit && (options.agents.length > 0 || options.project || options.global)) {
    throw new Error("--dir cannot be combined with --agent, --project, or --global");
  }
  return options;
}

function formatHelp(catalog) {
  const ids = catalog.map((a) => a.id).join(", ");
  return [
    "Usage: antigravity-mcp-install-skills [options]",
    "",
    "Installs bundled skills into a canonical store (~/.agents/skills or .agents/skills)",
    "and links every detected coding agent via relative symlinks.",
    "",
    "Options:",
    "  --list                 Preview bundled skills and detected targets without writing",
    "  --agent, -a <ids>      Target specific agent(s) (comma-separated or repeatable)",
    "  --project, -p          Install into project-scoped directories under the current cwd",
    "  --global, -g           Install into user-global directories (default)",
    "  --copy                 Copy skills directly instead of symlinking from .agents/skills",
    "  --dir <path>           Install directly into a single explicit directory",
    "  --force                Replace foreign symlinks and override active native plugin guards",
    "  --yes, -y              Non-interactive compatibility flag (default behavior)",
    "  --help, -h             Show this help message",
    "",
    `Supported --agent IDs: ${ids}`,
  ].join("\n");
}

async function resolveTargets(options, catalog, activePlugins, home = effectiveHome()) {
  if (options.explicit) {
    return {
      mode: "explicit",
      canonicalDir: null,
      ownedCanonicalDir: null,
      targets: [{ id: "explicit", name: "explicit", dir: path.resolve(options.explicit) }],
      pluginSkips: [],
    };
  }

  const byId = new Map(catalog.map((a) => [a.id, a]));
  const selected = [];
  if (options.agents.length > 0) {
    for (const id of options.agents) {
      const entry = byId.get(id);
      if (!entry) {
        const valid = catalog.map((a) => a.id).join(", ");
        throw new Error(`unknown --agent "${id}" (expected one of: ${valid})`);
      }
      selected.push(entry);
    }
  } else if (options.project) {
    selected.push(byId.get("codex"));
    for (const entry of catalog) {
      if (entry.universal) continue;
      const projectParent = path.dirname(entry.projectDir);
      if (projectParent !== process.cwd() && (await isDir(projectParent))) {
        selected.push(entry);
      }
    }
  } else {
    const detected = await Promise.all(
      catalog.map(async (entry) => {
        for (const probe of entry.detectDirs) {
          if (await isDir(probe)) return entry;
        }
        return null;
      }),
    );
    selected.push(...detected.filter(Boolean));
  }

  const canonicalBase = options.project
    ? path.join(process.cwd(), ".agents", "skills")
    : path.join(home, ".agents", "skills");
  const codexPluginBlocksCanonical =
    !options.project && Boolean(activePlugins.codex) && !options.force;
  const realCanonicalBase = codexPluginBlocksCanonical ? await safeRealpath(canonicalBase) : null;

  const pluginSkips = [];
  const filtered = [];
  const seenTargetDirs = new Set();
  for (const entry of selected) {
    const dir = options.project ? entry.projectDir : entry.globalDir;
    const resolvedDir = path.resolve(dir);
    if (seenTargetDirs.has(resolvedDir)) continue;
    const activePluginId =
      !options.project && entry.pluginHost ? activePlugins[entry.pluginHost] : null;
    if (activePluginId && !options.force && options.agents.length === 0) {
      pluginSkips.push({ name: entry.name, dir, pluginId: activePluginId });
      continue;
    }
    if (realCanonicalBase && !options.agents.includes("codex")) {
      const realDir = await safeRealpath(dir);
      if (realDir === realCanonicalBase) {
        pluginSkips.push({ name: entry.name, dir, pluginId: activePlugins.codex });
        continue;
      }
    }
    seenTargetDirs.add(resolvedDir);
    filtered.push({ ...entry, dir });
  }

  const useCanonicalSymlinks = !options.copy && !codexPluginBlocksCanonical && filtered.length > 0;

  return {
    mode: useCanonicalSymlinks ? "canonical" : "copy",
    canonicalDir: useCanonicalSymlinks ? canonicalBase : null,
    ownedCanonicalDir: canonicalBase,
    targets: filtered,
    pluginSkips,
  };
}

async function main() {
  const home = effectiveHome(process.env);
  const catalog = buildAgentCatalog(home, process.env, process.cwd());
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`install-skills: ${error.message}`);
    process.exit(2);
  }
  if (options.help) {
    log(formatHelp(catalog));
    process.exit(0);
  }

  const activePlugins = await detectActivePlugins(home, process.env);
  let plan;
  try {
    plan = await resolveTargets(options, catalog, activePlugins, home);
  } catch (error) {
    console.error(`install-skills: ${error.message}`);
    process.exit(2);
  }

  const skills = await bundledSkills();
  if (options.listOnly) {
    log("Skills bundled with Antigravity MCP:\n");
    for (const s of skills) log(`  ${s.name}\n    ${s.summary}\n`);
  }

  for (const skip of plan.pluginSkips) {
    log(
      `Skipped ${skip.name} (${skip.dir}): native plugin ${skip.pluginId} already provides these skills (--force to install anyway).`,
    );
  }

  const legacyDirs = new Set(plan.targets.map((t) => t.dir));
  if (plan.canonicalDir) legacyDirs.add(plan.canonicalDir);
  for (const dir of legacyDirs) await reportLegacySkills(dir);

  if (options.listOnly) {
    if (plan.targets.length) {
      if (plan.mode === "canonical" && plan.canonicalDir) {
        log(`Canonical store: ${plan.canonicalDir}`);
      }
      log(`Would install into:\n${plan.targets.map((t) => `  ${t.dir} (${t.name})`).join("\n")}`);
    } else if (plan.pluginSkips.length) {
      log("All detected agents are already covered by native plugins.");
    } else {
      log("No agent skills directory found. Pass --dir <path> or --agent <id> to name one.");
    }
    process.exit(0);
  }

  if (!plan.targets.length) {
    if (plan.pluginSkips.length) {
      log("All detected agents are already covered by native plugins; nothing to write.");
      process.exit(0);
    }
    console.error(
      "No agent skills directory found on this machine.\n" +
        "Pass --dir <path> or --agent <id> to install explicitly, or --list to see what is bundled.",
    );
    process.exit(1);
  }

  let failed = false;
  let skipped = 0;

  if (plan.mode === "canonical" && plan.canonicalDir) {
    const canonicalBySkill = new Map();
    const skippedCanonical = new Set();
    for (const skill of skills) {
      try {
        const res = await installCopy(skill, plan.canonicalDir, options.force);
        if (res.skipped) {
          skippedCanonical.add(skill.name);
          skipped++;
          log(`skipped ${skill.name} -> ${res.dest} (symlink; --force to replace)`);
        } else {
          canonicalBySkill.set(skill.name, res.dest);
          log(`installed ${skill.name} -> ${res.dest}`);
        }
      } catch (err) {
        failed = true;
        console.error(`failed ${skill.name} -> ${plan.canonicalDir}: ${err.message}`);
      }
    }

    for (const target of plan.targets) {
      if (
        (await safeRealpath(target.dir)) === (await safeRealpath(plan.canonicalDir)) ||
        target.universal
      ) {
        continue;
      }
      for (const skill of skills) {
        const canonicalDest = canonicalBySkill.get(skill.name);
        if (!canonicalDest) {
          if (skippedCanonical.has(skill.name)) {
            skipped++;
            log(
              `skipped ${skill.name} -> ${path.join(target.dir, skill.name)} (canonical entry skipped; --force to replace)`,
            );
          }
          continue;
        }
        try {
          const res = await installSymlink(skill, target.dir, canonicalDest, options.force);
          if (res.fallbackCopy) {
            const copyRes = await installCopy(skill, target.dir, options.force, canonicalDest);
            if (copyRes.skipped) {
              skipped++;
              log(`skipped ${skill.name} -> ${copyRes.dest} (symlink; --force to replace)`);
            } else {
              log(`installed ${skill.name} -> ${copyRes.dest} (symlink unsupported, copied)`);
            }
          } else if (res.skipped) {
            skipped++;
            log(`skipped ${skill.name} -> ${res.dest} (symlink; --force to replace)`);
          } else if (res.mode === "linked") {
            log(`linked ${skill.name} -> ${res.dest} -> ${res.linkTarget}`);
          }
        } catch (err) {
          failed = true;
          console.error(`failed ${skill.name} -> ${target.dir}: ${err.message}`);
        }
      }
    }
  } else {
    for (const target of plan.targets) {
      for (const skill of skills) {
        const ownedTarget = plan.ownedCanonicalDir
          ? path.join(plan.ownedCanonicalDir, skill.name)
          : undefined;
        try {
          const { dest, skipped: why } = await installCopy(
            skill,
            target.dir,
            options.force,
            ownedTarget,
          );
          if (why) {
            skipped++;
            log(`skipped ${skill.name} -> ${dest} (symlink; --force to replace)`);
          } else {
            log(`installed ${skill.name} -> ${dest}`);
          }
        } catch (err) {
          failed = true;
          console.error(`failed ${skill.name} -> ${target.dir}: ${err.message}`);
        }
      }
    }
  }

  if (failed) process.exit(1);
  if (skipped) {
    log(`\n${skipped} skipped because they are symlinks to a checkout you maintain.`);
  }
  log("\nRestart your agent so it picks the skills up.");
}

function isSameEntry(argvPath, moduleUrl) {
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(modulePath);
  } catch {
    return path.resolve(argvPath) === path.resolve(modulePath);
  }
}

if (process.argv[1] && isSameEntry(process.argv[1], import.meta.url)) {
  process.stdout.on("error", (err) => {
    if (err.code === "EPIPE") {
      stdoutClosed = true;
      return;
    }
    throw err;
  });
  await main();
}
