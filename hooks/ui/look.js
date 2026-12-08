/**
 * Shared drawing vocabulary for the monitor: column layouts by width, task
 * labels and the status words every surface pairs with a theme color.
 *
 * Theme keys only (`success`, `error`, `warning`, `subtle`), never raw
 * colors, so light, dark and custom themes stay readable. Every color sits
 * next to a word, and selection is marked with `>` plus bold, so nothing
 * depends on color alone.
 */
import {
  clipStart,
  displayWidth,
  fitCols,
  formatElapsed,
  formatTokens,
  sanitizeText,
  truncateCols,
} from "../parser.js";
import { ACTIVE_STATES, PROBLEM_STATES, elapsedOf, lookOf } from "../store.js";

/** Width tiers for task rows, measured on the body columns the surface reports. */
export function tierOf(cols) {
  if (cols >= 56) return "table";
  if (cols >= 40) return "medium";
  return "compact";
}

export function shortRunId(id) {
  if (typeof id !== "string") return "--";
  const m = /_([0-9a-f]{8})$/.exec(id);
  return m ? m[1].slice(0, 6) : sanitizeText(id, 6);
}

export function taskTitle(task) {
  if (!task) return "";
  if (task.label) return task.label;
  return task.model ? `${task.tool} ${task.model}` : task.tool;
}

const ID_W = 6;
const STATE_W = 11; // "interrupted" stays whole
const TIME_W = 7;

/** Column header for the `table` tier, or null for narrower tiers. */
export function headerLine(cols) {
  if (tierOf(cols) !== "table") return null;
  const taskW = Math.max(8, cols - 2 - ID_W - STATE_W - TIME_W - 3);
  return `  ${fitCols("ID", ID_W)} ${fitCols("TASK", taskW)} ${fitCols("STATE", STATE_W)} ${"ELAPSED".padStart(TIME_W)}`;
}

/**
 * One task row as text segments: `[marker, id, title, state, tail]`, so the
 * caller colors selection (`marker + id`), state, and active elapsed time
 * independently. Exactly `cols` wide or less.
 */
export function rowSegments(task, cols, now, selected) {
  const look = lookOf(task.state);
  const marker = selected ? "> " : "  ";
  const elapsed = elapsedOf(task, now);
  const time =
    task.state === "not_started" ? "" : elapsed === undefined ? "--" : formatElapsed(elapsed);
  const tier = tierOf(cols);
  if (tier === "table") {
    const taskW = Math.max(8, cols - 2 - ID_W - STATE_W - TIME_W - 3);
    const id = fitCols(shortRunId(task.runId), ID_W);
    const title = ` ${fitCols(taskTitle(task), taskW)} `;
    return {
      marker,
      id,
      title,
      body: `${id}${title}`,
      state: fitCols(look.word, STATE_W),
      tail: ` ${time.padStart(TIME_W)}`,
      color: look.color,
    };
  }
  if (tier === "medium") {
    const taskW = Math.max(6, cols - 2 - STATE_W - 1);
    const word = truncateCols(look.word, STATE_W);
    const pad = Math.max(0, STATE_W - displayWidth(word));
    const title = `${fitCols(taskTitle(task), taskW)} `;
    return {
      marker,
      id: "",
      title,
      body: title,
      state: word,
      tail: pad > 0 ? " ".repeat(pad) : "",
      color: look.color,
    };
  }
  const stateW = 4;
  const taskW = Math.max(4, cols - 2 - stateW - 1);
  const title = `${fitCols(taskTitle(task), taskW)} `;
  return {
    marker,
    id: "",
    title,
    body: title,
    state: fitCols(look.short, stateW),
    tail: "",
    color: look.color,
  };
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

/** Progress words that never pose as a percentage: step, fan-out legs, elapsed. */
export function progressLine(task, now, sep = " | ") {
  return progressParts(task, now)
    .map((p) => p.text)
    .join(sep);
}

const OUTCOME_WORDS = {
  running: "call in progress",
  answered: "call answered in the turn",
  dispatched: "call returned a run id; the run goes on in the background",
  error: "call failed",
  denied: "call was denied",
};

/** Secondary metadata lines for the selected task: model first so 64-col panes never clip it. */
export function metaLines(task, sep = " | ") {
  const model = task.model
    ? `${sanitizeText(task.model, 40)}${task.effort ? ` (${sanitizeText(task.effort, 10)})` : ""}`
    : "model not reported";
  const id =
    task.state === "not_started"
      ? "never dispatched"
      : task.runId
        ? `run ${shortRunId(task.runId)}`
        : "no run id yet";
  const lines = [[model, id, task.tool, task.write ? "may write" : "read-only"].join(sep)];
  const tail = [];
  if (task.callOutcome && OUTCOME_WORDS[task.callOutcome]) {
    tail.push(OUTCOME_WORDS[task.callOutcome]);
  }
  if (task.state === "unknown") {
    tail.push("the server no longer reports this run; Inspect loads its record");
  }
  if (task.deniedActions > 0) tail.push(`${task.deniedActions} tool action(s) auto-denied`);
  if (tail.length) lines.push(tail.join(sep));
  return lines;
}

/** The task's workspace, path end kept; `null` when nothing reported it. */
export function workspaceLine(task, cols) {
  if (!task?.cwd) return null;
  return `workspace ${clipStart(task.cwd, Math.max(8, cols - 10))}`;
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

/** Compact identity: bridge and agy versions; models live in the Models tab. */
export function identityLine(snapshot, sep = " | ") {
  if (!snapshot) return `antigravity-mcp${sep}versions not loaded yet`;
  const srv = snapshot.server ?? {};
  return truncateCols(
    `${srv.name ?? "antigravity-mcp"} ${srv.version ?? "?"}${sep}agy ${srv.agyVersion ?? "not reported"}`,
    400,
  );
}
