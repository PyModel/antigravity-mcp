import { realpathSync } from "node:fs";
import path from "node:path";
import { InvalidRequestError } from "./failure.js";

/**
 * What may leave this machine and what may come back.
 *
 * The trust chain is file contents -> Gemini -> verbatim into the caller's
 * context window, so both ends need a gate: paths are checked before they are
 * handed to agy, and returned text is scrubbed before it is handed back.
 */

export class PathNotAllowedError extends InvalidRequestError {
  constructor(
    readonly offending: string,
    roots: string[],
  ) {
    super(
      `Path "${offending}" is outside the allowed roots.\n` +
        `Allowed: ${roots.join(", ")}\n` +
        `Set AGY_ALLOWED_ROOTS to change this.`,
    );
    this.name = "PathNotAllowedError";
  }
}

function within(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  // `..foo` is a child with an odd name; only a `..` segment climbs out.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * The path the operating system will actually reach, symlinks followed.
 *
 * `path.resolve` collapses `link/..` lexically, before any link is followed, so
 * `root/link/..` was judged to be `root` while the OS went to the link target's
 * parent. The existing part of the path is therefore resolved physically, by
 * `realpath(3)`, exactly as given; only a tail that does not exist yet — where
 * no link can be — is joined on lexically.
 */
export function canonicalWith(
  p: string,
  baseDir: string,
  pathApi: typeof path,
  realpathFn: (target: string) => string,
): string {
  const isWin = pathApi.sep === "\\";
  const normP = isWin ? p.replaceAll("/", "\\") : p;
  const resolvedBase = pathApi.resolve(baseDir);
  let absolute: string;
  if (isWin && /^\\(?!\\)/.test(normP)) {
    const drive = /^([A-Za-z]:)/.exec(resolvedBase)?.[1] ?? "";
    absolute = `${drive}${normP}`;
  } else if (pathApi.isAbsolute(normP)) {
    absolute = normP;
  } else {
    const basePrefix = resolvedBase.endsWith(pathApi.sep)
      ? resolvedBase
      : `${resolvedBase}${pathApi.sep}`;
    absolute = `${basePrefix}${normP}`;
  }
  const parts = absolute.split(pathApi.sep);
  const isUnc = isWin && parts[0] === "" && parts[1] === "";
  const minCut = isUnc ? 4 : 1;
  for (let cut = parts.length; cut >= minCut; cut--) {
    const rawHead = parts.slice(0, cut).join(pathApi.sep);
    const head =
      isWin && cut === 1 && /^[A-Za-z]:$/.test(rawHead) ? `${rawHead}\\` : rawHead || pathApi.sep;
    try {
      return pathApi.resolve(realpathFn(head), ...parts.slice(cut));
    } catch {
      // does not exist yet; try its parent
    }
  }
  return pathApi.resolve(absolute);
}

export function canonical(p: string, baseDir: string = process.cwd()): string {
  return canonicalWith(p, baseDir, path, realpathSync.native);
}

/**
 * Throws unless every path sits under one of `roots`, symlinks followed.
 * An empty `roots` means unrestricted — the default, so existing setups are unchanged.
 */
export function assertWithinRoots(paths: string[], roots: string[], baseDir?: string): void {
  if (roots.length === 0) return;
  const resolvedRoots = roots.map((r) => canonical(r));
  for (const p of paths) {
    const resolved = canonical(p, baseDir);
    if (!resolvedRoots.some((r) => within(resolved, r))) {
      throw new PathNotAllowedError(p, resolvedRoots);
    }
  }
}

/** Shapes that are secrets by construction, whatever their entropy. */
const KNOWN_SECRETS: [string, RegExp][] = [
  ["openai key", /\bsk-[A-Za-z0-9_-]{20,}\b/g],
  // Stripe and friends use an underscore, so the hyphenated `sk-` rule above
  // never matched them. Live keys are the ones worth catching.
  ["stripe key", /\b[srp]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g],
  ["gitlab token", /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}\b/g],
  ["aws access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["google api key", /\bAIza[0-9A-Za-z_-]{30,}\b/g],
  ["slack token", /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g],
  [
    "private key block",
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  ],
  // A block with no END line yet: a streamed prefix, or output cut mid-key. It
  // runs after the complete-block rule, so only unterminated blocks reach it.
  // It takes the BEGIN line plus the PEM body that follows (whole base64 lines,
  // `Proc-Type:`/`DEK-Info:` headers, blank lines) and stops at the first other
  // line, so an answer that merely names the header keeps its text.
  [
    "private key block (incomplete)",
    /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[ \t]*\r?\n(?:(?:Proc-Type|DEK-Info):[^\r\n]*|[A-Za-z0-9+/=]+(?=[ \t]*(?:\r?\n|$)))?)*[ \t]*/g,
  ],
];

/**
 * `scheme://user:secret@host`. Connection strings are how a database password
 * most often reaches a code review, and no shape rule above sees them because
 * the password itself is arbitrary text. The scheme length is bounded so long
 * hyphenated runs cannot backtrack quadratically.
 */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s/:@]+):([^\s/@]+)@/gi;

/**
 * `SECRET=<value>`, `API_KEY='<value>'`, or `"api_key": "<value>"` with a
 * long-enough value. Identifier runs are bounded so repetitive keyword streams
 * stay linear-time. A quoted value runs to its closing quote or line end, spaces
 * included: `DB_PASSWORD="correct horse battery staple"` is one secret, and an
 * escaped quote inside it does not end it, nor does a lone backslash where the
 * line or stream is cut. Only keys named for prose (PROSE_KEY,
 * e.g. `password_hint`) keep a multi-word value.
 */
