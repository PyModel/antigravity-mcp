/**
 * Pure parsing and formatting helpers for Antigravity MCP tool outputs.
 *
 * Security boundary: telemetry comes only from lines carrying the verified
 * per-call nonce (`[antigravity-mcp <12-hex>]`) before the `--- agy ...
 * begins` fence. Model output below the fence is never parsed for telemetry;
 * it is shown only through `neutralizeOutput`, bounded and with control
 * sequences and credential-shaped strings removed.
 *
 * No `claude-code` import: Vitest loads this file directly for the
 * server/mod contract tests.
 */

export const PLUGIN_NAME = "antigravity-mcp";
export const PANE_ID = "antigravity-mcp";
export const MOD_SCHEMA_VERSION = 1;

/** Tools that start agy work: each call is a task the monitor tracks. */
export const TASK_TOOLS = new Set([
  "delegate",
  "delegate_many",
  "analyze_files",
  "deep_search",
  "web_lookup",
  "adversarial_review",
  "follow_up",
]);

export const AGY_TOOL_NAMES = [
  ...TASK_TOOLS,
  "set_model",
  "agy_status",
  "get_run",
  "list_runs",
  "cancel_run",
  "steer_run",
];

/**
 * Matches plugin-bundled (`mcp__plugin_antigravity-mcp_antigravity__*`) and
 * standalone (`mcp__antigravity__*`) names of the 13 Antigravity tools only.
 */
export const AGY_TOOL_RE =
  /^mcp__(?:plugin_antigravity[-_]mcp_)?antigravity__(delegate|delegate_many|analyze_files|deep_search|web_lookup|adversarial_review|follow_up|set_model|agy_status|get_run|list_runs|cancel_run|steer_run)$/;

// CSI, OSC (BEL or ST terminated), DCS/SOS/PM/APC strings, and lone ESC pairs.
//
// These patterns match control characters on purpose: everything the monitor
// shows from agy is untrusted model output, so escape sequences, C1 codes and
// ASCII controls are stripped before anything is drawn. The sources are built
// as strings so no control character sits inside a regular expression literal,
// while the compiled pattern stays byte-identical to the documented one.
const ESCAPE_SEQ_SOURCE =
  "\\x1b\\[[0-?]*[ -/]*[@-~]" +
  "|\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)?" +
  "|\\x1b[PX^_][^\\x1b]*(?:\\x1b\\\\)?" +
  "|\\x1b[@-Z\\\\-_]";
const ESCAPE_SEQ_RE = new RegExp(ESCAPE_SEQ_SOURCE, "g");
const C1_RE = new RegExp("[\\u0080-\\u009f]", "g");
// Bidi overrides/isolates and zero-width joiners that can reorder or hide text.
const BIDI_RE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const LINE_CONTROL_RE = new RegExp("[\\x00-\\x08\\x0b-\\x1f\\x7f]", "g");
const ALL_CONTROL_RE = new RegExp("[\\x00-\\x1f\\x7f]", "g");
const OPENING_NONCE_RE = /^\[antigravity-mcp ([0-9a-f]{12})\] (.*)$/;
// `changed files (2):`, or with the server's notes: `changed files (2, list truncated; scan note: …):`.
const CHANGED_HEAD_RE = /^changed files \((\d+)(?:, (.*))?\):$/;

/**
 * Parses one changed-file line (`  M path [gitignored] (annotation)`),
 * stripping one balanced trailing parenthesized annotation so both paths and
 * annotations containing parentheses parse cleanly.
 */
function parseChangedFileLine(body) {
  if (!body.endsWith(")")) return changedFile(body);
  let depth = 0;
  let annotStart = -1;
  for (let i = body.length - 1; i >= 0; i -= 1) {
    const ch = body[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      depth -= 1;
      if (depth === 0) {
        annotStart = i;
        break;
      }
    }
  }
  if (annotStart <= 0 || body[annotStart - 1] !== " ") return null;
  return changedFile(body.slice(0, annotStart - 1));
}

function changedFile(head) {
  const m = /^\s+([AMRDT]) (.+?)( \[gitignored\])?$/.exec(head);
  if (!m) return null;
  return {
    code: m[1],
    path: sanitizeText(m[2], 240),
    ...(m[3] ? { gitignored: true } : {}),
  };
}

