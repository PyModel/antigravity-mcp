#!/usr/bin/env node
/**
 * Repository cleanup & drift guards (`npm run check:guards`).
 *
 * Prevents regressions that previously broke `main` or drifted docs/CI:
 *   1. Broken relative markdown links or `#heading` anchors across tracked docs.
 *   2. Undocumented `AGY_*` config env vars (`src/config.ts` vs `README.md`).
 *   3. Stale package version pins in docs or issue templates.
 *   4. Blocking `readFileSync(0` calls in `src/`, `scripts/`, `skills/` (macOS EAGAIN).
 *   5. GitHub Actions workflow invariants (40-char SHA pins, job-scoped write
 *      permissions, job timeouts, `--ignore-scripts` in privileged jobs, no
 *      `fetch-depth: 0` in `ci.yml`, and no large inline `node -e` scripts).
 *   6. Native Claude Code & Codex plugin/marketplace manifest and Claude mod
 *      sandbox hygiene integrity.
 *   7. `CLAUDE.md` and `GEMINI.md` stay symlinks to `AGENTS.md`, the one shared rule file.
 *   8. Root `.gitattributes` disables Git text conversion for `plugin-runtime/**`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "./is-main.mjs";

const REPO_ROOT = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const NODE_BARE_BUILTINS = new Set(
  builtinModules.flatMap((m) => (m.startsWith("node:") ? [m, m.slice(5)] : [m, `node:${m}`])),
);

function isNodeBuiltinSpecifier(spec) {
  if (typeof spec !== "string" || !spec) return false;
  return spec.startsWith("node:") || NODE_BARE_BUILTINS.has(spec);
}

function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === '"') {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
    } else if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function stripFencedCode(markdown) {
  const out = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  for (const line of markdown.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const open = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (open && !(open[1][0] === "`" && open[2].includes("`"))) {
        inFence = true;
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        out.push("");
        continue;
      }
    } else {
      const close = /^(`{3,}|~{3,})[ \t]*$/.exec(trimmed);
      if (close && close[1][0] === fenceChar && close[1].length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        out.push("");
        continue;
      }
    }
    out.push(inFence ? "" : line);
  }
  return out.join("\n");
}

function githubSlug(rawHeading) {
  const plain = rawHeading
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase();
  return plain.replace(/[^\p{L}\p{N} -]/gu, "").replace(/ /g, "-");
}

export function extractMarkdownAnchors(markdown) {
  const anchors = new Set();
  const counts = new Map();
  const cleaned = stripFencedCode(markdown);
  for (const line of cleaned.split("\n")) {
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const base = githubSlug(heading[1]);
      if (base) {
        const seen = counts.get(base) ?? 0;
        counts.set(base, seen + 1);
        anchors.add(seen === 0 ? base : `${base}-${seen}`);
      }
    }
    for (const match of line.matchAll(/<a\b[^>]*(?:id|name)=["']([^"']+)["']/gi)) {
      anchors.add(match[1].toLowerCase());
    }
  }
  return anchors;
}

function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function listMarkdownFiles(root) {
  try {
    const raw = execFileSync("git", ["ls-files", "--", "*.md"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const tracked = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((rel) => path.join(root, rel))
      .filter((full) => existsSync(full));
    if (tracked.length > 0) return tracked;
  } catch {
    // Non-git fixture directory fallback.
  }
  return walkFiles(root, (_full, name) => name.endsWith(".md"));
}

function safeDecodeURIComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
/** 1. Verify every relative markdown link and `#anchor` resolves on disk. */
export function checkMarkdownLinks(root) {
  const errors = [];
  const files = listMarkdownFiles(root);
  const anchorCache = new Map();
  const anchorsFor = (filePath) => {
    const resolved = path.resolve(filePath);
    if (!anchorCache.has(resolved)) {
      anchorCache.set(resolved, extractMarkdownAnchors(readFileSync(resolved, "utf8")));
    }
    return anchorCache.get(resolved);
  };

  for (const file of files) {
    const relFile = path.relative(root, file);
    const cleaned = stripFencedCode(readFileSync(file, "utf8"));
    const lines = cleaned.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      // Strip inline code spans so `[foo](bar)` in backticks is not treated as a link.
      const line = lines[idx].replace(/`[^`]*`/g, "");
      const targets = [];
      for (const m of line.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        targets.push(m[1]);
      }
      for (const m of line.matchAll(/<a\b[^>]*href=["']([^"']+)["']/gi)) {
        targets.push(m[1]);
      }
      for (const rawTarget of targets) {
        const target = rawTarget.replace(/^<|>$/g, "");
        if (
          !target ||
          /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(target) ||
          target.startsWith("{{")
        ) {
          continue;
        }
        const [rawPathWithQuery, rawHash] = target.split("#");
        const rawPath = rawPathWithQuery.split("?")[0];
        const decodedPath = rawPath ? safeDecodeURIComponent(rawPath) : "";
        const dest = decodedPath
          ? decodedPath.startsWith("/")
            ? path.resolve(root, decodedPath.replace(/^\/+/, ""))
            : path.resolve(path.dirname(file), decodedPath)
          : file;
        if (!existsSync(dest)) {
          errors.push(`${relFile}:${idx + 1}: broken relative link "${target}"`);
          continue;
        }
        if (rawHash && statSync(dest).isFile() && dest.endsWith(".md")) {
          const hash = safeDecodeURIComponent(rawHash).toLowerCase();
          if (!anchorsFor(dest).has(hash)) {
            errors.push(`${relFile}:${idx + 1}: broken anchor "#${rawHash}" in "${target}"`);
          }
        }
      }
    }
  }
  return errors;
}

/** 2. Verify every `AGY_*` config env var in `src/config.ts` is documented in `README.md`. */
export function checkConfigEnvParity(root) {
  const errors = [];
  const configPath = path.join(root, "src", "config.ts");
  const readmePath = path.join(root, "README.md");
  if (!existsSync(configPath) || !existsSync(readmePath)) return errors;
  const configText = readFileSync(configPath, "utf8");
  const readmeText = readFileSync(readmePath, "utf8");

  const envVars = new Set();
  for (const m of configText.matchAll(/\benv\.(AGY_[A-Z0-9_]+)\b/g)) {
    envVars.add(m[1]);
  }
  for (const envVar of [...envVars].sort()) {
    if (envVar === "AGY_DELEGATION_DEPTH") continue; // internal recursion propagation var
    if (!readmeText.includes(`\`${envVar}\``)) {
      errors.push(`README.md is missing documentation for config env var \`${envVar}\``);
    }
  }
  const perToolPrefixes = new Set();
  for (const m of configText.matchAll(
    /\bloadPerTool\s*\(\s*env\s*,\s*["'](AGY_[A-Z0-9_]+_)["']/g,
  )) {
    perToolPrefixes.add(m[1]);
  }
  for (const prefix of [...perToolPrefixes].sort()) {
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!new RegExp(`\`${escaped}<[A-Z0-9_]+>\``).test(readmeText)) {
      errors.push(
        `README.md is missing documentation for per-tool config prefix \`${prefix}<TOOL>\``,
      );
    }
  }
  return errors;
}

