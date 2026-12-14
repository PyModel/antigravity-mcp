/**
 * The compact line above the prompt.
 *
 * Monitor closed: one quiet line with the counts that matter and a way in —
 * `AGY · 3 active · 1 needs attention · Open monitor`. Attention states show
 * here; routine tool events stay in the monitor. While a run is active and
 * motion is allowed (the `motion` option, a terminal, no screen reader), a
 * spinner leads and a shimmer crosses "AGY"; the counts stay still.
 * Monitor open: only what needs action (transport down, a refresh that
 * failed); the pane carries everything else.
 * Nothing to say, a survey, or a collapsed band: the band is left to others.
 */
import type { EngineInterface, RenderInput, RenderSurface } from "claude-code";
import { clipCols, displayWidth, truncateCols } from "../parser.js";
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
import { attentionOf, buildTasks, freshnessOf } from "../store.js";
import { modelBadge } from "./model-badge.js";
import { connectionWords } from "./look.js";
import { openMonitor } from "./monitor.tsx";
import { shimmerNodes, spinnerNode, SPINNER_WIDTH } from "./shimmer.js";
import type { Ui } from "./ui.ts";

type BandEvent = RenderInput<"AbovePrompt", RenderSurface>;

/** The one problem worth a line: transport first, then a refresh that failed. */
function actionableProblem(
  connection: { status?: string; phase?: string } | null,
  fresh: { word: string },
): string | null {
  if (connection?.status === "unavailable") {
    const c = connectionWords(connection);
    const issue = connection.phase === "startup" ? "Startup failed" : c.word;
    return `${issue}, ${c.hint}`;
  }
  if (fresh.word === "Refresh timed out" || fresh.word === "Refresh failed") return fresh.word;
  return null;
}

export async function renderAbovePrompt(
  $: EngineInterface,
  e: BandEvent,
  next: (e: BandEvent) => unknown,
  opts: { showLiveBar?: boolean; motion?: boolean },
) {
  if (opts.showLiveBar === false) return next(e);
  if (e.props.hasSurvey || e.props.isCollapsed) return next(e);

  const [activeCalls, completedCalls, snapshot, fresh, paneOpen, connection, seenAt, info] =
    await Promise.all([
      readActiveCalls($),
      readCompletedCalls($),
      readSnapshot($),
      readFreshness($),
      readPaneOpen($),
      readConnection($),
      readSeenAt($),
      $.session.info().catch(() => ({ isScreenReader: false })),
    ]);
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const active = tasks.active.length;
  const attention = paneOpen ? [] : attentionOf(tasks, seenAt);
  const now = await $.clock.now();
  const look = freshnessOf(fresh, now, STALE_AFTER_MS);
  const problem = actionableProblem(connection, look);
  const ui: Ui = $.ui.resolve(e);
  const cols = typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 80;

  if (paneOpen && !problem) return next(e);
  if (cols < 16) {
    const issue =
      problem ??
      (attention.length ? `!${attention.length} alert` : active ? `${active} active` : "");
    return issue && cols > 0
      ? ui.Text({ wrap: "truncate-end", children: [clipCols(issue, cols)] })
      : next(e);
  }
  if (paneOpen) {
    if (!problem) return next(e);
    return ui.Text({
      color: "error",
      wrap: "truncate-end",
      children: [truncateCols(`AGY ${problem}`, cols)],
    });
  }
  if (active === 0 && attention.length === 0 && !problem) return next(e);

  const compact = cols < 34;
  const label = cols < 24 ? "Open" : compact ? "Monitor" : "Open monitor";
  const buttonCols = displayWidth(label) + 2;
  const isScreenReader = Boolean((info as { isScreenReader?: boolean } | null)?.isScreenReader);
  const animate =
    cols >= 20 &&
    !problem &&
    active > 0 &&
    opts.motion !== false &&
    e.surface === "terminal" &&
    !isScreenReader;
  const budget = Math.max(6, cols - buttonCols - 2 - (animate ? SPINNER_WIDTH : 0));
  const parts: string[] = [];
  if (attention.length > 0) {
    const attentionText = `${attention.length} ${attention.length === 1 ? "needs" : "need"} attention`;
    if (budget < 13) parts.push(`!${attention.length}`);
    else
      parts.push(
        budget >= 6 + displayWidth(attentionText)
          ? attentionText
          : `${attention.length} alert${attention.length > 1 ? "s" : ""}`,
      );
  }
  if (active > 0) parts.push(`${active} active`);
  if (displayWidth(`AGY · ${parts.join(" · ")}`) <= budget) parts.reverse();
  else if (attention.length) parts.splice(1);
  // One active run: say what it runs on, when the line has room; dropped first.
  const solo = active === 1 ? modelBadge(tasks.active[0], snapshot?.models) : null;
  const soloText = solo ? (solo.legs?.text ?? solo.short) : "";
  if (soloText && displayWidth(`AGY · ${[...parts, soloText].join(" · ")}`) <= budget) {
    parts.push(soloText);
  }
  const summary = parts.length ? `AGY · ${parts.join(" · ")}` : "AGY";
  const children = problem
    ? [
        ui.Text({
          color: "error",
          wrap: "truncate-end",
          children: [truncateCols(`AGY ${problem}`, budget)],
        }),
      ]
    : [
        ...(animate
          ? [spinnerNode(ui.Text, now), ...shimmerNodes(ui.Text, "AGY", now, { bold: true })]
          : [ui.Text({ weight: "semibold", children: ["AGY"] })]),
        ui.Text({
          tabular: true,
          wrap: "truncate-end",
          children: [clipCols(summary.slice(3), Math.max(0, budget - 3))],
        }),
      ];
  // One coalesced 100 ms frame, only while a run is active and motion is allowed.
  if (animate) scheduleAnimFrame($);
  return ui.Box({
    flexDirection: "row",
    columnGap: compact ? 1 : 2,
    children: [
      ui.Box({ flexDirection: "row", children }),
      ui.Button({
        key: "agy-open-monitor",
        label,
        plain: true,
        onPress: async () => {
          await openMonitor($);
        },
      }),
    ],
  });
}