/** Splits a comma-separated list while ignoring commas inside parentheses. */
function splitTopCommas(raw) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(raw.slice(start));
  return parts;
}

/** Credential shapes redacted from any text the monitor shows. */
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:sk|rk|pk)-(?:ant-|proj-|live_|test_)?[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(password|passwd|secret|token|api[_-]?key)(\s*[=:]\s*)("[^"]{4,}"|'[^']{4,}'|[^\s"',;]{4,})/gi,
];

export function redactSecrets(text) {
  if (typeof text !== "string" || !text) return "";
  let out = text;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (_match, p1, p2) => {
      if (typeof p1 === "string" && typeof p2 === "string") return `${p1}${p2}[redacted]`;
      if (typeof p1 === "string" && /^(bearer|basic)$/i.test(p1)) return `${p1} [redacted]`;
      return "[redacted]";
    });
  }
  return out;
}

export function parseAgyToolName(fullName) {
  if (typeof fullName !== "string") return null;
  const match = AGY_TOOL_RE.exec(fullName);
  if (!match) return null;
  const tool = match[1];
  const isPlugin = fullName.startsWith("mcp__plugin_");
  return {
    tool,
    server: isPlugin ? "plugin:antigravity-mcp:antigravity" : "antigravity",
  };
}

/** One display line: escapes and controls removed, whitespace folded, ASCII cut mark. */
export function sanitizeText(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  const clean = redactSecrets(
    value
      .replace(ESCAPE_SEQ_RE, "")
      .replace(C1_RE, "")
      .replace(BIDI_RE, "")
      .replace(ALL_CONTROL_RE, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
  return cut(clean, maxLen);
}

// Terminal cells per grapheme cluster: combining marks take none; East Asian
// wide/fullwidth characters and presentation emoji (including ZWJ sequences) take two.
const GRAPHEME_SEG =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
const ZERO_WIDTH_CLUSTER_RE = /^[\p{Mn}\p{Me}\u200d]+$/u;
const VARIATION_SELECTOR_RE = /^[\ufe00-\ufe0f]+$/u;
const EMOJI_WIDE_RE = /\ufe0f|[\u{1f000}-\u{1ffff}]/u;
const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const WIDE_RE =
  /^[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{1f300}-\u{1f64f}\u{1f680}-\u{1f6ff}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]$/u;

export function graphemesOf(text) {
  const s = String(text ?? "");
  if (!GRAPHEME_SEG) return [...s];
  const out = [];
  for (const { segment } of GRAPHEME_SEG.segment(s)) out.push(segment);
  return out;
}

export function cellWidth(cluster) {
  if (!cluster) return 0;
  if (ZERO_WIDTH_CLUSTER_RE.test(cluster) || VARIATION_SELECTOR_RE.test(cluster)) return 0;
  if (PICTOGRAPHIC_RE.test(cluster) && EMOJI_WIDE_RE.test(cluster)) return 2;
  const first = [...cluster][0];
  return WIDE_RE.test(first) ? 2 : 1;
}

/** Display width of a string in terminal cells. */
export function displayWidth(text) {
  let w = 0;
  for (const g of graphemesOf(text)) w += cellWidth(g);
  return w;
}

function takeCells(text, cells) {
  if (cells <= 0) return "";
  let out = "";
  let w = 0;
  for (const g of graphemesOf(text)) {
    const cw = cellWidth(g);
    if (w + cw > cells) break;
    out += g;
    w += cw;
  }
  return out;
}

/**
 * Splits `text` at a grapheme boundary into `[head, rest]` where `head` fits in
 * `maxCols` terminal cells (always advancing by at least one grapheme cluster
 * so wrapping never stalls or splits a UTF-16 surrogate pair).
 */
export function splitCellChunk(text, maxCols) {
  const clusters = graphemesOf(text);
  if (clusters.length === 0) return ["", ""];
  const limit = typeof maxCols === "number" && Number.isFinite(maxCols) ? Math.floor(maxCols) : 1;
  let w = 0;
  let count = 0;
  for (const g of clusters) {
    const cw = cellWidth(g);
    if (count > 0 && w + cw > limit) break;
    if (count === 0 && cw > limit) {
      count = 1;
      break;
    }
    w += cw;
    count += 1;
  }
  if (count === 0) count = 1;
  return [clusters.slice(0, count).join(""), clusters.slice(count).join("")];
}

function cut(text, maxLen) {
  const n = typeof maxLen === "number" && Number.isFinite(maxLen) ? Math.floor(maxLen) : 80;
  if (n <= 0) return "";
  if (displayWidth(text) <= n) return text;
  if (n <= 3) return takeCells(text, n);
  return `${takeCells(text, n - 3)}...`;
}

export function truncateCols(text, maxCols) {
  return sanitizeText(typeof text === "string" ? text : String(text ?? ""), maxCols);
}

/** Cuts already-clean text to `maxCols` cells without folding its spacing. */
export function clipCols(text, maxCols) {
  return cut(typeof text === "string" ? text : String(text ?? ""), maxCols);
}

/** Keeps the end of a long path: `.../pkg/src/file.ts` within `maxCols` cells. */
export function clipStart(text, maxCols) {
  const n = typeof maxCols === "number" && Number.isFinite(maxCols) ? Math.floor(maxCols) : 80;
  if (n <= 0) return "";
  const s = sanitizeText(typeof text === "string" ? text : String(text ?? ""), 2000);
  if (displayWidth(s) <= n) return s;
  if (n <= 3) return takeCells(s, n);
  const clusters = graphemesOf(s);
  let w = 0;
  let i = clusters.length;
  while (i > 0 && w + cellWidth(clusters[i - 1]) <= n - 3) {
    i -= 1;
    w += cellWidth(clusters[i]);
  }
  return `...${clusters.slice(i).join("")}`;
}

/** Pads or cuts to exactly `width` cells. */
export function fitCols(text, width) {
  const s = truncateCols(text, width);
  const w = displayWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

/**
 * Model output for the output view: escape sequences, C1 and bidi controls
 * removed, credential shapes redacted, tabs expanded, and only the last
 * `maxLines` lines (each cut to `maxLineCols`) kept from at most `maxChars`.
 */
export function neutralizeOutput(raw, opts = {}) {
  const maxChars = opts.maxChars ?? 16_000;
  const maxLines = opts.maxLines ?? 200;
  const maxLineCols = opts.maxLineCols ?? 400;
  if (typeof raw !== "string" || !raw) return { lines: [], cutLines: 0, cutChars: 0 };
  // Redact before taking the tail so credentials crossing the maxChars boundary
  // never lose their prefix and leak their secret suffix.
  const fullClean = redactSecrets(
    raw
      .replace(/\r\n?/g, "\n")
      .replace(ESCAPE_SEQ_RE, "")
      .replace(C1_RE, "")
      .replace(BIDI_RE, "")
      .replace(/\t/g, "  ")
      .replace(LINE_CONTROL_RE, " "),
  );
  let start = Math.max(0, fullClean.length - maxChars);
  if (start > 0) {
    // Keep the newest complete graphemes within the UTF-16 storage budget.
    const cluster = GRAPHEME_SEG?.segment(fullClean).containing(start);
    if (cluster && cluster.index < start) start = cluster.index + cluster.segment.length;
    else if (!cluster && /[\uDC00-\uDFFF]/.test(fullClean.charAt(start))) start += 1;
  }
  const tail = fullClean.slice(start);
  const all = tail.split("\n");
  let clippedRows = 0;
  const kept = all.slice(-maxLines).map((l) => {
    const line = l.trimEnd();
    const clipped = cut(line, maxLineCols);
    if (clipped !== line) clippedRows += 1;
    return clipped;
  });
  return {
    lines: kept,
    cutLines: all.length - kept.length,
    cutChars: fullClean.length - tail.length,
    ...(clippedRows ? { clippedRows } : {}),
  };
}

export function formatTokens(count) {
  const n = typeof count === "number" && Number.isFinite(count) ? Math.max(0, count) : 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

/** Token count, or `tokens not reported` when the count is unknown (never a false 0). */
export function formatTokensOrUnknown(count, known = true) {
  if (!known || typeof count !== "number" || !Number.isFinite(count)) return "tokens not reported";
  return `${formatTokens(count)} tok`;
}

export function formatElapsed(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return mm > 0 ? `${h}h${mm}m` : `${h}h`;
}

/** `HH:MM:SS` in local time for event stamps. */
export function formatClock(epochMs) {
  const d = new Date(Number(epochMs) || 0);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * Extracts text from any Claude Code MCP result representation (`string`,
 * `{ text }`, `McpContentBlock[]`, or `{ content: McpContentBlock[] }`).
 */
export function extractTextFromResult(raw) {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return "";
  if (typeof raw.text === "string" && raw.text.length > 0) return raw.text;
  let blocks = null;
  if (Array.isArray(raw)) blocks = raw;
  else if (Array.isArray(raw.content)) blocks = raw.content;
  if (!blocks) return "";
  const parts = [];
  for (const block of blocks) {
    if (block && typeof block === "object" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function isStatusShape(v) {
  return Boolean(
    v &&
    typeof v === "object" &&
    !Array.isArray(v) &&
    v.schemaVersion === MOD_SCHEMA_VERSION &&
    (v.detail === "live" || v.detail === "full"),
  );
}

/** Candidate JSON objects in an MCP tool result (structuredContent or whole JSON text blocks). */
export function structuredCandidates(raw) {
  if (!raw || typeof raw !== "object") return [];
  const out = [];
  if (raw.structuredContent && typeof raw.structuredContent === "object") {
    out.push(raw.structuredContent);
  }
  if (raw.result && typeof raw.result === "object" && raw.result.structuredContent) {
    out.push(raw.result.structuredContent);
  }
  const blocks = Array.isArray(raw.content) ? raw.content : [];
  for (const block of blocks) {
    const text = block && block.type === "text" && typeof block.text === "string" ? block.text : "";
    if (!text.trimStart().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.push(parsed);
    } catch {
      continue;
    }
  }
  return out;
}

/** Claude may serialize the structured reply instead of preserving the text block. */
export function runRecordOf(raw) {
  const direct = raw?.text || extractTextFromResult(raw?.result ?? raw);
  const serialized = typeof direct === "string" && direct.trimStart().startsWith("{");
  const record = structuredCandidates(
    serialized
      ? {
          structuredContent: raw?.structuredContent ?? raw?.result?.structuredContent,
          content: [{ type: "text", text: direct }],
        }
      : raw,
  ).find((c) => typeof c.record_text === "string");
  const text = record?.record_text ?? direct;
  const header = parseNonceHeader(text);
  // An error reply starts with its message, so it has no header to compare.
  if (record && header && record.run_id !== undefined && record.run_id !== header.runId) {
    return { text: "Run record identity mismatch", header: null };
  }
  if (serialized && !record) return { text: "No run record in structured reply", header: null };
  return { text, header };
}

/**
 * The structured status, validated with one shape check across all host shapes:
 * `structuredContent` where the host passes it, or a whole JSON text block
 * (Claude Code 2.1.339's `$.mcp.call` drops `structuredContent` and replaces
 * `content` with its serialized JSON as the sole text block).
 */
export function extractStructuredContent(raw) {
  for (const candidate of structuredCandidates(raw)) {
    if (isStatusShape(candidate)) return candidate;
  }
  return null;
}

/** Neutral diagnostic when `agy_status` answered in an unrecognised format or schema version. */
export function describeUnrecognizedStatus(raw) {
  for (const candidate of structuredCandidates(raw)) {
    if (typeof candidate.schemaVersion === "number") {
      const srvVer =
        typeof candidate.server?.version === "string"
          ? ` ${sanitizeText(candidate.server.version, 24)}`
          : "";
      return `status format not recognised (mod schema ${MOD_SCHEMA_VERSION}, server${srvVer} schema ${candidate.schemaVersion})`;
    }
  }
  return `status format not recognised (mod schema ${MOD_SCHEMA_VERSION}, server unknown)`;
}

/**
 * The first line of a task tool's input, for the task list. Kept in session
 * memory only (`$.state`), never in `$.store`.
 */
export function taskLabelFromInput(tool, input) {
  const e = input && typeof input === "object" ? input : {};
  const pick = (v) => (typeof v === "string" && v.trim() ? v : null);
  const first =
    pick(e.prompt) ??
    pick(e.prompt_file) ??
    pick(e.question) ??
    pick(e.query) ??
    pick(e.focus) ??
    (pick(e.resume_run_id) ? `resume ${e.resume_run_id}` : null) ??
    (Array.isArray(e.resume_run_ids) && e.resume_run_ids.length
      ? `resume ${e.resume_run_ids.length} run(s)`
      : null) ??
    (pick(e.resume_state) ? `resume ${e.resume_state}` : null) ??
    (Array.isArray(e.tasks) && pick(e.tasks[0])
      ? `${e.tasks.length} tasks: ${e.tasks[0]}`
      : null) ??
    (Array.isArray(e.files) && e.files.length ? `files: ${e.files.join(", ")}` : null) ??
    pick(e.content);
  return first ? sanitizeText(first.split(/\r?\n/)[0], 200) : sanitizeText(tool, 40);
}

/** The short name a caller gave the run at dispatch (`title`), or null. */
export function taskTitleFromInput(input) {
  const e = input && typeof input === "object" ? input : {};
  const raw = typeof e.title === "string" ? e.title.trim() : "";
  return raw ? sanitizeText(raw, 80) : null;
}

/**
 * The captured prompt a caller sent, for Details. Whitespace folded to one
 * line and secrets redacted; bounded so a huge brief cannot bloat state.
 * Empty when the call carried no prompt text the mod could read.
 */
export function taskPromptFromInput(input) {
  const e = input && typeof input === "object" ? input : {};
  const pick = (v) => (typeof v === "string" && v.trim() ? v : null);
  const first =
    pick(e.prompt) ??
    pick(e.question) ??
    pick(e.query) ??
    pick(e.focus) ??
    (Array.isArray(e.tasks) && e.tasks.length ? e.tasks.join(" | ") : null) ??
    pick(e.content) ??
    pick(e.prompt_file);
  if (!first) return { prompt: "", promptTruncated: false };
  const clean = sanitizeText(first, 100_000);
  const promptTruncated = displayWidth(clean) > 2000;
  return { prompt: promptTruncated ? clipCols(clean, 2000) : clean, promptTruncated };
}

function parseMetaSegments(body, parsed) {
  for (const part of body.split(" | ")) {
    const seg = part.trim();
    if (/^(deadline|last step|steps): [0-9]+$/.test(seg)) {
      const value = Number(seg.split(": ")[1]);
      if (Number.isSafeInteger(value))
        parsed[seg.startsWith("deadline") ? "deadline" : "lastStep"] = value;
    } else if (seg.startsWith("steering: ")) {
      parsed.steering = sanitizeText(seg.slice("steering: ".length), 400);
    } else if (seg === "resumed: yes" || seg === "resumed: no") {
      parsed.resumed = seg === "resumed: yes";
    } else if (seg.startsWith("requested session: ")) {
      parsed.requestedSession = sanitizeText(seg.slice("requested session: ".length), 160);
    } else if (seg.startsWith("requested model: ")) {
      parsed.requestedModel = sanitizeText(seg.slice("requested model: ".length), 80);
    } else if (seg.startsWith("effort: ")) {
      parsed.effort = sanitizeText(seg.slice("effort: ".length), 32);
    } else if (seg.startsWith("model: ")) {
      parsed.model = sanitizeText(seg.slice("model: ".length), 80);
    } else if (seg.startsWith("run: ")) {
      const id = seg.slice("run: ".length).split(" ")[0];
      if (/^[A-Za-z0-9._:-]{1,80}$/.test(id)) parsed.runId = id;
    } else if (seg.startsWith("state: ")) {
      const st = seg.slice("state: ".length).trim();
      if (/^[a-z_]{3,20}$/.test(st)) parsed.runState = st;
    } else if (seg.startsWith("title: ")) {
      parsed.title = sanitizeText(seg.slice("title: ".length), 80);
    } else if (seg.startsWith("tool: ")) {
      parsed.runTool = sanitizeText(seg.slice("tool: ".length), 40);
    } else if (seg.startsWith("cwd: ")) {
      parsed.cwd = sanitizeText(seg.slice("cwd: ".length), 400);
    } else if (seg === "warm session") {
      parsed.warm = true;
    } else if (seg.startsWith("read-only: enforced")) {
      parsed.readOnly = { enforced: true };
    } else if (seg.startsWith("read-only: watched")) {
      const reasonMatch = /\(([^)]+)\)$/.exec(seg);
      parsed.readOnly = {
        enforced: false,
        ...(reasonMatch ? { reason: sanitizeText(reasonMatch[1], 80) } : {}),
      };
    } else if (seg.startsWith("session: ")) {
      const id = seg.slice("session: ".length).split(" ")[0];
      if (id) parsed.sessionId = sanitizeText(id, 80);
    } else if (/^turns: [0-9]+$/.test(seg)) {
      const turns = Number(seg.slice("turns: ".length));
      if (Number.isSafeInteger(turns)) parsed.numTurns = turns;
    } else if (seg.startsWith("tokens: ")) {
      const n = Number(seg.slice("tokens: ".length).replace(/ \(live\)$/, ""));
      if (Number.isFinite(n)) parsed.tokens = n;
    } else if (seg.startsWith("complete usage unavailable") || seg === "incomplete usage") {
      parsed.usageIncomplete = true;
    } else if (seg.startsWith("redacted ")) {
      const m = /^redacted (\d+)/.exec(seg);
      if (m) parsed.redactions = Number(m[1]);
    } else if (seg.startsWith("truncated from ")) {
      const m = /^truncated from (\d+)/.exec(seg);
      if (m) parsed.truncatedFrom = Number(m[1]);
    } else if (seg.startsWith("failover: ")) {
      parsed.failover = sanitizeText(seg.slice("failover: ".length), 140);
    } else if (seg.startsWith("note: ")) {
      parsed.note = sanitizeText(seg.slice("note: ".length), 140);
    } else if (seg.startsWith("finished reason: ")) {
      parsed.finishedReason = sanitizeText(seg.slice("finished reason: ".length), 60);
    } else if (seg.startsWith("write-scope: ")) {
      parsed.writeScope = sanitizeText(seg.slice("write-scope: ".length), 120);
    } else if (seg.startsWith("queue position: #")) {
      const n = Number(seg.slice("queue position: #".length));
      if (Number.isFinite(n)) parsed.queuePosition = n;
    } else if (seg.startsWith("deduplicated")) {
      parsed.deduplicated = true;
    }
  }
}

/**
 * Parses only the nonce-verified header lines emitted by antigravity-mcp
 * before `--- agy ... begins`. Null when no opening nonce line is present.
 *
 * Reads the delegation header (`model: ... | run: ...`), the detached and
 * `get_run` header (`run: ... | state: ...`), warnings, `error:` and the
 * changed-files block.
 */
export function parseNonceHeader(rawText) {
  if (typeof rawText !== "string" || !rawText) return null;
  const lines = rawText.split(/\r?\n/);
  const first = OPENING_NONCE_RE.exec(lines[0] ?? "");
  if (!first) return null;

  const nonce = first[1];
  const prefix = `[antigravity-mcp ${nonce}] `;
  const parsed = {
    nonce,
    warm: false,
    usageIncomplete: false,
    deniedActions: 0,
    deniedNames: [],
    redactions: 0,
    timedOut: false,
  };
  let inFiles = false;

  for (const line of lines) {
    if (!line.startsWith(prefix)) break; // Any unprefixed line ends the trusted block.
    const body = line.slice(prefix.length);
    if (body.startsWith("--- agy ") || body.startsWith("leg: ")) break;

    if (inFiles) {
      const fm = parseChangedFileLine(body);
      if (fm) {
        if (parsed.files.list.length < 200) {
          parsed.files.list.push(fm);
        }
        continue;
      }
      if (/^\s+… and \d+ more/.test(body)) {
        parsed.files.truncated = true;
        continue;
      }
      if (/^\s{2,}\S/.test(body)) continue;
      inFiles = false;
    }

    const headMatch = CHANGED_HEAD_RE.exec(body);
    if (headMatch) {
      const notes = headMatch[2] ?? "";
      parsed.files = {
        total: Number(headMatch[1]),
        truncated: notes.includes("list truncated"),
        ...(notes.includes("scan note: ")
          ? {
              reason: sanitizeText(
                notes.slice(notes.indexOf("scan note: ") + "scan note: ".length),
                200,
              ),
            }
          : {}),
        list: [],
      };
      inFiles = true;
      continue;
    }
    if (body.startsWith("changed files: none")) {
      const reason = /^changed files: none observed \((.+)\)$/.exec(body);
      parsed.files = {
        total: 0,
        truncated: false,
        list: [],
        ...(reason ? { reason: sanitizeText(reason[1], 120) } : {}),
      };
      continue;
    }
    if (body.startsWith("WRITE SCOPE VIOLATION")) {
      parsed.scopeViolation = true;
      continue;
    }
    const fanoutMatch = /^fan-out:\s*(\d+)\s+of\s+(\d+)\s+legs answered/.exec(body);
    if (fanoutMatch) {
      parsed.fanout = { answered: Number(fanoutMatch[1]), total: Number(fanoutMatch[2]) };
      continue;
    }
    if (body.startsWith("MAXIMUM RUNTIME EXCEEDED")) {
      parsed.timedOut = true;
      continue;
    }
    if (body.startsWith("READ-ONLY VIOLATION") || body.startsWith("WORKING TREE CHANGED")) {
      parsed.wroteInReadOnlyMode = true;
      continue;
    }
    if (
      /^(STEERING NOT APPLIED|STEERING UNCONFIRMED|SESSION NOT RESUMED —|OUTPUT FILE NOT WRITTEN)/.test(
        body,
      )
    ) {
      if (body.startsWith("SESSION NOT RESUMED")) parsed.resumed = false;
      parsed.warning = sanitizeText([parsed.warning, body].filter(Boolean).join(" · "), 800);
      continue;
    }
    const recovery = /^(next|retry|resumable|route|note|WARNING|SESSION NOT RESUMED): (.+)$/.exec(
      body,
    );
    if (recovery) {
      const [, kind, text] = recovery;
      if (kind === "SESSION NOT RESUMED") parsed.resumed = false;
      if (kind === "WARNING" || kind === "SESSION NOT RESUMED") {
        parsed.warning = sanitizeText([parsed.warning, text].filter(Boolean).join(" · "), 800);
      } else {
        parsed[kind] = sanitizeText(text, 480);
      }
      continue;
    }
    if (body.startsWith("error: ")) {
      parsed.error = sanitizeText(body.slice("error: ".length), 200);
      continue;
    }
    const deniedMatch =
      /^agy answered but (\d+) tool action\(s\) were auto-denied \((.+?)\)(?: —|$)/.exec(body);
    if (deniedMatch) {
      parsed.deniedActions = Number(deniedMatch[1]);
      parsed.deniedNames = splitTopCommas(deniedMatch[2])
        .map((s) => sanitizeText(s, 60))
        .filter(Boolean);
      continue;
    }
    if (
      /^(model|run|requested session|requested model|effort|resumed|steering|deadline|last step|steps): /.test(
        body,
      )
    ) {
      parseMetaSegments(body, parsed);
    }
  }
  return parsed;
}

/**
 * The untrusted body between the nonce-verified `--- agy ... begins` and
 * `--- agy output ends` fences, or null when the text carries no fence.
 */
export function extractFencedOutput(rawText, nonce) {
  if (typeof rawText !== "string" || !nonce) return null;
  const prefix = `[antigravity-mcp ${nonce}] --- agy `;
  const lines = rawText.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith(prefix) && l.includes(" begins"));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = lines.length - 1; i > start; i--) {
    if (
      lines[i] === `[antigravity-mcp ${nonce}] --- agy output ends ---` ||
      lines[i] === `[antigravity-mcp ${nonce}] --- agy partial output ends ---`
    ) {
      end = i;
      break;
    }
  }
  return {
    partial: lines[start].includes("partial output"),
    text: lines.slice(start + 1, end).join("\n"),
  };
}
