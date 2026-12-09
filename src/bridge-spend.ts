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
export function bridgeSpend(
  records: readonly RunRecord[],
  self: { pid: number; bootId: string },
  now: number,
  windowMs = BRIDGE_SPEND_WINDOW_MS,
): BridgeSpendRow[] {
  const rows = new Map<string, BridgeSpendRow>();
  for (const rec of records) {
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
