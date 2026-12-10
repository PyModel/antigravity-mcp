/**
 * Shared drawing vocabulary for the monitor: the words and colors every
 * surface pairs, and the few text helpers the views need.
 *
 * Theme keys only (`success`, `error`, `warning`, `subtle`, `suggestion`,
 * `ide`), never raw colors, so light, dark and custom themes stay readable.
 * Every color sits next to a word, so nothing depends on color alone.
 */
import {
  clipCols,
  displayWidth,
  formatElapsed,
  formatTokens,
  sanitizeText,
  truncateCols,
} from "../parser.js";
import { ACTIVE_STATES, PROBLEM_STATES, elapsedOf, lookOf } from "../store.js";

export function shortRunId(id) {
  if (typeof id !== "string") return "--";
  const m = /_([0-9a-f]{8})$/.exec(id);
  return m ? m[1].slice(0, 6) : sanitizeText(id, 6);
}

/**
 * Structured progress segments with semantic colors (never raw hex):
 * state word in its state color, active step in bright text, active/problem
 * elapsed time matching state, and known tokens in `success`.
 */
export function progressParts(task, now) {
  const look = lookOf(task.state);
  const parts = [{ text: look.word, color: look.color, bold: true }];
  if (task.state === "running") {
    if (task.fanout) {
      const verb = task.fanout.kind === "answered" ? "answered" : "settled";
      parts.push({ text: `${task.fanout.done}/${task.fanout.total} legs ${verb}` });
    } else if (task.stepIndex > 0) {
      parts.push({
        text: `step ${task.stepIndex}${task.stepType ? ` ${sanitizeText(task.stepType, 20)}` : ""}`,
      });
    }
  } else if (task.fanout) {
    const verb = task.fanout.kind ?? "answered";
    parts.push({ text: `${task.fanout.done}/${task.fanout.total} legs ${verb}` });
  }
  const elapsed = elapsedOf(task, now);
  if (elapsed !== undefined) {
    const text =
      task.state === "queued"
        ? `waiting ${formatElapsed(elapsed)}`
        : `elapsed ${formatElapsed(elapsed)}`;
    const accent = ACTIVE_STATES.has(task.state) || PROBLEM_STATES.has(task.state);
    parts.push(accent ? { text, color: look.color } : { text, dimColor: true });
  }
  if (task.tokensKnown && typeof task.tokens === "number") {
    parts.push({ text: `${formatTokens(task.tokens)} tok`, color: "success" });
  } else {
    parts.push({ text: "tokens not reported", dimColor: true });
  }
  return parts;
}

const REFUSAL_WORDS = {
  auth: { word: "authentication required", hint: "sign in from /mcp" },
  disabled: { word: "disabled", hint: "enable antigravity in /mcp" },
  unapproved: { word: "not approved", hint: "approve antigravity in /mcp" },
  unlisted: { word: "not configured", hint: "add the antigravity MCP server" },
  policy: { word: "blocked by policy", hint: "an admin setting blocks it" },
  failed: { word: "disconnected", hint: "run /mcp to reconnect" },
};

/** Transport words: never mixed with freshness or task state. */
export function connectionWords(connection) {
  if (connection?.status === "unavailable") {
    const w = REFUSAL_WORDS[connection.reason] ?? REFUSAL_WORDS.failed;
    return { word: w.word, color: "error", hint: w.hint };
  }
  if (connection?.status === "connected") return { word: "connected", color: "success" };
  return { word: "connecting", color: "subtle" };
}

/** Compact identity: bridge and agy versions, kept for Details. */
export function identityLine(snapshot, sep = " | ") {
  if (!snapshot) return `antigravity-mcp${sep}versions not loaded yet`;
  const srv = snapshot.server ?? {};
  return truncateCols(
    `${srv.name ?? "antigravity-mcp"} ${srv.version ?? "?"}${sep}agy ${srv.agyVersion ?? "not reported"}`,
    400,
  );
}

/* ------------------------------------------------------------------ *
 * AGY Monitor vocabulary
 * ------------------------------------------------------------------ */

/** State word and theme color for the run list and the selected run. */
const MONITOR_STATE = {
  starting: { word: "starting", color: "subtle" },
  queued: { word: "queued", color: "subtle" },
  running: { word: "running", color: undefined },
  completed: { word: "completed", color: "success" },
  failed: { word: "failed", color: "error" },
  timed_out: { word: "timed out", color: "error" },
  cancelled: { word: "cancelled", color: "subtle" },
  interrupted: { word: "interrupted", color: "warning" },
  not_started: { word: "not started", color: "subtle" },
  unknown: { word: "unknown", color: "warning" },
};

/** An unknown backend state keeps its own word; it is never shown as success. */
export function monitorState(state) {
  return MONITOR_STATE[state] ?? { word: String(state || "unknown"), color: "warning" };
}

/**
 * Cuts a prompt line to a short name at a word boundary, so a title never
 * ends mid-word and never reads as a truncated brief.
 */
export function shortLabel(label, maxCols = 44) {
  const clean = sanitizeText(label ?? "", 200);
  if (!clean) return "";
  if (displayWidth(clean) <= maxCols) return clean;
  const words = clean.split(" ");
  let out = "";
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (displayWidth(next) > maxCols - 1) break;
    out = next;
  }
  return out ? `${out}…` : `${clipCols(clean, maxCols - 1)}…`;
}

/**
 * The name a run is supervised by: the title its caller gave it at dispatch,
 * else a short name cut from the prompt, else the tool it ran on. The
 * complete prompt stays in Details.
 */
export function runTitle(task) {
  if (!task) return "";
  if (task.title) return sanitizeText(task.title, 80);
  const short = shortLabel(task.label);
  if (short) return short;
  return task.model ? `${task.tool} · ${sanitizeText(task.model, 40)}` : String(task.tool ?? "run");
}

/** Elapsed text for a row: run time while active, recorded duration when finished. */
export function elapsedText(task, now) {
  const elapsed = elapsedOf(task, now);
  return elapsed === undefined ? "--" : formatElapsed(elapsed);
}

/**
 * What the run is doing now, grounded in the latest thing the bridge actually
 * reported. A step with no text stays a step: nothing is inferred from an
 * opaque tool event.
 */
export function activityLine(task) {
  const preview = sanitizeText(task?.preview ?? "", 160);
  if (preview) return { text: preview, grounded: true };
  if (task?.stepIndex > 0) {
    const type = task.stepType ? ` ${sanitizeText(task.stepType, 24)}` : "";
    return { text: `Step ${task.stepIndex}${type} · details unavailable`, grounded: false };
  }
  return { text: "No activity text reported", grounded: false };
}

/** `Running · step 9 · 26s`, the one line that says what state a run is in. */
export function stateLine(task, now) {
  const look = monitorState(task?.state);
  const parts = [look.word];
  if (task?.state === "running" && task.stepIndex > 0) {
    parts.push(`step ${task.stepIndex}`);
  }
  if (task?.fanout) {
    const verb = task.fanout.kind === "answered" ? "answered" : "settled";
    parts.push(`${task.fanout.done}/${task.fanout.total} legs ${verb}`);
  }
  const elapsed = elapsedText(task, now);
  if (elapsed !== "--") parts.push(elapsed);
  return parts.join(" · ");
}
