/**
 * `ToolUse`, `ToolResult`, and `ToolGroup` render-site hooks (Terminal, Desktop,
 * VS Code).
 *
 * - Always passes `next(e)` unchanged when `e.props.isExpanded === true` so
 *   `ctrl+o` / `--verbose` inspection shows raw full output unmodified.
 * - Uses plain `Box` + dim `Text` wrappers (no `borderStyle`/`backgroundColor`)
 *   so mobile and desktop render a clean quiet line under the tool row.
 * - Never parses untrusted Gemini output below the verified per-call nonce fence.
 */
import {
  AGY_TOOL_RE,
  extractTextFromResult,
  formatElapsed,
  formatTokens,
  parseAgyToolName,
  parseNonceHeader,
  sanitizeText,
} from "../parser.js";
import { readActiveCalls, readCompletedCall, readCompletedCalls, readSnapshot } from "../state.js";

function findMatchingLiveRun(snapshot, callEntry, shortTool) {
  const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  if (runs.length === 0) return null;
  if (callEntry?.requestedModel) {
    const exact = runs.find(
      (r) => r.tool === shortTool && r.model && r.model.includes(callEntry.requestedModel),
    );
    if (exact) return exact;
  }
  return runs.find((r) => r.tool === shortTool) ?? runs[0];
}

function readOnlyLabel(readOnly, writeFlag) {
  if (readOnly) {
    return readOnly.enforced ? "RO:enforced" : "RO:watched";
  }
  return writeFlag ? "WRITE" : "RO";
}

function formatRunningLine(shortTool, callEntry, liveRun, now) {
  const parts = ["agy"];
  const model = liveRun?.model ?? callEntry?.requestedModel ?? shortTool;
  parts.push(sanitizeText(model, 40));
  if (liveRun?.warm) parts.push("warm");
  parts.push(readOnlyLabel(liveRun?.readOnly, callEntry?.write));
  if (liveRun?.fanout) {
    parts.push(`${liveRun.fanout.completed}/${liveRun.fanout.total} legs`);
  } else if (liveRun && liveRun.stepIndex > 0) {
    parts.push(`step ${liveRun.stepIndex} (${sanitizeText(liveRun.stepType, 24)})`);
  } else if (liveRun?.state) {
    parts.push(liveRun.state);
  } else {
    parts.push("running");
  }
  if (liveRun?.tokens > 0) parts.push(`${formatTokens(liveRun.tokens)} tok`);
  const startedAt = liveRun?.startedAt ?? callEntry?.startedAt ?? now;
  parts.push(formatElapsed(now - startedAt));
  if (liveRun?.preview) parts.push(sanitizeText(liveRun.preview, 72));
  return parts.join(" · ");
}

export function formatCompletedTelemetry(record, fallbackHeader) {
  const parts = ["agy"];
  const model = record?.model ?? fallbackHeader?.model;
  if (model) parts.push(sanitizeText(model, 42));
  if (record?.effort) parts.push(record.effort);
  if (record?.warm || fallbackHeader?.warm) parts.push("warm");

  const fanout = record?.fanout ?? fallbackHeader?.fanout;
  if (fanout) parts.push(`${fanout.answered}/${fanout.total} legs`);

  const readOnly = record?.readOnly ?? fallbackHeader?.readOnly;
  if (readOnly) parts.push(readOnly.enforced ? "RO:enforced" : "RO:watched");

  const tokens = record?.tokens ?? fallbackHeader?.tokens;
  if (typeof tokens === "number" && tokens > 0) {
    const breakdown = [];
    if (record?.inputTokens > 0) breakdown.push(`in ${formatTokens(record.inputTokens)}`);
    if (record?.outputTokens > 0) breakdown.push(`out ${formatTokens(record.outputTokens)}`);
    if (record?.thinkingTokens > 0) breakdown.push(`think ${formatTokens(record.thinkingTokens)}`);
    if (record?.cacheReadTokens > 0)
      breakdown.push(`cache ${formatTokens(record.cacheReadTokens)}`);
    parts.push(
      breakdown.length > 0
        ? `${formatTokens(tokens)} tok (${breakdown.join("/")})`
        : `${formatTokens(tokens)} tok`,
    );
  }
  if (record?.usageIncomplete || fallbackHeader?.usageIncomplete) parts.push("usage incomplete");
  if (typeof record?.durationMs === "number" && record.durationMs > 0) {
    parts.push(formatElapsed(record.durationMs));
  }
  if (typeof record?.numTurns === "number" && record.numTurns > 1) {
    parts.push(`${record.numTurns} turns`);
  }
  const sessionId = record?.sessionId ?? fallbackHeader?.sessionId;
  if (sessionId) parts.push(`session ${sanitizeText(sessionId, 24)}`);

  const warnings = [];
  if (record?.timedOut || fallbackHeader?.timedOut) warnings.push("TIMED OUT");
  if (record?.wroteInReadOnlyMode || fallbackHeader?.wroteInReadOnlyMode) {
    warnings.push("TREE CHANGED IN RO");
  }
  const denied = record?.deniedActions ?? fallbackHeader?.deniedActions ?? 0;
  if (denied > 0) warnings.push(`${denied} denied`);
  const redactions = record?.redactions ?? fallbackHeader?.redactions ?? 0;
  if (redactions > 0) warnings.push(`${redactions} redacted`);
  if (record?.truncatedFrom || fallbackHeader?.truncatedFrom) warnings.push("truncated");
  if (record?.failover || fallbackHeader?.failover) warnings.push("failover");
  if (warnings.length > 0) parts.push(`! ${warnings.join(", ")}`);

  return parts.length > 1 ? parts.join(" · ") : null;
}

