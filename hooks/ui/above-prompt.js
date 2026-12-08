/**
 * `AbovePrompt` band hook (Terminal, Desktop, VS Code).
 *
 * - Yields immediately when `hasSurvey` or `isCollapsed` is true.
 * - Shows only while a delegation is active or the user pinned the strip.
 * - Sizes strictly to `e.props.bodyColumns` and degrades cleanly in screen-reader
 *   mode (`$.session.info().isScreenReader`).
 */
import { PANE_ID, formatElapsed, formatTokens, sanitizeText, truncateCols } from "../parser.js";
import { fetchStatusSnapshot } from "../poller.js";
import { readActiveCalls, readPinnedBar, readSnapshot } from "../state.js";

function summarizeQuota(snapshot) {
  const quota = snapshot?.quota;
  if (!quota || !quota.available || !Array.isArray(quota.groups) || quota.groups.length === 0) {
    return null;
  }
  let lowest = null;
  for (const group of quota.groups) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled || typeof bucket.remainingFraction !== "number") continue;
      if (lowest === null || bucket.remainingFraction < lowest) {
        lowest = bucket.remainingFraction;
      }
    }
  }
  return lowest === null ? null : `quota min ${Math.round(lowest * 100)}%`;
}

function buildBarLine(snapshot, activeCalls, now, screenReader) {
  const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  const locals = Object.values(activeCalls ?? {});
  const sep = screenReader ? ", " : " · ";

  if (runs.length > 0) {
    const top = runs[0];
    const parts = [
      screenReader ? "Antigravity running" : "AGY",
      sanitizeText(top.model ?? top.tool, 34),
    ];
    if (top.fanout) {
      parts.push(`${top.fanout.completed}/${top.fanout.total} legs`);
    } else if (top.stepIndex > 0) {
      parts.push(`step ${top.stepIndex} ${sanitizeText(top.stepType, 20)}`);
    } else {
      parts.push(top.state);
    }
    if (top.tokens > 0) parts.push(`${formatTokens(top.tokens)} tok`);
    parts.push(formatElapsed(now - top.startedAt));
    if (runs.length > 1) parts.push(`+${runs.length - 1} more`);
    if (top.preview) parts.push(sanitizeText(top.preview, 48));
    return parts.join(sep);
  }

  if (locals.length > 0) {
    const first = locals[0];
    const parts = [
      screenReader ? "Antigravity delegating" : "AGY",
      sanitizeText(first.requestedModel ?? first.tool, 34),
      formatElapsed(now - first.startedAt),
    ];
    if (locals.length > 1) parts.push(`+${locals.length - 1} more`);
    return parts.join(sep);
  }

  const parts = [screenReader ? "Antigravity idle" : "AGY idle"];
  const pref = snapshot?.preference;
  if (pref?.model) parts.push(sanitizeText(pref.model, 32));
  const spent = snapshot?.spend?.totalTokens ?? 0;
  const budget = snapshot?.spend?.budgetTokens;
  if (budget) {
    parts.push(`${formatTokens(spent)}/${formatTokens(budget)} tok`);
  } else if (spent > 0) {
    parts.push(`${formatTokens(spent)} tok`);
  }
  const quotaText = summarizeQuota(snapshot);
  if (quotaText) parts.push(quotaText);
  const warmCount = snapshot?.warm?.resident ?? 0;
  if (warmCount > 0) parts.push(`${warmCount} warm`);
  return parts.join(sep);
}

export async function renderAbovePrompt($, e, next, opts) {
  if (!opts.showLiveBar) return next(e);
  if (e.props.hasSurvey || e.props.isCollapsed) return next(e);

  const [activeCalls, snapshot, pinned] = await Promise.all([
    readActiveCalls($),
    readSnapshot($),
    readPinnedBar($),
  ]);
  const hasActive =
    Object.keys(activeCalls).length > 0 ||
    (Array.isArray(snapshot?.activeRuns) && snapshot.activeRuns.length > 0);
  if (!hasActive && !pinned) return next(e);

  const [now, info] = await Promise.all([
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
  ]);
  const screenReader = Boolean(info?.isScreenReader);
  const cols = typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 80;
  const buttonAllowance = 14;
  const line = truncateCols(
    buildBarLine(snapshot, activeCalls, now, screenReader),
    Math.max(20, cols - buttonAllowance),
  );

  const { Box, Text, Button } = $.ui.resolve(e);
  return Box({
    flexDirection: "row",
    columnGap: 2,
    children: [
      Text({ dimColor: !hasActive, children: [line] }),
      Button({
        key: "agy-open-pane",
        label: "Inspect",
        plain: true,
        onPress: async () => {
          await $.ui.open({
            id: PANE_ID,
            title: "Antigravity MCP",
            focus: true,
            closeOnEscape: true,
          });
          await fetchStatusSnapshot($, { detail: "full" });
        },
      }),
    ],
  });
}
