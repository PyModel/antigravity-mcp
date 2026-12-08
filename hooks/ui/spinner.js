/**
 * `Spinner` hook: keeps Claude Code's own spinner and word and adds a short
 * AGY suffix while tasks run (`· agy 2 running`). Nothing else changes.
 */
import { readActiveCalls, readCompletedCalls, readFreshness, readSnapshot } from "../state.js";
import { buildTasks, summarize, summaryText } from "../store.js";

export function formatSpinnerSuffix(summary) {
  const text = summaryText(summary);
  return text ? ` · agy ${text}` : null;
}

export async function renderSpinner($, e, next, opts) {
  if (!opts.showSpinnerBadge) return next(e);
  const [activeCalls, completedCalls, snapshot, fresh] = await Promise.all([
    readActiveCalls($),
    readCompletedCalls($),
    readSnapshot($),
    readFreshness($),
  ]);
  const summary = summarize(
    buildTasks({
      snapshot,
      snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
      activeCalls,
      completedCalls,
    }),
  );
  const suffix = formatSpinnerSuffix(summary);
  if (!suffix) return next(e);
  return next({ ...e, props: { ...e.props, suffix } });
}