export async function renderToolUse($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const parsedTool = parseAgyToolName(e.props.tool);
  if (!parsedTool) return next(e);

  const theirs = await next(e);
  const { Box, Text } = $.ui.resolve(e);

  if (e.props.isRunning) {
    const [activeCalls, snapshot, now] = await Promise.all([
      readActiveCalls($),
      readSnapshot($),
      $.clock.now(),
    ]);
    const callEntry = activeCalls[e.props.tool_use_id] ?? null;
    const liveRun = findMatchingLiveRun(snapshot, callEntry, parsedTool.tool);
    const line = formatRunningLine(parsedTool.tool, callEntry, liveRun, now);
    return Box({
      flexDirection: "column",
      children: [theirs, Text({ dimColor: true, children: [line] })],
    });
  }

  const record = await readCompletedCall($, e.props.tool_use_id);
  const fallback = parseNonceHeader(extractTextFromResult(e.props.output));
  const summary = formatCompletedTelemetry(record, fallback);
  if (!summary) return theirs;
  return Box({
    flexDirection: "column",
    children: [theirs, Text({ dimColor: true, children: [summary] })],
  });
}

export async function renderToolResult($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const parsedTool = parseAgyToolName(e.props.tool);
  if (!parsedTool || parsedTool.tool === "agy_status") return next(e);

  const theirs = await next(e);
  const record = await readCompletedCall($, e.props.tool_use_id);
  const fallback = parseNonceHeader(extractTextFromResult(e.props.output));
  const summary = formatCompletedTelemetry(record, fallback);
  if (!summary) return theirs;

  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, Text({ dimColor: true, children: [summary] })],
  });
}

export async function renderToolGroup($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const agyCalls = Array.isArray(e.props.calls)
    ? e.props.calls.filter((c) => AGY_TOOL_RE.test(c.tool))
    : [];
  if (agyCalls.length === 0) return next(e);

  const theirs = await next(e);
  const completed = await readCompletedCalls($);
  let running = 0;
  let errored = 0;
  let totalTokens = 0;
  for (const c of agyCalls) {
    if (c.isRunning) running++;
    if (c.isErrored) errored++;
    const rec = c.tool_use_id ? completed[c.tool_use_id] : null;
    if (rec?.tokens) {
      totalTokens += rec.tokens;
    } else if (c.output) {
      const hdr = parseNonceHeader(extractTextFromResult(c.output));
      if (hdr?.tokens) totalTokens += hdr.tokens;
    }
  }
  const parts = [`agy: ${agyCalls.length} delegation${agyCalls.length === 1 ? "" : "s"}`];
  if (running > 0) parts.push(`${running} running`);
  if (errored > 0) parts.push(`${errored} errored`);
  if (totalTokens > 0) parts.push(`${formatTokens(totalTokens)} tok`);

  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, Text({ dimColor: true, children: [parts.join(" · ")] })],
  });
}
