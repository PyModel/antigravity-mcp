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
import { scheduleAnimFrame } from "../poller.js";
import { readActiveCalls, readCompletedCalls, readFreshness, readSnapshot } from "../state.js";
import { buildTasks, elapsedOf, lookOf } from "../store.js";
import { progressParts, shortRunId } from "./look.js";
import { shimmerLineNodes } from "./shimmer.js";

const SEP = " | ";

async function loadTasks($) {
  const [activeCalls, completedCalls, snapshot, fresh, now, info] = await Promise.all([
    readActiveCalls($),
    readCompletedCalls($),
    readSnapshot($),
    readFreshness($),
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
  ]);
  const isScreenReader = Boolean(info?.isScreenReader);
  return {
    activeCalls,
    completedCalls,
    now,
    isScreenReader,
    sep: isScreenReader ? ", " : SEP,
    tasks: buildTasks({
      snapshot,
      snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
      activeCalls,
      completedCalls,
    }),
  };
}

function findTaskForCall(tasks, toolUseId) {
  for (const t of tasks.byId.values()) if (t.toolUseId === toolUseId) return t;
  return null;
}

function joinColoredParts(Box, Text, parts, sep, anim = null) {
  if (anim) {
    const items = [];
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) items.push({ text: sep, dimColor: true });
      items.push(parts[i]);
    }
    return Box({
      flexDirection: "row",
      paddingLeft: 2,
      children: shimmerLineNodes(Text, items, anim.now, { spinner: anim.spinner ?? " " }),
    });
  }
  const children = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) children.push(Text({ dimColor: true, children: [sep] }));
    const { text, shimmer: _s, ...style } = parts[i];
    children.push(Text({ ...style, children: [text] }));
  }
  return Box({ flexDirection: "row", paddingLeft: 2, children });
}

function shimmerProgressParts(parts) {
  return parts.map((p) =>
    p.color === "success" || p.dimColor
      ? p
      : { text: p.text, ...(p.bold ? { bold: true } : {}), shimmer: true },
  );
}

function completedTelemetryParts(record, fallbackHeader) {
  const parts = [{ text: "agy", dimColor: true }];
  const model = record?.model ?? fallbackHeader?.model;
  if (model) {
    const effort = record?.effort ? ` (${sanitizeText(record.effort, 16)})` : "";
    parts.push({
      text: sanitizeText(model, 42) + effort,
      dimColor: true,
    });
  }
  if (record?.warm || fallbackHeader?.warm) parts.push({ text: "warm", dimColor: true });
  const fanout = record?.fanout ?? fallbackHeader?.fanout;
  if (fanout) parts.push({ text: `${fanout.answered}/${fanout.total} legs`, dimColor: true });
  const readOnly = record?.readOnly ?? fallbackHeader?.readOnly;
  if (readOnly) {
    parts.push({
      text: readOnly.enforced ? "read-only enforced" : "read-only watched",
      dimColor: true,
    });
  }

  const tokens = record?.tokens ?? fallbackHeader?.tokens;
  const incomplete = record?.usageIncomplete || fallbackHeader?.usageIncomplete;
  if (typeof tokens === "number" && tokens > 0) {
    parts.push({
      text: `${formatTokens(tokens)} tok${incomplete ? " (lower bound)" : ""}`,
      color: "success",
    });
  } else {
    parts.push({ text: "tokens not reported", dimColor: true });
  }
  if (typeof record?.durationMs === "number" && record.durationMs > 0) {
    parts.push({ text: formatElapsed(record.durationMs), dimColor: true });
  }
  const sessionId = record?.sessionId ?? fallbackHeader?.sessionId;
  if (sessionId) parts.push({ text: `session ${sanitizeText(sessionId, 24)}`, dimColor: true });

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
  if (warnings.length > 0) {
    parts.push({ text: `! ${warnings.join(", ")}`, color: "error" });
  }
  return parts;
}

function dispatchedParts(record, task, now, allowAnim) {
  const id = shortRunId(record.runId);
  if (task && task.runId === record.runId) {
    const look = lookOf(task.state);
    if (task.state === "running" || task.state === "queued") {
      const head = [
        { text: "agy", ...(allowAnim ? { shimmer: true } : { dimColor: true }) },
        { text: `run ${id} dispatched`, color: "planMode" },
      ];
      const progress = progressParts(task, now);
      return {
        active: true,
        parts: [
          ...head,
          ...(allowAnim ? shimmerProgressParts(progress) : progress),
          { text: "/agy to watch", dimColor: true },
        ],
      };
    }
    return {
      active: false,
      parts: [
        { text: "agy", dimColor: true },
        { text: `run ${id} dispatched`, color: "planMode" },
        { text: `now ${look.word}`, color: look.color },
        { text: "/agy for output", dimColor: true },
      ],
    };
  }
  return {
    active: false,
    parts: [
      { text: "agy", dimColor: true },
      { text: `run ${id} dispatched`, color: "planMode" },
      { text: record.runState ?? "state unknown", dimColor: true },
      { text: "/agy to watch", dimColor: true },
    ],
  };
}