function parseConfigDefaults(configText) {
  const helperDefaults = new Map();
  for (const fnMatch of configText.matchAll(
    /function\s+([A-Za-z0-9_]+)\s*\([^)]*\)[^{]*\{[\s\S]*?if\s*\(\s*unset\([^)]*\)\s*\)\s*return\s+("[^"]*"|true|false|\d[\d_]*|undefined)\s*;/g,
  )) {
    const raw = fnMatch[2];
    const val = raw.startsWith('"') ? raw.slice(1, -1) : raw.replace(/_/g, "");
    helperDefaults.set(fnMatch[1], val);
  }
  const defaults = new Map();
  for (const m of configText.matchAll(
    /\b(?:bool|positiveInt|nonNegativeInt|durationSec)\s*\(\s*["'](AGY_[A-Z0-9_]+)["']\s*,\s*env\.[A-Z0-9_]+\s*,\s*(true|false|\d[\d_]*)/g,
  )) {
    defaults.set(m[1], m[2].replace(/_/g, ""));
  }
  for (const m of configText.matchAll(/\benv\.(AGY_[A-Z0-9_]+)\s*\|\|\s*["']([^"']+)["']/g)) {
    defaults.set(m[1], m[2]);
  }
  for (const m of configText.matchAll(/\b([A-Za-z0-9_]+)\s*\(\s*env\.(AGY_[A-Z0-9_]+)\s*\)/g)) {
    if (helperDefaults.has(m[1])) {
      defaults.set(m[2], helperDefaults.get(m[1]));
    }
  }
  return defaults;
}

function extractServerJsonDefault(description) {
  if (typeof description !== "string") return null;
  const patterns = [
    /\bdefaults?\s+to\s+`([^`]+)`/i,
    /\bdefault\s*[:=]?\s*`([^`]+)`/i,
    /\bdefault\s+(\d+|true|false)\b/i,
    /`([^`]+)`\s*\(\s*default\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(description);
    if (m) return m[1];
  }
  return null;
}

/** 2b. Verify `server.json` environment variable names and documented defaults match `src/config.ts`. */
export function checkServerJsonConfigParity(root) {
  const errors = [];
  const serverPath = path.join(root, "server.json");
  const configPath = path.join(root, "src", "config.ts");
  if (!existsSync(serverPath) || !existsSync(configPath)) return errors;
  let serverJson;
  try {
    serverJson = JSON.parse(readFileSync(serverPath, "utf8"));
  } catch (err) {
    return [`server.json: invalid JSON (${err.message})`];
  }
  const configText = readFileSync(configPath, "utf8");
  const knownVars = new Set(
    [...configText.matchAll(/\benv\.(AGY_[A-Z0-9_]+)\b/g)].map((m) => m[1]),
  );
  const configDefaults = parseConfigDefaults(configText);
  for (const pkg of serverJson.packages ?? []) {
    for (const envEntry of pkg.environmentVariables ?? []) {
      const name = envEntry?.name;
      if (typeof name !== "string") continue;
      if (!knownVars.has(name)) {
        errors.push(`server.json documents unknown config env var "${name}" not in src/config.ts`);
        continue;
      }
      const documentedDefault = extractServerJsonDefault(envEntry.description);
      if (documentedDefault !== null && configDefaults.has(name)) {
        const actualDefault = configDefaults.get(name);
        if (String(documentedDefault) !== String(actualDefault)) {
          errors.push(
            `server.json default mismatch for ${name}: server.json says "${documentedDefault}" but src/config.ts defaults to "${actualDefault}"`,
          );
        }
      }
    }
  }
  return errors;
}

/** 3. Verify docs and templates carry no stale package version pins. */
export function checkVersionPins(root) {
  const errors = [];
  const pkgPath = path.join(root, "package.json");
  if (!existsSync(pkgPath)) return errors;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const expected = pkg.version;
  const escapedPkg = pkg.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pinRe = new RegExp(`${escapedPkg}@(\\d+\\.\\d+\\.\\d+)`, "g");

  for (const rel of ["README.md", "docs/multi-client-support.md"]) {
    const full = path.join(root, rel);
    if (!existsSync(full)) continue;
    const lines = readFileSync(full, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      for (const m of line.matchAll(pinRe)) {
        if (m[1] !== expected) {
          errors.push(
            `${rel}:${idx + 1}: stale package pin "${pkg.name}@${m[1]}" (expected ${expected})`,
          );
        }
      }
    });
  }

  const bugTemplate = path.join(root, ".github", "ISSUE_TEMPLATE", "bug_report.yml");
  if (existsSync(bugTemplate)) {
    const lines = readFileSync(bugTemplate, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/@pymodel\/antigravity-mcp:\s*\d+\.\d+\.\d+/.test(line)) {
        errors.push(
          `.github/ISSUE_TEMPLATE/bug_report.yml:${idx + 1}: avoid hardcoding a concrete bridge version in the bug report placeholder`,
        );
      }
    });
  }
  return errors;
}

/** 4. Ban blocking `readFileSync(0` in runtime code (causes macOS EAGAIN on non-blocking pipes). */
export function checkNoBlockingStdinRead(root) {
  const errors = [];
  const codeExts = new Set([".ts", ".js", ".mjs", ".cjs"]);
  const guardFile = path.resolve(root, "scripts", "check-guards.mjs");
  for (const dir of ["src", "scripts", "skills"]) {
    for (const file of walkFiles(path.join(root, dir), (_f, name) =>
      codeExts.has(path.extname(name)),
    )) {
      if (path.resolve(file) === guardFile) continue;
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        if (/\breadFileSync\s*\(\s*0\b/.test(line)) {
          errors.push(
            `${path.relative(root, file)}:${idx + 1}: avoid readFileSync(0) which fails with EAGAIN on macOS non-blocking pipes; read process.stdin asynchronously instead`,
          );
        }
      });
    }
  }
  return errors;
}

/** 5. Enforce GitHub Actions security and CI-hygiene invariants. */
export function checkWorkflows(root) {
  const errors = [];
  const wfDir = path.join(root, ".github", "workflows");
  if (!existsSync(wfDir)) return errors;
  const files = readdirSync(wfDir)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .sort();

  for (const file of files) {
    const rel = path.join(".github", "workflows", file);
    const text = readFileSync(path.join(wfDir, file), "utf8");
    const lines = text.split(/\r?\n/);

    // 5a. Every external action must be pinned to a 40-char commit SHA.
    lines.forEach((line, idx) => {
      const m = /^\s*(?:-\s*)?uses:\s*["']?([^"'\s#]+)["']?/.exec(line);
      if (!m) return;
      const ref = m[1];
      if (ref.startsWith("./") || ref.startsWith("docker://")) return;
      if (!/@[0-9a-f]{40}$/.test(ref)) {
        errors.push(`${rel}:${idx + 1}: action "${ref}" must be pinned to a 40-char commit SHA`);
      }
    });

    // 5b. Top-level permissions must be explicit and contain no write scopes.
    let inTopPerms = false;
    let sawTopPerms = false;
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      const uncommented = stripYamlComment(line);
      if (/^permissions:\s*\{[^}]*\}\s*(?:#.*)?$/.test(line)) {
        sawTopPerms = true;
        if (/:\s*write\b/.test(uncommented)) {
          errors.push(
            `${rel}:${idx + 1}: move write permission from workflow-level to the specific job`,
          );
        }
        inTopPerms = false;
        continue;
      }
      if (/^permissions:\s*(read-all)?\s*(?:#.*)?$/.test(line)) {
        sawTopPerms = true;
        inTopPerms = !/\bread-all\b/.test(uncommented);
        continue;
      }
      if (/^permissions:\s*write-all\b/.test(uncommented)) {
        sawTopPerms = true;
        errors.push(`${rel}:${idx + 1}: workflow-level write-all permissions are forbidden`);
        inTopPerms = false;
        continue;
      }
      if (inTopPerms) {
        if (/^\S/.test(line) && !line.startsWith("#")) {
          inTopPerms = false;
        } else if (/:\s*write\b/.test(uncommented)) {
          errors.push(
            `${rel}:${idx + 1}: move write permission from workflow-level to the specific job`,
          );
        }
      }
    }
    if (!sawTopPerms) {
      errors.push(`${rel}: missing explicit top-level permissions block`);
    }

    // 5c. Every job under `jobs:` must declare `timeout-minutes:`.
    let inJobs = false;
    let currentJob = null;
    let currentJobLine = 0;
    let hasTimeout = false;
    const flushJob = () => {
      if (currentJob && !hasTimeout) {
        errors.push(`${rel}:${currentJobLine}: job "${currentJob}" is missing timeout-minutes`);
      }
    };
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (/^jobs:\s*(?:#.*)?$/.test(line)) {
        inJobs = true;
        continue;
      }
      if (inJobs && /^\S/.test(line) && !line.startsWith("#")) {
        flushJob();
        inJobs = false;
        currentJob = null;
        continue;
      }
      if (!inJobs) continue;
      const jobHeader = /^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/.exec(line);
      if (jobHeader) {
        flushJob();
        currentJob = jobHeader[1];
        currentJobLine = idx + 1;
        hasTimeout = false;
        continue;
      }
      if (currentJob && /^ {4}timeout-minutes:\s*\d+/.test(line)) {
        hasTimeout = true;
      }
    }
    flushJob();

    // 5d. Privileged workflows (any `: write` scope) must use `npm ci --ignore-scripts`.
    const isPrivileged = lines.some((line) =>
      /(?::\s*write\b|\bpermissions:\s*write-all\b)/.test(stripYamlComment(line)),
    );
    if (isPrivileged) {
      lines.forEach((line, idx) => {
        const uncommented = stripYamlComment(line);
        if (/\bnpm\s+ci\b/.test(uncommented) && !/--ignore-scripts\b/.test(uncommented)) {
          errors.push(
            `${rel}:${idx + 1}: privileged workflow must pass --ignore-scripts to npm ci`,
          );
        }
      });
    }

    // 5e. No `fetch-depth: 0` in ci.yml (keeps shallow checkouts fast).
    if (file === "ci.yml") {
      lines.forEach((line, idx) => {
        const withoutComment = line.replace(/#.*$/, "");
        if (/\bfetch-depth:\s*0\b/.test(withoutComment)) {
          errors.push(`${rel}:${idx + 1}: avoid fetch-depth: 0 in ci.yml (use shallow checkout)`);
        }
      });
    }

    // 5f. No large inline `node -e` scripts in workflows (extract to scripts/*.mjs).
    for (let idx = 0; idx < lines.length; idx++) {
      if (/\bnode\s+-e\b/.test(lines[idx])) {
        const indent = lines[idx].search(/\S/);
        let span = 1;
        for (let j = idx + 1; j < lines.length; j++) {
          if (lines[j].trim() === "") continue;
          if (lines[j].search(/\S/) <= indent) break;
          span++;
        }
        if (span > 5) {
          errors.push(
            `${rel}:${idx + 1}: inline multi-line \`node -e\` script (${span} lines) must be extracted into scripts/`,
          );
        }
      }
    }
  }
  return errors;
}