const SECRET_KEYWORDS =
  "(?:SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY)";
const SECRET_KEY_NAME = `(?:[A-Za-z_][A-Za-z0-9_-]{0,47})?${SECRET_KEYWORDS}[A-Za-z0-9_-]{0,48}`;
const ASSIGNED_SECRET = new RegExp(
  `(?:(["'])(${SECRET_KEY_NAME})\\1|\\b(${SECRET_KEY_NAME}))(\\s*[:=]\\s*)(?:(")((?:[^"\\\\\\r\\n]|\\\\.){8,}\\\\?)(?="|[\\r\\n]|$)|(')((?:[^'\\\\\\r\\n]|\\\\.){8,}\\\\?)(?='|[\\r\\n]|$)|([^\\s"']{8,}))`,
  "gi",
);
/**
 * Keys whose values are sentences, not credentials: the key must end in the
 * prose word (`password_hint`). A prose word earlier in the name names the
 * secret's owner, not its kind: `TEXTBOOK_PASSWORD` and `MESSAGE_TOKEN` are secrets.
 */
const PROSE_KEY = /(?:HINT|DESCRIPTION|LABEL|PROMPT|MESSAGE|QUESTION|HELP|TEXT)S?$/i;
const ALREADY_REDACTED_MARKER = /^\[redacted(?: [a-z ]+)?\](?:["'\s,;)}\]]|$)/;

export interface Redaction {
  text: string;
  /** How many values were replaced. */
  count: number;
}

/**
 * Replaces credential-shaped strings with a marker.
 *
 * Deliberately shape-based rather than entropy-based: a 40-character hex string
 * is far more often a git SHA in a code review than a secret, and redacting
 * those would make the tool's own output useless.
 */
/**
 * Single-pass necessary-condition prefilter covering every pattern in
 * KNOWN_SECRETS, URL_CREDENTIALS, and ASSIGNED_SECRET. Clean text skips all 12
 * replacement passes in O(n) with zero allocations.
 */
const MAYBE_SECRET =
  /sk-|[srp]k_(?:live|test)_|gh[pousr]_|glpat-|npm_|AKIA|ASIA|AIza|xox[abprs]-|eyJ|PRIVATE KEY|:\/\/[^\s/:@]+:|SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API[_-]?KEY|ACCESS[_-]?KEY|PRIVATE[_-]?KEY/i;

export function redact(text: string): Redaction {
  if (!text || !MAYBE_SECRET.test(text)) return { text, count: 0 };
  let count = 0;
  let out = text;
  for (const [label, re] of KNOWN_SECRETS) {
    out = out.replace(re, () => {
      count++;
      return `[redacted ${label}]`;
    });
  }
  out = out.replace(URL_CREDENTIALS, (match, scheme: string, user: string, pass: string) => {
    // Already redacted on an earlier pass: keep the count idempotent (EGR-2).
    if (pass === "[redacted]") return match;
    count++;
    return `${scheme}${user}:[redacted]@`;
  });
  out = out.replace(
    ASSIGNED_SECRET,
    (
      match,
      kq: string | undefined,
      qkey: string | undefined,
      ukey: string | undefined,
      sep: string,
      dq: string | undefined,
      dval: string | undefined,
      sq: string | undefined,
      sval: string | undefined,
      uval: string | undefined,
      offset: number,
      full: string,
    ) => {
      const val = (dval ?? sval ?? uval)!;
      if (/\s/.test(val) && PROSE_KEY.test(qkey ?? ukey ?? "")) return match;
      if (val.startsWith("[redacted")) {
        const rest = full.slice(offset + match.length - val.length);
        if (ALREADY_REDACTED_MARKER.test(rest)) return match;
      }
      const keyPart = kq ? `${kq}${qkey!}${kq}` : ukey!;
      const vq = dq ?? sq ?? "";
      count++;
      return `${keyPart}${sep}${vq}[redacted]`;
    },
  );
  return { text: out, count };
}

/**
 * Redacts every string key and value anywhere in a JSON-shaped value.
 *
 * `structuredContent` is model output too, and it is the one return path a
 * caller parses rather than reads, so leaving it unscrubbed put secrets
 * straight into machine-consumed fields.
 */
export function redactDeep(value: unknown): { value: unknown; count: number } {
  let count = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = redact(v);
      count += r.count;
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      const entries = Object.entries(v as Record<string, unknown>).map(([key, x]) => {
        const safe = redact(key);
        count += safe.count;
        return { original: key, key: safe.text, value: walk(x) };
      });
      const frequencies = new Map<string, number>();
      for (const { key } of entries) frequencies.set(key, (frequencies.get(key) ?? 0) + 1);
      const reserved = new Set(entries.map(({ key }) => key));
      let collision = 0;
      return Object.fromEntries(
        entries.map(({ original, key, value }) => {
          // Two secret-shaped keys may redact to the same marker. Preserve all
          // fields and leave an unrelated, already-safe key at its original name.
          if (key !== original && frequencies.get(key)! > 1) {
            let unique: string;
            do {
              unique = `${key} [redacted field ${++collision}]`;
            } while (reserved.has(unique));
            reserved.add(unique);
            return [unique, value];
          }
          return [key, value];
        }),
      );
    }
    return v;
  };
  const out = walk(value);
  return { value: out, count };
}
