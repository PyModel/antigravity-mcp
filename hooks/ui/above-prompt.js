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
import { formatElapsed, sanitizeText, truncateCols } from "../parser.js";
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

  const parts = [];
  const active = summaryText(summary);
  if (active) parts.push(active);
  if (attention.length) {
    parts.push(`${attention.length} ${attention.length === 1 ? "needs" : "need"} a look`);
  }
  const newest = summary.newest ?? attention[0] ?? null;
  if (newest) {
    const elapsed = summary.newest ? elapsedOf(newest, now) : undefined;
    parts.push(
      `${sanitizeText(taskTitle(newest), 48)}${elapsed !== undefined ? ` ${formatElapsed(elapsed)}` : ""}`,
    );
  }
  if (problem) parts.push(problem);
  else if (f.word === "stale" && summary.active > 0) parts.push("stale");
  const line = truncateCols(`AGY ${parts.join(sep)}`, Math.max(12, cols - BUTTON_COLS));
  return Box({
    flexDirection: "row",
    columnGap: 2,
    children: [
      Text({ wrap: "truncate-end", ...(problem ? { color: "error" } : {}), children: [line] }),
      Button({
        key: "agy-open-monitor",
        label: "Open monitor",
        plain: true,
        onPress: async () => {
          await openMonitor($);
        },
      }),
    ],
  });
}
