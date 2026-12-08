/**
 * `ToolUse` and `ToolGroup` hooks: one quiet line under each AGY task call.
 *
 * - Expanded rows (`ctrl+o`, `--verbose`) pass through untouched.
 * - A running call shows the run's state, step and elapsed time.
 * - A call that returned a run id says so: the run goes on after the call.
 * - An answered call shows model, tokens (or `tokens ?`), time and warnings.
 * - Status, history and cancel tools keep their native rows.
 * Telemetry comes from the mod's state and nonce-verified header lines only.
 */
import {
  AGY_TOOL_RE,
  TASK_TOOLS,
  extractTextFromResult,
  formatElapsed,
  formatTokens,
  parseAgyToolName,
  parseNonceHeader,
  sanitizeText,
} from "../parser.js";
import { readActiveCalls, readCompletedCalls, readFreshness, readSnapshot } from "../state.js";
import { buildTasks, lookOf } from "../store.js";
import { progressLine, shortRunId } from "./look.js";

const SEP = " | ";

export function formatCompletedTelemetry(record, fallbackHeader) {
  const parts = ["agy"];
  const model = record?.model ?? fallbackHeader?.model;
  if (model) parts.push(sanitizeText(model, 42) + (record?.effort ? ` (${record.effort})` : ""));
  if (record?.warm || fallbackHeader?.warm) parts.push("warm");
  const fanout = record?.fanout ?? fallbackHeader?.fanout;
  if (fanout) parts.push(`${fanout.answered}/${fanout.total} legs`);
  const readOnly = record?.readOnly ?? fallbackHeader?.readOnly;
  if (readOnly) parts.push(readOnly.enforced ? "read-only enforced" : "read-only watched");

  const tokens = record?.tokens ?? fallbackHeader?.tokens;
  const incomplete = record?.usageIncomplete || fallbackHeader?.usageIncomplete;
  if (typeof tokens === "number" && tokens > 0) {
    parts.push(`${formatTokens(tokens)} tok${incomplete ? " (lower bound)" : ""}`);
  } else {
    parts.push("tokens ?");
  }
  if (typeof record?.durationMs === "number" && record.durationMs > 0) {
    parts.push(formatElapsed(record.durationMs));
  }
  const sessionId = record?.sessionId ?? fallbackHeader?.sessionId;
  if (sessionId) parts.push(`session ${sanitizeText(sessionId, 24)}`);

  const warnings = [];
  if (record?.timedOut || fallbackHeader?.timedOut) warnings.push("TIMED OUT");
  if (record?.wroteInReadOnlyMode || fallbackHeader?.wroteInReadOnlyMode) {
    warnings.push("TREE CHANGED IN READ-ONLY");
  }
  const denied = record?.deniedActions ?? fallbackHeader?.deniedActions ?? 0;
  if (denied > 0) warnings.push(`${denied} denied`);
  const redactions = record?.redactions ?? fallbackHeader?.redactions ?? 0;
  if (redactions > 0) warnings.push(`${redactions} redacted`);
  if (record?.truncatedFrom || fallbackHeader?.truncatedFrom) warnings.push("truncated");
  if (record?.failover || fallbackHeader?.failover) warnings.push("failover");
  if (warnings.length > 0) parts.push(`! ${warnings.join(", ")}`);
  return parts.join(SEP);
}

/** Line for a call that returned a run id while its run goes on. */
export function formatDispatchedLine(record, task, now) {
  const id = shortRunId(record.runId);
  if (task && task.runId === record.runId) {
    const look = lookOf(task.state);
    if (task.state === "running" || task.state === "queued") {
      return `agy${SEP}run ${id} dispatched${SEP}${progressLine(task, now)}${SEP}/agy to watch`;
    }
    return `agy${SEP}run ${id} dispatched${SEP}now ${look.word}${SEP}/agy for output`;
  }
  return `agy${SEP}run ${id} dispatched${SEP}${record.runState ?? "state unknown"}${SEP}/agy to watch`;
}

async function loadTasks($) {
  const [activeCalls, completedCalls, snapshot, fresh, now] = await Promise.all([
    readActiveCalls($),
    readCompletedCalls($),
    readSnapshot($),
    readFreshness($),
    $.clock.now(),
  ]);
  return {
    completedCalls,
    now,
    tasks: buildTasks({
      snapshot,
      snapshotAt: fresh.lastSuccessAt ?? undefined,
      activeCalls,
      completedCalls,
    }),
  };
}

function findTaskForCall(tasks, toolUseId) {
  for (const t of tasks.byId.values()) if (t.toolUseId === toolUseId) return t;
  return null;
}

export async function renderToolUse($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const parsedTool = parseAgyToolName(e.props.tool);
  if (!parsedTool || !TASK_TOOLS.has(parsedTool.tool)) return next(e);

  const theirs = await next(e);
  const { tasks, completedCalls, now } = await loadTasks($);
  let line = null;
  if (e.props.isRunning) {
    const task = findTaskForCall(tasks, e.props.tool_use_id);
    line = task ? `agy${SEP}${progressLine(task, now)}` : `agy${SEP}starting`;
  } else {
    const record = completedCalls[e.props.tool_use_id] ?? null;
    if (record?.outcome === "dispatched" && record.runId) {
      line = formatDispatchedLine(record, tasks.byId.get(record.runId) ?? null, now);
    } else {
      const fallback = parseNonceHeader(extractTextFromResult(e.props.output));
      if (record || fallback) line = formatCompletedTelemetry(record, fallback);
    }
  }
  if (!line) return theirs;
  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, Text({ dimColor: true, wrap: "truncate-end", children: [line] })],
  });
}

export async function renderToolGroup($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const agyCalls = Array.isArray(e.props.calls)
    ? e.props.calls.filter((c) => {
        const m = AGY_TOOL_RE.exec(c.tool);
        return m && TASK_TOOLS.has(m[1]);
      })
    : [];
  if (agyCalls.length === 0) return next(e);

  const theirs = await next(e);
  const completed = await readCompletedCalls($);
  let running = 0;
  let errored = 0;
  let dispatched = 0;
  let totalTokens = 0;
  for (const c of agyCalls) {
    if (c.isRunning) running++;
    if (c.isErrored) errored++;
    const rec = c.tool_use_id ? completed[c.tool_use_id] : null;
    if (rec?.outcome === "dispatched") dispatched++;
    if (rec?.tokens) {
      totalTokens += rec.tokens;
    } else if (c.output) {
      const hdr = parseNonceHeader(extractTextFromResult(c.output));
      if (hdr?.tokens) totalTokens += hdr.tokens;
    }
  }
  const parts = [`agy: ${agyCalls.length} task call${agyCalls.length === 1 ? "" : "s"}`];
  if (running > 0) parts.push(`${running} running`);
  if (dispatched > 0) parts.push(`${dispatched} in background`);
  if (errored > 0) parts.push(`${errored} failed`);
  if (totalTokens > 0) parts.push(`${formatTokens(totalTokens)} tok`);

  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, Text({ dimColor: true, children: [parts.join(SEP)] })],
  });
}
