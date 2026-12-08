/**
 * Pure parsing and formatting helpers for Antigravity MCP tool outputs.
 *
 * Security boundary: only parses metadata lines carrying the verified opening
 * per-call nonce (`[antigravity-mcp <12-hex>]`) strictly *before* the
 * `--- agy output begins` fence. Untrusted model output below the fence is
 * never scanned or interpreted as telemetry.
 */

export const PLUGIN_NAME = "antigravity-mcp";
export const PANE_ID = "antigravity-mcp";

export const AGY_TOOL_NAMES = [
  "delegate",
  "delegate_many",
  "analyze_files",
  "deep_search",
  "web_lookup",
  "adversarial_review",
  "follow_up",
  "set_model",
  "agy_status",
];

/**
 * Matches both plugin-bundled (`mcp__plugin_antigravity-mcp_antigravity__*`)
 * and standalone (`mcp__antigravity__*`) tool names for the 9 Antigravity tools.
 * Never matches built-in tools or unrelated MCP servers.
 */
export const AGY_TOOL_RE =
  /^mcp__(?:plugin_antigravity[-_]mcp_)?antigravity__(delegate|delegate_many|analyze_files|deep_search|web_lookup|adversarial_review|follow_up|set_model|agy_status)$/;

const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
const OPENING_NONCE_RE = /^\[antigravity-mcp ([0-9a-f]{12})\] (.*)$/;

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

export function sanitizeText(value, maxLen = 200) {
  if (typeof value !== "string") return "";
  const clean = value
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1))}…`;
}

export function truncateCols(text, maxCols) {
  const clean = sanitizeText(text, 2000);
  const cols = typeof maxCols === "number" && maxCols > 0 ? Math.floor(maxCols) : 80;
  if (clean.length <= cols) return clean;
  if (cols <= 1) return clean.slice(0, cols);
  return `${clean.slice(0, cols - 1)}…`;
}

export function formatTokens(count) {
  const n = typeof count === "number" && Number.isFinite(count) ? Math.max(0, count) : 0;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatElapsed(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

/**
 * Defensively extracts text from any Claude Code MCP result representation
 * (`string`, `{ text }`, `McpContentBlock[]`, or `{ content: McpContentBlock[] }`).
 */
export function extractTextFromResult(raw) {
  if (typeof raw === "string") return raw;
  if (!raw || typeof raw !== "object") return "";
  if (typeof raw.text === "string" && raw.text.length > 0) return raw.text;
  const blocks = Array.isArray(raw) ? raw : Array.isArray(raw.content) ? raw.content : null;
  if (!blocks) return "";
  const parts = [];
  for (const block of blocks) {
    if (block && typeof block === "object" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Extracts `structuredContent` when present on an MCP result object.
 */
export function extractStructuredContent(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.structuredContent && typeof raw.structuredContent === "object") {
    return raw.structuredContent;
  }
  if (raw.result && typeof raw.result === "object" && raw.result.structuredContent) {
    return raw.result.structuredContent;
  }
  return null;
}

/**
 * Parses ONLY the nonce-verified trusted header lines emitted by antigravity-mcp
 * strictly before `--- agy output begins`. Returns null if no valid opening
 * nonce header is present.
 */
export function parseNonceHeader(rawText) {
  if (typeof rawText !== "string" || !rawText) return null;
  const lines = rawText.split("\n");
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

  for (const line of lines) {
    if (!line.startsWith(prefix)) {
      // Any unprefixed line ends the trusted header block immediately.
      break;
    }
    const body = line.slice(prefix.length);
    if (body.startsWith("--- agy output begins")) break;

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
    const deniedMatch =
      /^agy answered but (\d+) tool action\(s\) were auto-denied \(([^)]+)\)/.exec(body);
    if (deniedMatch) {
      parsed.deniedActions = Number(deniedMatch[1]);
      parsed.deniedNames = deniedMatch[2]
        .split(",")
        .map((s) => sanitizeText(s, 60))
        .filter(Boolean);
      continue;
    }

    // Parse pipe-separated primary metadata line: `model: ... | tokens: ... | session: ...`
    if (body.startsWith("model: ")) {
      for (const part of body.split(" | ")) {
        const seg = part.trim();
        if (seg.startsWith("model: ")) {
          parsed.model = sanitizeText(seg.slice("model: ".length), 80);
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
        } else if (seg.startsWith("tokens: ")) {
          const n = Number(seg.slice("tokens: ".length));
          if (Number.isFinite(n)) parsed.tokens = n;
        } else if (seg.startsWith("complete usage unavailable")) {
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
        }
      }
    }
  }
  return parsed;
}
