import { redact } from "./egress.js";
import { sanitizeUiText } from "./live-runs.js";
import type { RunState } from "./run-store.js";

/** MCP resource URI for the live active runs snapshot (`AG-25`). */
export const RUN_ACTIVE_URI = "agy://runs/active";

/** MCP resource URI for the bounded ring of lifecycle/stall/budget events (`AG-25`). */
export const RUN_EVENTS_URI = "agy://runs/events";

/** MCP resource URI template for individual run records (`AG-25`). */
export const RUN_URI_TEMPLATE = "agy://runs/{runId}";

export function runResourceUri(runId: string): string {
  return `agy://runs/${runId}`;
}

export type RunEventKind =
  | "run_started"
  | "run_progress"
  | "run_paused"
  | "run_settled"
  | "run_stalled"
  | "budget_threshold";

export type BudgetKind = "run_tokens" | "run_cache_read" | "session_tokens";

export interface RunEvent {
  seq: number;
  at: number;
  kind: RunEventKind;
  runId?: string;
  state?: RunState;
  tool?: string;
  model?: string;
  step?: number;
  tokens?: number;
  cacheReadTokens?: number;
  thresholdPct?: 80 | 100;
  budgetKind?: BudgetKind;
  spent?: number;
  limit?: number;
  reason?: string;
  preview?: string;
  summary?: string;
  resourceUri?: string;
}

export type RunEventListener = (event: RunEvent) => void;

const MAX_RECENT_EVENTS = 100;
const DEFAULT_PROGRESS_THROTTLE_MS = 1_000;
const MAX_PREVIEW_CHARS = 240;
const MAX_SUMMARY_CHARS = 300;

function scrubClip(
  raw: string | undefined,
  maxChars: number,
  redactEnabled: boolean,
  fromTail = false,
): string | undefined {
  if (!raw) return undefined;
  // Normalize ANSI/control escapes BEFORE redaction so escapes splitting a token
  // cannot bypass redaction and expose a truncated credential fragment.
  const normalized = sanitizeUiText(raw);
  if (!normalized) return undefined;
  const clean = redactEnabled ? redact(normalized).text : normalized;
  if (!clean) return undefined;
  if (clean.length <= maxChars) return clean;
  return fromTail ? `…${clean.slice(-(maxChars - 1))}` : `${clean.slice(0, maxChars - 1)}…`;
}

/**
 * In-process event hub for server-pushed run lifecycle, stall, budget-threshold,
 * and throttled live progress notifications (`AG-25`).
 *
 * All text fields are redacted before storage or dispatch. High-frequency
 * `run_progress` events are throttled per run and omitted from the `recent()`
 * lifecycle ring so `agy://runs/events` stays compact and actionable.
 */
export class RunEventHub {
  private seq = 0;
  private readonly listeners = new Set<RunEventListener>();
  private readonly ring: RunEvent[] = [];
  private readonly lastProgressAt = new Map<string, number>();
  private readonly firedThresholds = new Set<string>();

  constructor(
    private readonly redactEnabled = true,
    private readonly now: () => number = Date.now,
    private readonly progressThrottleMs = DEFAULT_PROGRESS_THROTTLE_MS,
  ) {}

