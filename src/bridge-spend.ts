import { recordUsageKnown, type RunRecord } from "./run-store.js";

/** How far back the per-bridge spend view reaches. */
export const BRIDGE_SPEND_WINDOW_MS = 24 * 3_600_000;

export interface BridgeSpendRow {
  pid: number;
  /** True for the server process answering this status call. */
  self: boolean;
  runs: number;
  /** Runs whose token usage agy never reported; their spend is missing from `tokens`. */
  unknownRuns: number;
  tokens: number;
}

/**
 * Reported tokens per bridge process over the window, from the run records that
 * every bridge on this machine writes to the shared run store. Bridges share one
 * account quota, so this shows which session is spending it. Rows are ordered
 * by tokens, most first; a run is dated by when it finished, else when it was
 * queued.
 */
/** Fanout parent records aggregate child leg usage, so skip them when summing per-run spend (`S10`). */
function isFanoutParentRecord(rec: RunRecord): boolean {
  return rec.fanoutParent === true || rec.fanout !== undefined;
}

export function bridgeSpend(
  records: readonly RunRecord[],
  self: { pid: number; bootId: string },
  now: number,
  windowMs = BRIDGE_SPEND_WINDOW_MS,
): BridgeSpendRow[] {
  const rows = new Map<string, BridgeSpendRow>();
  for (const rec of records) {
    if (isFanoutParentRecord(rec)) continue;
    if ((rec.finishedAt ?? rec.enqueuedAt) < now - windowMs) continue;
    const key = `${rec.pid}:${rec.bootId ?? ""}`;
    const row = rows.get(key) ?? {
      pid: rec.pid,
      self: rec.pid === self.pid && rec.bootId === self.bootId,
      runs: 0,
      unknownRuns: 0,
      tokens: 0,
    };
    row.runs++;
    if (rec.usage && recordUsageKnown(rec)) row.tokens += rec.usage.totalTokens;
    else if (rec.finishedAt !== undefined) row.unknownRuns++;
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => b.tokens - a.tokens || a.pid - b.pid);
}

/** One status line, or none when no bridge ran anything in the window. */
export function renderBridgeSpend(rows: readonly BridgeSpendRow[]): string[] {
  if (!rows.length) return [];
  const parts = rows.map(
    (r) =>
      `pid ${r.pid}${r.self ? " (this bridge)" : ""}: ${r.tokens} tokens, ${r.runs} run${r.runs === 1 ? "" : "s"}` +
      (r.unknownRuns ? `, ${r.unknownRuns} unreported` : ""),
  );
  return [`spend by bridge, last 24h (shared run store): ${parts.join("; ")}`];
}

export interface BurnRateSummary {
  windowHours: number;
  runs: number;
  tokensPerHour: number;
  cacheReadPerHour: number;
  budgetRunwayHours?: number;
}

/**
 * Estimates recent token and cache-read burn rate from finished/active run records
 * over the past hour (falling back to 24h if the last hour is quiet), plus estimated
 * remaining hours against `budgetTokens` when configured (`AG-25` / E41 / OP13).
 */
export function computeBurnRate(
  records: readonly RunRecord[],
  now: number,
  opts: { spent?: number; budgetTokens?: number; self?: { pid: number; bootId: string } } = {},
): BurnRateSummary | undefined {
  const isSelf = (rec: RunRecord): boolean =>
    !opts.self || (rec.pid === opts.self.pid && rec.bootId === opts.self.bootId);
  const summarize = (windowHours: number) => {
    const cutoff = now - windowHours * 3_600_000;
    let runs = 0;
    let tokens = 0;
    let cacheRead = 0;
    let selfRuns = 0;
    let selfTokens = 0;
    for (const rec of records) {
      if (isFanoutParentRecord(rec)) continue;
      const ts = rec.finishedAt ?? rec.enqueuedAt;
      if (ts < cutoff) continue;
      const u = rec.usage ?? rec.liveUsage;
      if (!u || (u.totalTokens <= 0 && u.cacheReadTokens <= 0)) continue;
      runs++;
      tokens += u.totalTokens;
      cacheRead += u.cacheReadTokens;
      if (isSelf(rec)) {
        selfRuns++;
        selfTokens += u.totalTokens;
      }
    }
    return { windowHours, runs, tokens, cacheRead, selfRuns, selfTokens };
  };
  const recent = summarize(1);
  const needDay = recent.runs === 0 || (opts.self !== undefined && recent.selfRuns === 0);
  const day = needDay ? summarize(24) : undefined;
  const chosen = recent.runs > 0 ? recent : day!;
  if (chosen.runs === 0) return undefined;
  const tokensPerHour = Math.round(chosen.tokens / chosen.windowHours);
  const cacheReadPerHour = Math.round(chosen.cacheRead / chosen.windowHours);
  let runwayRate = tokensPerHour;
  if (opts.self) {
    const selfChosen = recent.selfRuns > 0 ? recent : day!;
    runwayRate =
      selfChosen.selfRuns > 0 ? Math.round(selfChosen.selfTokens / selfChosen.windowHours) : 0;
  }
  let budgetRunwayHours: number | undefined;
  if (opts.budgetTokens !== undefined && runwayRate > 0) {
    const remaining = Math.max(0, opts.budgetTokens - (opts.spent ?? 0));
    budgetRunwayHours = Math.round((remaining / runwayRate) * 10) / 10;
  }
  return {
    windowHours: chosen.windowHours,
    runs: chosen.runs,
    tokensPerHour,
    cacheReadPerHour,
    ...(budgetRunwayHours !== undefined ? { budgetRunwayHours } : {}),
  };
}

/** Formats burn rate and optional budget runway as one status line. */
export function renderBurnRate(burn: BurnRateSummary | undefined): string[] {
  if (!burn) return [];
  const cache = burn.cacheReadPerHour > 0 ? `, ${burn.cacheReadPerHour} cache read/hr` : "";
  const runway =
    burn.budgetRunwayHours !== undefined ? ` | budget runway: ~${burn.budgetRunwayHours}h` : "";
  return [
    `burn rate (last ${burn.windowHours}h, ${burn.runs} run(s)): ${burn.tokensPerHour} tok/hr${cache}${runway}`,
  ];
}
