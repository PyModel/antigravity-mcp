import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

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

/** Decodes Git C-quoted attribute patterns (`"..."`) per `gitattributes(5)` / `unquote_c_style`. */
function parseQuotedGitPattern(line) {
  const bytes = [];
  let i = 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '"') {
      const rest = line.slice(i + 1);
      if (rest.length > 0 && !/^\s/.test(rest)) return null;
      return { pattern: Buffer.from(bytes).toString("utf8"), rest: rest.trim() };
    }
    if (ch === "\\") {
      if (i + 1 >= line.length) return null;
      const esc = line[++i];
      if (esc >= "0" && esc <= "7") {
        let oct = esc;
        while (oct.length < 3 && i + 1 < line.length && line[i + 1] >= "0" && line[i + 1] <= "7") {
          oct += line[++i];
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        const simple = {
          a: 0x07,
          b: 0x08,
          f: 0x0c,
          n: 0x0a,
          r: 0x0d,
          t: 0x09,
          v: 0x0b,
          "\\": 0x5c,
          '"': 0x22,
        };
        if (esc in simple) bytes.push(simple[esc]);
        else bytes.push(...Buffer.from(esc, "utf8"));
      }
    } else {
      bytes.push(...Buffer.from(ch, "utf8"));
    }
    i++;
  }
  return null;
}

function parseGitAttrLine(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  let pattern;
  let rest;
  if (trimmed.startsWith('"')) {
    const quoted = parseQuotedGitPattern(trimmed);
    if (!quoted || !quoted.rest) return null;
    pattern = quoted.pattern;
    rest = quoted.rest;
  } else {
    const ws = /\s+/.exec(trimmed);
    if (!ws) return null;
    pattern = trimmed.slice(0, ws.index);
    rest = trimmed.slice(ws.index + ws[0].length).trim();
    if (!rest) return null;
  }
  const attrs = rest.split(/\s+/).filter(Boolean);
  if (attrs.length === 0) return null;
  if (pattern.startsWith("[attr]")) {
    const name = pattern.slice("[attr]".length);
    return name ? { kind: "macro", name, attrs } : null;
  }
  return { kind: "rule", pattern, attrs };
}

function parseAttrToken(token) {
  if (token.startsWith("-")) return { name: token.slice(1), state: "unset" };
  if (token.startsWith("!")) return { name: token.slice(1), state: "unspecified" };
  const eq = token.indexOf("=");
  if (eq > 0) return { name: token.slice(0, eq), state: "value", value: token.slice(eq + 1) };
  return { name: token, state: "set" };
}

/**
 * Evaluates attributes right-to-left (mirroring Git `attr.c:fill_one`): the first
 * winning state seen for each attribute or macro locks it, so a later `-binary`,
 * `!binary`, or `binary=val` prevents an earlier `binary` from expanding `-text`
 * without overriding an explicit `-text` attribute.
 */
function applyAttrsReverse(attrs, macros, resolved, expanding = new Set()) {
  for (let i = attrs.length - 1; i >= 0; i--) {
    const { name, state, value } = parseAttrToken(attrs[i]);
    if (!name || resolved.has(name)) continue;
    resolved.set(name, { state, value });
    if (state === "set" && macros.has(name) && !expanding.has(name)) {
      const nextExpanding = new Set(expanding);
      nextExpanding.add(name);
      applyAttrsReverse(macros.get(name), macros, resolved, nextExpanding);
    }
  }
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
  const macros = new Map([["binary", ["-diff", "-merge", "-text"]]]);
  const rules = [];
  for (const rawLine of readFileSync(file, "utf8").split(/\r?\n/)) {
    const entry = parseGitAttrLine(rawLine);
    if (!entry) continue;
    if (entry.kind === "macro") {
      macros.set(entry.name, entry.attrs);
    } else {
      rules.push({ pattern: entry.pattern, attrs: entry.attrs, macros: new Map(macros) });
    }
  }
  const errors = [];
  for (const probe of PREBUILT_GITATTR_PROBES) {
    const resolved = new Map();
    for (let i = rules.length - 1; i >= 0; i--) {
      const rule = rules[i];
      if (!gitAttrPatternMatches(rule.pattern, probe)) continue;
      applyAttrsReverse(rule.attrs, rule.macros, resolved);
    }
    const textAttr = resolved.get("text");
    const textState = textAttr
      ? textAttr.state === "value"
        ? `set(${textAttr.value})`
        : textAttr.state
      : resolved.get("eol")?.state === "value"
        ? "set(eol)"
        : "unspecified";
    if (textAttr?.state !== "unset") {
      errors.push(
        `.gitattributes: "${probe}" does not resolve to -text (got ${textState}); ensure \`plugin-runtime/** -text\` is not overridden`,
      );
    }
  }
  return errors;
}