export async function renderToolUse($, e, next, opts) {
  if (!opts.showResultFooter || e.props.isExpanded === true) return next(e);
  const parsedTool = parseAgyToolName(e.props.tool);
  if (!parsedTool || !TASK_TOOLS.has(parsedTool.tool)) return next(e);

  const theirs = await next(e);
  const { tasks, activeCalls, completedCalls, now, sep, isScreenReader } = await loadTasks($);
  const allowAnim = !isScreenReader;
  let parts = null;
  let animated = false;
  if (e.props.isRunning) {
    animated = allowAnim;
    const task = findTaskForCall(tasks, e.props.tool_use_id);
    if (task) {
      const progress = progressParts(task, now);
      parts = [
        { text: "agy", ...(animated ? { shimmer: true } : { dimColor: true }) },
        ...(animated ? shimmerProgressParts(progress) : progress),
      ];
    } else {
      const activeCall = activeCalls[e.props.tool_use_id];
      const sameToolLive = activeCall
        ? tasks.active.filter(
            (t) => t.source === "live" && t.tool === activeCall.tool && !t.toolUseId,
          )
        : [];
      // Runs of this tool not tied to a call. When they disagree, which one is this
      // call's is unknown: show a neutral word, not another call's state (PR #102 review).
      const states = new Set(
        sameToolLive.map((t) => (t.state === "running" ? "running" : "queued")),
      );
      if (sameToolLive.length > 0 && states.size > 1) {
        const elapsed = elapsedOf({ state: "running", startedAt: activeCall.startedAt }, now);
        parts = [
          { text: "agy", ...(animated ? { shimmer: true } : { dimColor: true }) },
          { text: "in progress", ...(animated ? { shimmer: true } : { dimColor: true }) },
          ...(elapsed !== undefined
            ? [
                {
                  text: `elapsed ${formatElapsed(elapsed)}`,
                  ...(animated ? { shimmer: true } : { dimColor: true }),
                },
              ]
            : []),
        ];
      } else if (sameToolLive.length > 0) {
        const state = states.has("running") ? "running" : "queued";
        const look = lookOf(state);
        const elapsed = elapsedOf({ state, startedAt: activeCall.startedAt }, now);
        parts = [
          { text: "agy", ...(animated ? { shimmer: true } : { dimColor: true }) },
          {
            text: look.word,
            ...(animated ? { shimmer: true } : { color: look.color }),
            bold: true,
          },
          ...(elapsed !== undefined
            ? [
                {
                  text:
                    state === "queued"
                      ? `waiting ${formatElapsed(elapsed)}`
                      : `elapsed ${formatElapsed(elapsed)}`,
                  ...(animated ? { shimmer: true } : { color: look.color }),
                },
              ]
            : []),
        ];
      } else {
        parts = [
          { text: "agy", ...(animated ? { shimmer: true } : { dimColor: true }) },
          { text: "starting", ...(animated ? { shimmer: true } : { color: "warning" }) },
        ];
      }
    }
  } else {
    const record = completedCalls[e.props.tool_use_id] ?? null;
    if (record?.outcome === "dispatched" && record.runId) {
      const dispatched = dispatchedParts(
        record,
        tasks.byId.get(record.runId) ?? null,
        now,
        allowAnim,
      );
      parts = dispatched.parts;
      animated = dispatched.active && allowAnim;
    } else {
      const fallback = parseNonceHeader(extractTextFromResult(e.props.output));
      if (record || fallback) parts = completedTelemetryParts(record, fallback);
    }
  }
  if (!parts) return theirs;
  if (animated) scheduleAnimFrame($);
  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, joinColoredParts(Box, Text, parts, sep, animated ? { now } : null)],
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
  const { tasks, completedCalls: completed, now, sep, isScreenReader } = await loadTasks($);
  let running = 0;
  let errored = 0;
  let inBackground = 0;
  let dispatchedSettled = 0;
  let totalTokens = 0;
  for (const c of agyCalls) {
    if (c.isRunning) running++;
    if (c.isErrored) errored++;
    const rec = c.tool_use_id ? completed[c.tool_use_id] : null;
    if (rec?.outcome === "dispatched") {
      const task = rec.runId ? tasks.byId.get(rec.runId) : null;
      if (task && (task.state === "running" || task.state === "queued")) inBackground++;
      else dispatchedSettled++;
    }
    if (rec?.tokens) {
      totalTokens += rec.tokens;
    } else if (c.output) {
      const hdr = parseNonceHeader(extractTextFromResult(c.output));
      if (hdr?.tokens) totalTokens += hdr.tokens;
    }
  }
  const animated = (running > 0 || inBackground > 0) && !isScreenReader;
  const parts = [
    {
      text: `agy: ${agyCalls.length} task call${agyCalls.length === 1 ? "" : "s"}`,
      ...(animated ? { shimmer: true } : { dimColor: true }),
    },
  ];
  if (running > 0) {
    parts.push({
      text: `${running} running`,
      ...(animated ? { shimmer: true } : { color: "warning" }),
    });
  }
  if (inBackground > 0) {
    parts.push({
      text: `${inBackground} in background`,
      ...(animated ? { shimmer: true } : { color: "planMode" }),
    });
  }
  if (dispatchedSettled > 0)
    parts.push({ text: `${dispatchedSettled} dispatched`, dimColor: true });
  if (errored > 0) parts.push({ text: `${errored} failed`, color: "error" });
  if (totalTokens > 0) parts.push({ text: `${formatTokens(totalTokens)} tok`, color: "success" });

  if (animated) scheduleAnimFrame($);
  const { Box, Text } = $.ui.resolve(e);
  return Box({
    flexDirection: "column",
    children: [theirs, joinColoredParts(Box, Text, parts, sep, animated ? { now } : null)],
  });
}