  subscribe(listener: RunEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Returns up to `limit` newest non-progress lifecycle/alert events (oldest -> newest). */
  recent(limit = MAX_RECENT_EVENTS): RunEvent[] {
    const n = Math.max(0, Math.min(limit, this.ring.length));
    return n === 0 ? [] : this.ring.slice(-n).map((e) => ({ ...e }));
  }

  emit(input: Omit<RunEvent, "seq" | "at">): RunEvent {
    const event: RunEvent = {
      ...input,
      seq: ++this.seq,
      at: this.now(),
      ...(input.model !== undefined
        ? { model: scrubClip(input.model, 160, this.redactEnabled) }
        : {}),
      ...(input.reason !== undefined
        ? { reason: scrubClip(input.reason, 200, this.redactEnabled) }
        : {}),
      ...(input.preview !== undefined
        ? { preview: scrubClip(input.preview, MAX_PREVIEW_CHARS, this.redactEnabled, true) }
        : {}),
      ...(input.summary !== undefined
        ? { summary: scrubClip(input.summary, MAX_SUMMARY_CHARS, this.redactEnabled) }
        : {}),
      ...(input.runId && !input.resourceUri ? { resourceUri: runResourceUri(input.runId) } : {}),
    };
    if (event.kind !== "run_progress") {
      this.ring.push(event);
      if (this.ring.length > MAX_RECENT_EVENTS) {
        this.ring.splice(0, this.ring.length - MAX_RECENT_EVENTS);
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Subscriber errors must never disrupt delegation or other subscribers.
      }
    }
    return event;
  }

  private emitBudgetCrossing(
    scopeKey: string,
    budgetKind: BudgetKind,
    spent: number,
    limit: number | undefined,
    meta: { runId?: string; tool?: string; model?: string } = {},
  ): void {
    if (limit === undefined || limit <= 0 || spent <= 0) return;
    const ratio = spent / limit;
    for (const pct of [80, 100] as const) {
      if (ratio * 100 < pct) continue;
      const key = `${scopeKey}:${budgetKind}:${pct}`;
      if (this.firedThresholds.has(key)) continue;
      this.firedThresholds.add(key);
      this.emit({
        kind: "budget_threshold",
        ...(meta.runId ? { runId: meta.runId } : {}),
        ...(meta.tool ? { tool: meta.tool } : {}),
        ...(meta.model ? { model: meta.model } : {}),
        budgetKind,
        thresholdPct: pct,
        spent,
        limit,
        summary: `${budgetKind} reached ${pct}% (${spent} / ${limit})`,
      });
    }
  }

  /** Checks session-wide `AGY_BUDGET_TOKENS` crossings (emitted once at 80% and 100%). */
  checkSessionBudget(spent: number, limit: number | undefined, runId?: string): void {
    this.emitBudgetCrossing("session", "session_tokens", spent, limit, {
      ...(runId ? { runId } : {}),
    });
  }

  /** Checks per-run token and cache-read 80%/100% crossings (deduplicated per run/level). */
  checkRunBudgets(input: {
    runId: string;
    tool?: string;
    model?: string;
    tokens?: number;
    cacheReadTokens?: number;
    maxTokens?: number;
    maxCacheReadTokens?: number;
  }): void {
    if (input.tokens !== undefined) {
      this.emitBudgetCrossing(input.runId, "run_tokens", input.tokens, input.maxTokens, {
        runId: input.runId,
        tool: input.tool,
        model: input.model,
      });
    }
    if (input.cacheReadTokens !== undefined) {
      this.emitBudgetCrossing(
        input.runId,
        "run_cache_read",
        input.cacheReadTokens,
        input.maxCacheReadTokens,
        {
          runId: input.runId,
          tool: input.tool,
          model: input.model,
        },
      );
    }
  }

  /**
   * Emits throttled live progress for `runId` and checks per-run 80%/100%
   * token & cache-read budget crossings immediately (unthrottled, once per level).
   */
  emitProgress(input: {
    runId: string;
    tool?: string;
    model?: string;
    step: number;
    tokens: number;
    cacheReadTokens?: number;
    preview?: string;
    maxTokens?: number;
    maxCacheReadTokens?: number;
  }): void {
    this.checkRunBudgets(input);
    const t = this.now();
    const prev = this.lastProgressAt.get(input.runId);
    if (prev !== undefined && t - prev < this.progressThrottleMs) return;
    this.lastProgressAt.set(input.runId, t);
    this.emit({
      kind: "run_progress",
      runId: input.runId,
      state: "running",
      ...(input.tool ? { tool: input.tool } : {}),
      ...(input.model ? { model: input.model } : {}),
      step: input.step,
      tokens: input.tokens,
      ...(input.cacheReadTokens !== undefined ? { cacheReadTokens: input.cacheReadTokens } : {}),
      ...(input.preview ? { preview: input.preview } : {}),
    });
  }

  /** Frees per-run throttle/threshold state once a run reaches a terminal state. */
  clearRun(runId: string): void {
    this.lastProgressAt.delete(runId);
    for (const key of this.firedThresholds) {
      if (key.startsWith(`${runId}:`)) this.firedThresholds.delete(key);
    }
  }
}
