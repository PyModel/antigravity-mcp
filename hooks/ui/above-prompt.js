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
import { scheduleAnimFrame, STALE_AFTER_MS } from "../poller.js";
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
import { shimmerLineNodes, SPINNER_WIDTH } from "./shimmer.js";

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
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const summary = summarize(tasks);
  const attention = paneOpen ? [] : attentionOf(tasks, seenAt);

  const [now, info] = await Promise.all([
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
  ]);
  const isScreenReader = Boolean(info?.isScreenReader);
  const sep = isScreenReader ? ", " : " | ";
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
  if (summary.active === 0 && attention.length === 0) return next(e);

  const compactBtn = cols < 32;
  const buttonLabel = compactBtn ? "Monitor" : "Open monitor";
  const btnCols = compactBtn ? SHORT_BUTTON_COLS : BUTTON_COLS;
  const lineBudget = Math.max(4, cols - btnCols);
  const animated = summary.active > 0 && !problem && !isScreenReader && lineBudget >= 6;

  const prefixParts = [];
  const active = summaryText(summary);
  if (active) prefixParts.push(active);
  if (attention.length) {
    prefixParts.push(`${attention.length} ${attention.length === 1 ? "needs" : "need"} a look`);
  }
  const warningParts = [];
  if (problem) warningParts.push(problem);
  else if (f.word === "stale" && summary.active > 0) warningParts.push("stale");

  const newest = summary.newest ?? attention[0] ?? null;
  const titlePart = (() => {
    if (!newest) return null;
    const elapsed = summary.newest ? elapsedOf(newest, now) : undefined;
    const elapsedStr = elapsed !== undefined ? ` ${formatElapsed(elapsed)}` : "";
    const leadParts = [...prefixParts, ...warningParts];
    const reserved =
      (animated ? SPINNER_WIDTH : 0) +
      4 +
      displayWidth(leadParts.join(sep)) +
      (leadParts.length ? sep.length : 0) +
      displayWidth(elapsedStr);
    const roomForTitle = lineBudget - reserved;
    if (roomForTitle < 6) return null;
    const titleCap = Math.min(100, roomForTitle);
    return `${sanitizeText(taskTitle(newest), titleCap)}${elapsedStr}`;
  })();

  const lineChildren = [];
  if (problem) {
    // Keep the warning ahead of any title; if prefix + warning will not fit,
    // show the problem alone so narrow widths never hide it.
    const withPrefix = `AGY ${[...prefixParts, problem].join(sep)}`;
    const baseText =
      displayWidth(withPrefix) <= lineBudget
        ? titlePart
          ? `AGY ${[...prefixParts, problem, titlePart].join(sep)}`
          : withPrefix
        : `AGY ${problem}`;
    lineChildren.push(
      Text({
        color: "error",
        wrap: "truncate-end",
        children: [truncateCols(baseText, lineBudget)],
      }),
    );
  } else {
    const segs = [{ text: "AGY", bold: true, ...(animated ? { shimmer: true } : {}) }];
    if (active) {
      segs.push({ text: active, ...(animated ? { shimmer: true } : { color: "warning" }) });
    }
    if (attention.length) {
      segs.push({
        text: `${attention.length} ${attention.length === 1 ? "needs" : "need"} a look`,
        color: "error",
      });
    }
    for (const w of warningParts) segs.push({ text: w, color: "warning" });
    if (titlePart) segs.push({ text: titlePart, ...(animated ? { shimmer: true } : {}) });
    const fitted = [];
    let used = animated ? SPINNER_WIDTH : 0;
    const sepW = displayWidth(sep);
    for (let i = 0; i < segs.length; i += 1) {
      const glue = i === 0 ? "" : i === 1 ? " " : sep;
      const needGlue = i === 0 ? 0 : i === 1 ? 1 : sepW;
      const room = lineBudget - used - needGlue;
      if (room <= 0) break;
      const text = truncateCols(segs[i].text, room);
      if (!text) break;
      if (glue) fitted.push({ text: glue, dimColor: i > 1 });
      const { text: _t, ...style } = segs[i];
      fitted.push({ text, ...style });
      used += needGlue + displayWidth(text);
    }
    if (animated) {
      lineChildren.push(...shimmerLineNodes(Text, fitted, now, { spinner: " " }));
      scheduleAnimFrame($);
    } else {
      for (const item of fitted) {
        const { text, shimmer: _s, ...style } = item;
        lineChildren.push(Text({ ...style, children: [text] }));
      }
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