/** 6. Verify native Claude Code & Codex plugin and marketplace manifests. */
export function checkPluginManifests(root) {
  const errors = [];
  const pkgPath = path.join(root, "package.json");
  if (!existsSync(pkgPath)) return errors;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const expectedName = pkg.name.split("/").at(-1);

  const readJson = (rel) => {
    const full = path.join(root, rel);
    if (!existsSync(full)) {
      errors.push(`missing required plugin file: ${rel}`);
      return null;
    }
    try {
      return JSON.parse(readFileSync(full, "utf8"));
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
      return null;
    }
  };

  const claudePlugin = readJson(".claude-plugin/plugin.json");
  const claudeMarket = readJson(".claude-plugin/marketplace.json");
  const CLAUDE_MCP = ".claude-plugin/mcp.json";
  const PLUGIN_ROOT_VAR = "${CLAUDE_PLUGIN_ROOT}";
  const claudeMcp = readJson(CLAUDE_MCP);
  const codexPlugin = readJson(".codex-plugin/plugin.json");
  const codexMcp = readJson(".codex-plugin/mcp.json");
  const codexMarket = readJson(".agents/plugins/marketplace.json");

  if (claudePlugin) {
    if (claudePlugin.name !== expectedName)
      errors.push(`.claude-plugin/plugin.json: name must be "${expectedName}"`);
    if (claudePlugin.version !== pkg.version)
      errors.push(`.claude-plugin/plugin.json: version must match ${pkg.version}`);
    if (typeof claudePlugin.types === "string") {
      const typesFull = path.resolve(root, claudePlugin.types);
      if (!existsSync(typesFull)) {
        errors.push(
          `.claude-plugin/plugin.json: types file "${claudePlugin.types}" does not exist`,
        );
      } else if (/^\s*export\s*\{\s*\}\s*;?/m.test(readFileSync(typesFull, "utf8"))) {
        errors.push(
          `${claudePlugin.types}: top-level \`export {}\` is rejected by claude plugin validate`,
        );
      }
    }
    if (claudePlugin.userConfig && typeof claudePlugin.userConfig === "object") {
      for (const [key, cfg] of Object.entries(claudePlugin.userConfig)) {
        if (
          !cfg ||
          typeof cfg !== "object" ||
          typeof cfg.type !== "string" ||
          typeof cfg.title !== "string" ||
          typeof cfg.description !== "string"
        ) {
          errors.push(
            `.claude-plugin/plugin.json: userConfig.${key} must specify string type, title, and description`,
          );
        }
      }
    }
  }
  const hooksJsonPath = path.join(root, "hooks", "hooks.json");
  if (existsSync(hooksJsonPath)) {
    const hooksManifest = readJson("hooks/hooks.json");
    if (hooksManifest) {
      if (!Array.isArray(hooksManifest.modules) || hooksManifest.modules.length === 0) {
        errors.push("hooks/hooks.json: modules must be a non-empty array");
      } else {
        for (const modRel of hooksManifest.modules) {
          if (typeof modRel !== "string") {
            errors.push("hooks/hooks.json: module entry must be a string path");
            continue;
          }
          const resolved = path.resolve(path.join(root, "hooks"), modRel);
          if (
            !resolved.startsWith(path.resolve(root, "hooks") + path.sep) ||
            !existsSync(resolved)
          ) {
            errors.push(`hooks/hooks.json: module "${modRel}" does not exist inside hooks/`);
          }
        }
      }
    }
    const modFiles = walkFiles(path.join(root, "hooks"), (_f, name) =>
      /\.(?:js|mjs|cjs|ts|tsx)$/.test(name),
    );
    const modImportPatterns = [
      /\bfrom\s+["'`]([^"'`]+)["'`]/g,
      /^\s*import\s+["'`]([^"'`]+)["'`]/g,
      /\bimport\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
      /\brequire\s*\(\s*["'`]([^"'`]+)["'`]\s*\)/g,
    ];
    const bannedPatterns = [
      {
        re: /\b(?:setTimeout|setInterval)\s*\(/,
        msg: "use $.clock.after / $.clock.every instead of setTimeout/setInterval",
      },
      {
        re: /["']classic\.[A-Za-z]+["']/,
        msg: "avoid classic.* hooks (blocked under cc-plugin-sec-default)",
      },
      {
        re: /\$\.(?:fs|process|http|env)\b/,
        msg: "mod must stay UI + MCP only (no $.fs/$.process/$.http/$.env)",
      },
    ];
    for (const file of modFiles) {
      const rel = path.relative(root, file);
      const lines = readFileSync(file, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
        for (const pat of modImportPatterns) {
          for (const m of line.matchAll(pat)) {
            if (isNodeBuiltinSpecifier(m[1])) {
              errors.push(
                `${rel}:${idx + 1}: must not import or require Node or node:* built-ins in Claude Code mod sandbox ("${m[1]}")`,
              );
            }
          }
        }
        for (const rule of bannedPatterns) {
          if (rule.re.test(line)) {
            errors.push(`${rel}:${idx + 1}: ${rule.msg}`);
          }
        }
      });
    }
  }
  if (claudeMarket) {
    const entry = claudeMarket.plugins?.[0];
    if (!entry) {
      errors.push(".claude-plugin/marketplace.json: missing plugins[0]");
    } else {
      if (entry.name !== expectedName)
        errors.push(`.claude-plugin/marketplace.json: plugins[0].name must be "${expectedName}"`);
      // main carries the next version before release.yml publishes it to npm. The plugin
      // is served from the `stable` branch, which release.yml advances only after npm
      // serves the release, with the prebuilt plugin runtime added; plugin.json at that
      // ref supplies the version.
      // (An npm source is refused by npm 12's allow-remote=none default.)
      if (Object.hasOwn(entry, "version"))
        errors.push(
          ".claude-plugin/marketplace.json: plugins[0].version must be omitted; .claude-plugin/plugin.json carries the version",
        );
      const source = entry.source;
      if (
        source?.source !== "github" ||
        typeof source.repo !== "string" ||
        source.ref !== "stable" ||
        Object.keys(source).some((key) => !["source", "repo", "ref"].includes(key))
      )
        errors.push(
          '.claude-plugin/marketplace.json: plugins[0].source must be {"source":"github","repo":"<owner>/<repo>","ref":"stable"} so installs see only published releases',
        );
    }
  }
  if (claudePlugin && claudePlugin.mcpServers !== `./${CLAUDE_MCP}`) {
    errors.push(`.claude-plugin/plugin.json: mcpServers must be "./${CLAUDE_MCP}"`);
  }
  // `${CLAUDE_PLUGIN_ROOT}` is expanded only in a plugin's own MCP file. A root
  // `.mcp.json` is also this repository's project MCP config, where the variable
  // stays literal and the server cannot start (MODULE_NOT_FOUND).
  const rootMcpPath = path.join(root, ".mcp.json");
  if (existsSync(rootMcpPath) && readFileSync(rootMcpPath, "utf8").includes(PLUGIN_ROOT_VAR)) {
    errors.push(
      `.mcp.json: ${PLUGIN_ROOT_VAR} is unset for project MCP servers; keep the plugin server in ${CLAUDE_MCP}`,
    );
  }
  if (claudeMcp) {
    const srv = claudeMcp.mcpServers?.antigravity;
    if (!srv || srv.command !== "node" || !Array.isArray(srv.args)) {
      errors.push(`${CLAUDE_MCP}: mcpServers.antigravity must launch via node`);
    } else {
      const scriptArg = srv.args.find((a) => typeof a === "string" && a.includes("launch-mcp.mjs"));
      if (!scriptArg) {
        errors.push(`${CLAUDE_MCP}: mcpServers.antigravity must reference scripts/launch-mcp.mjs`);
      } else {
        const resolved = path.resolve(
          root,
          scriptArg.replace(`${PLUGIN_ROOT_VAR}/`, "").replace(PLUGIN_ROOT_VAR, "."),
        );
        if (!existsSync(resolved)) {
          errors.push(`${CLAUDE_MCP}: launcher script missing at ${path.relative(root, resolved)}`);
        }
      }
    }
  }
  if (codexPlugin) {
    if (codexPlugin.name !== expectedName)
      errors.push(`.codex-plugin/plugin.json: name must be "${expectedName}"`);
    if (codexPlugin.version !== pkg.version)
      errors.push(`.codex-plugin/plugin.json: version must match ${pkg.version}`);
    for (const field of ["skills", "mcpServers"]) {
      const target = codexPlugin[field];
      if (typeof target !== "string" || !existsSync(path.resolve(root, target))) {
        errors.push(`.codex-plugin/plugin.json: ${field} path "${target}" does not exist`);
      }
    }
  }
  if (codexMcp) {
    const srv = codexMcp.mcpServers?.antigravity;
    if (!srv?.command || !Array.isArray(srv.args)) {
      errors.push(".codex-plugin/mcp.json: missing mcpServers.antigravity command/args");
    }
  }
  if (codexMarket) {
    const entry = codexMarket.plugins?.[0];
    if (!entry || entry.name !== expectedName) {
      errors.push(`.agents/plugins/marketplace.json: plugins[0].name must be "${expectedName}"`);
    } else if (
      typeof entry.source?.path !== "string" ||
      !existsSync(path.resolve(root, entry.source.path))
    ) {
      errors.push(".agents/plugins/marketplace.json: plugins[0].source.path does not exist");
    }
  }

  return errors;
}

/**
 * Host-specific rule files are symlinks to `AGENTS.md`, so the hosts never drift apart. A copy is
 * not equivalent: agy loads a copied `GEMINI.md` as a second rule file, but a symlink only once.
 */
export const AGENT_RULE_ALIASES = ["CLAUDE.md", "GEMINI.md"];

export function checkAgentRuleFiles(root) {
  const errors = [];
  if (!existsSync(path.join(root, "AGENTS.md")))
    return ["AGENTS.md: missing shared agent rule file"];
  for (const alias of AGENT_RULE_ALIASES) {
    const full = path.join(root, alias);
    const fix = `run \`ln -sf AGENTS.md ${alias}\` (Windows: enable git core.symlinks and re-checkout)`;
    let stat;
    try {
      stat = lstatSync(full);
    } catch {
      errors.push(`${alias}: missing; ${fix}`);
      continue;
    }
    if (!stat.isSymbolicLink()) {
      errors.push(`${alias}: must be a symlink to AGENTS.md, found a regular file; ${fix}`);
    } else if (readlinkSync(full) !== "AGENTS.md") {
      errors.push(`${alias}: must link to "AGENTS.md", links to "${readlinkSync(full)}"; ${fix}`);
    }
  }
  return errors;
}

const PREBUILT_GITATTR_PROBES = [
  "plugin-runtime/index.js",
  "plugin-runtime/THIRD_PARTY_LICENSES.txt",
  "plugin-runtime/manifest.json",
  "plugin-runtime/nested/file.js",
];

function gitAttrPatternToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[++i];
      out += /[.+^${}()|[\]\\*?/]/.test(next) ? `\\${next}` : next;
    } else if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (ch === "[") {
      const cls = parseGitCharClass(pattern, i);
      if (cls) {
        out += cls.regex;
        i = cls.end;
      } else {
        out += "\\[";
      }
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

function parseGitCharClass(pattern, start) {
  let i = start + 1;
  if (i >= pattern.length) return null;
  let body = "";
  if (pattern[i] === "!" || pattern[i] === "^") {
    body += "^";
    i++;
  }
  const firstPos = i;
  for (; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "]" && i > firstPos) {
      const regex = `(?!/)[${body}]`;
      try {
        new RegExp(regex);
        return { regex, end: i };
      } catch {
        return null;
      }
    }
    if (c === "\\" && i + 1 < pattern.length) {
      const esc = pattern[++i];
      body += /[\\\]\[^-]/.test(esc) ? `\\${esc}` : esc;
    } else if (c === "]" || c === "[" || c === "\\") {
      body += `\\${c}`;
    } else {
      body += c;
    }
  }
  return null;
}

function expandGitAttrs(attrs, macros, seen = new Set()) {
  const out = [];
  for (const attr of attrs) {
    if (
      !attr.startsWith("-") &&
      !attr.startsWith("!") &&
      !attr.includes("=") &&
      macros.has(attr) &&
      !seen.has(attr)
    ) {
      const nextSeen = new Set(seen);
      nextSeen.add(attr);
      out.push(...expandGitAttrs(macros.get(attr), macros, nextSeen));
    } else {
      out.push(attr);
    }
  }
  return out;
}

function gitAttrPatternMatches(rawPattern, relPath) {
  if (!rawPattern || rawPattern.startsWith("!")) return false;
  const anchored = rawPattern.startsWith("/");
  const pattern = anchored ? rawPattern.slice(1) : rawPattern;
  if (!pattern) return false;
  const target = anchored || pattern.includes("/") ? relPath : path.posix.basename(relPath);
  return gitAttrPatternToRegExp(pattern).test(target);
}

/**
 * 8. Verify root `.gitattributes` disables Git text/EOL conversion for `plugin-runtime/**`.
 * Without `-text`, Windows `core.autocrlf=true` or `core.eol=crlf` rewrites LF to CRLF on
 * checkout and breaks the launcher's byte-exact sha256 verification (`PREBUILT_SHA`).
 */
export function checkGitAttributes(root) {
  const file = path.join(root, ".gitattributes");
  if (!existsSync(file)) {
    return [".gitattributes: missing; add `plugin-runtime/** -text` to keep prebuilt bytes exact"];
  }
  const entries = [];
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 2) continue;
    if (tokens[0].startsWith("[attr]")) {
      const name = tokens[0].slice("[attr]".length);
      if (name) entries.push({ kind: "macro", name, attrs: tokens.slice(1) });
      continue;
    }
    entries.push({ kind: "rule", pattern: tokens[0], attrs: tokens.slice(1) });
  }
  const errors = [];
  for (const probe of PREBUILT_GITATTR_PROBES) {
    const macros = new Map([["binary", ["-diff", "-merge", "-text"]]]);
    let textState = "unspecified";
    for (const entry of entries) {
      if (entry.kind === "macro") {
        macros.set(entry.name, entry.attrs);
        continue;
      }
      if (!gitAttrPatternMatches(entry.pattern, probe)) continue;
      for (const attr of expandGitAttrs(entry.attrs, macros)) {
        if (attr === "-text") textState = "unset";
        else if (attr === "!text") textState = "unspecified";
        else if (attr === "text" || attr.startsWith("text=")) textState = "set";
        else if (attr.startsWith("eol=") && textState !== "unset") textState = "set";
      }
    }
    if (textState !== "unset") {
      errors.push(
        `.gitattributes: "${probe}" does not resolve to -text (got ${textState}); ensure \`plugin-runtime/** -text\` is not overridden`,
      );
    }
  }
  return errors;
}

export function runAllGuards(root = REPO_ROOT) {
  return [
    ...checkMarkdownLinks(root),
    ...checkConfigEnvParity(root),
    ...checkServerJsonConfigParity(root),
    ...checkVersionPins(root),
    ...checkNoBlockingStdinRead(root),
    ...checkWorkflows(root),
    ...checkPluginManifests(root),
    ...checkAgentRuleFiles(root),
    ...checkGitAttributes(root),
  ];
}

if (isMain(import.meta.url)) {
  const errors = runAllGuards(REPO_ROOT);
  if (errors.length > 0) {
    for (const err of errors) console.error(`guard failed: ${err}`);
    process.exit(1);
  }
  console.log(
    "Repository cleanup guards passed (links, env parity, pins, stdin, workflows, plugins, agent rules, gitattributes).",
  );
}
