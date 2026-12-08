/**
 * The activity band above the prompt.
 *
 * - Monitor closed: active work and problems since the monitor was last
 *   open (`AGY 2 running, 1 queued | 1 failed | newest task 40s`), plus an
 *   `Open monitor` button.
 * - Monitor open: only what needs action (transport down, refresh timed
 *   out); the pane carries everything else.
 * - Nothing to say, a survey, or a collapsed band: the band is left to others.
 * Sized to `e.props.bodyColumns`; plain separators for screen readers.
 */
import { displayWidth, formatElapsed, sanitizeText, truncateCols } from "../parser.js";
import { STALE_AFTER_MS } from "../poller.js";
import {
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readFreshness,
  readPaneOpen,
  readSeenAt,
  readSnapshot,
} from "../state.js";
import {
  attentionOf,
  buildTasks,
  elapsedOf,
  freshnessOf,
  summarize,
  summaryText,
} from "../store.js";
import { connectionWords, taskTitle } from "./look.js";
import { openMonitor } from "./pane.js";

const BUTTON_COLS = 16;
const SHORT_BUTTON_COLS = 9;

/** The one problem worth a line: transport first, then a refresh that failed. */
function actionableProblem(connection, fresh) {
  if (connection?.status === "unavailable") {
    const c = connectionWords(connection);
    return `${c.word}, ${c.hint}`;
  }
  if (fresh.word === "Refresh timed out" || fresh.word === "Refresh failed") return fresh.word;
  return null;
}

export async function renderAbovePrompt($, e, next, opts) {
  if (!opts.showLiveBar) return next(e);
  if (e.props.hasSurvey || e.props.isCollapsed) return next(e);

  const [activeCalls, completedCalls, snapshot, fresh, paneOpen, connection, seenAt] =
    await Promise.all([
      readActiveCalls($),
      readCompletedCalls($),
      readSnapshot($),
      readFreshness($),
      readPaneOpen($),
      readConnection($),
      readSeenAt($),
    ]);
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const summary = summarize(tasks);
  const attention = paneOpen ? [] : attentionOf(tasks, seenAt);
  if (summary.active === 0 && attention.length === 0) return next(e);

  const [now, info] = await Promise.all([
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
  ]);
  const sep = info?.isScreenReader ? ", " : " | ";
  const cols = typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 80;
  const f = freshnessOf(fresh, now, STALE_AFTER_MS);
  const problem = actionableProblem(connection, f);
  const { Box, Text, Button } = $.ui.resolve(e);

  if (paneOpen) {
    if (!problem) return next(e);
    return Text({
      color: "error",
      wrap: "truncate-end",
      children: [truncateCols(`AGY ${problem}`, cols)],
    });
  }

  const compactBtn = cols < 32;
  const buttonLabel = compactBtn ? "Monitor" : "Open monitor";
  const btnCols = compactBtn ? SHORT_BUTTON_COLS : BUTTON_COLS;
  const lineBudget = Math.max(4, cols - btnCols);

  const prefixParts = [];
  const active = summaryText(summary);
  if (active) prefixParts.push(active);
  if (attention.length) {
    prefixParts.push(`${attention.length} ${attention.length === 1 ? "needs" : "need"} a look`);
  }
  const suffixParts = [];
  if (problem) suffixParts.push(problem);
  else if (f.word === "stale" && summary.active > 0) suffixParts.push("stale");

  const parts = [...prefixParts];
  const newest = summary.newest ?? attention[0] ?? null;
  if (newest) {
    const elapsed = summary.newest ? elapsedOf(newest, now) : undefined;
    const elapsedStr = elapsed !== undefined ? ` ${formatElapsed(elapsed)}` : "";
    const reserved =
      4 +
      displayWidth(prefixParts.join(sep)) +
      (prefixParts.length ? sep.length : 0) +
      (suffixParts.length ? sep.length + displayWidth(suffixParts.join(sep)) : 0) +
      displayWidth(elapsedStr);
    const titleCap = Math.max(16, Math.min(100, lineBudget - reserved));
    parts.push(`${sanitizeText(taskTitle(newest), titleCap)}${elapsedStr}`);
  }
  parts.push(...suffixParts);
  const line = truncateCols(`AGY ${parts.join(sep)}`, lineBudget);
  const lineChildren = [];
  if (problem) {
    lineChildren.push(Text({ color: "error", wrap: "truncate-end", children: [line] }));
  } else {
    const segs = [{ text: "AGY", bold: true }];
    if (active) segs.push({ text: active, color: "warning" });
    if (attention.length) {
      segs.push({
        text: `${attention.length} ${attention.length === 1 ? "needs" : "need"} a look`,
        color: "error",
      });
    }
    if (newest) {
      const elapsed = summary.newest ? elapsedOf(newest, now) : undefined;
      const elapsedStr = elapsed !== undefined ? ` ${formatElapsed(elapsed)}` : "";
      const reserved =
        4 +
        displayWidth(prefixParts.join(sep)) +
        (prefixParts.length ? sep.length : 0) +
        (suffixParts.length ? sep.length + displayWidth(suffixParts.join(sep)) : 0) +
        displayWidth(elapsedStr);
      const titleCap = Math.max(16, Math.min(100, lineBudget - reserved));
      segs.push({ text: `${sanitizeText(taskTitle(newest), titleCap)}${elapsedStr}` });
    }
    for (const s of suffixParts) segs.push({ text: s, color: "warning" });
    let used = 0;
    const sepW = displayWidth(sep);
    for (let i = 0; i < segs.length; i += 1) {
      const glue = i === 0 ? "" : i === 1 ? " " : sep;
      const needGlue = i === 0 ? 0 : i === 1 ? 1 : sepW;
      const room = lineBudget - used - needGlue;
      if (room <= 0) break;
      const text = truncateCols(segs[i].text, room);
      if (!text) break;
      if (glue) lineChildren.push(Text({ dimColor: i > 1, children: [glue] }));
      const { text: _t, ...style } = segs[i];
      lineChildren.push(Text({ ...style, children: [text] }));
      used += needGlue + displayWidth(text);
    }
  }
  return Box({
    flexDirection: "row",
    columnGap: compactBtn ? 1 : 2,
    children: [
      Box({ flexDirection: "row", children: lineChildren }),
      Button({
        key: "agy-open-monitor",
        label: buttonLabel,
        plain: true,
        onPress: async () => {
          await openMonitor($);
        },
      }),
    ],
  });
}
