/**
 * `Spinner` render-site hook (Terminal, Desktop, VS Code).
 *
 * Keeps Claude Code's native spinner animation and word intact while appending
 * a concise live Antigravity progress suffix while delegations are active.
 */
import { formatElapsed, formatTokens, sanitizeText } from "../parser.js";
import { readActiveCalls, readSnapshot } from "../state.js";

export function formatSpinnerSuffix(snapshot, activeCalls, now) {
  const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  if (runs.length > 0) {
    const primary = runs[0];
    const model = sanitizeText(primary.model ?? primary.tool, 32);
    const meta = [];
    if (primary.fanout) {
      meta.push(`${primary.fanout.completed}/${primary.fanout.total} legs`);
    } else if (primary.stepIndex > 0) {
      meta.push(`step ${primary.stepIndex}`);
    } else {
      meta.push(primary.state === "queued" ? "queued" : "running");
    }
    if (primary.tokens > 0) meta.push(`${formatTokens(primary.tokens)} tok`);
    meta.push(formatElapsed(now - primary.startedAt));
    const more = runs.length > 1 ? ` +${runs.length - 1}` : "";
    return ` · agy: ${model} [${meta.join(" · ")}]${more}…`;
  }
  const locals = Object.values(activeCalls ?? {});
  if (locals.length > 0) {
    const first = locals[0];
    const label = sanitizeText(first.requestedModel ?? first.tool, 32);
    const elapsed = formatElapsed(now - first.startedAt);
    const more = locals.length > 1 ? ` +${locals.length - 1}` : "";
    return ` · agy: ${label} [${elapsed}]${more}…`;
  }
  return null;
}

export async function renderSpinner($, e, next, opts) {
  if (!opts.showSpinnerBadge) return next(e);
  const [activeCalls, snapshot] = await Promise.all([readActiveCalls($), readSnapshot($)]);
  const hasServerRuns = Array.isArray(snapshot?.activeRuns) && snapshot.activeRuns.length > 0;
  const hasLocalRuns = Object.keys(activeCalls).length > 0;
  if (!hasServerRuns && !hasLocalRuns) return next(e);

  const now = await $.clock.now();
  const suffix = formatSpinnerSuffix(snapshot, activeCalls, now);
  if (!suffix) return next(e);
  return next({ ...e, props: { ...e.props, suffix } });
}
