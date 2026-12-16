import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";

export interface IncompleteUsageDetail {
  runId?: string;
  tool?: string;
  reason: string;
  reportedTokens: number;
  at: string;
}

export interface ModelUsage extends AgyUsage {
  model: string;
  runs: number;
  unknownRuns: number;
  incompleteDetails: IncompleteUsageDetail[];
}

export class BudgetUsageUnknownError extends Error {
  constructor(details: IncompleteUsageDetail[] = []) {
    const summary = details.length
      ? ` Incomplete run(s): ${details
          .slice(-3)
          .map(
            (d) =>
              `${d.runId ?? "run"}${d.tool ? ` (${d.tool})` : ""}: ${d.reason} (${d.reportedTokens} reported tokens)`,
          )
          .join("; ")}.`
      : "";
    super(
      `The previous run did not report complete token usage, so the configured token budget cannot be verified.${summary} ` +
        `No further work was dispatched; inspect agy's usage before explicitly starting a new budget period.`,
    );
    this.name = "BudgetUsageUnknownError";
  }
}

export class BudgetExceededError extends Error {
  constructor(
    readonly spent: number,
    readonly limit: number,
  ) {
    super(
      `Token budget exhausted: ${spent} of ${limit} tokens used by this server since it started. ` +
        `Raise AGY_BUDGET_TOKENS or restart the server to reset the count.`,
    );
    this.name = "BudgetExceededError";
  }
}

const MAX_INCOMPLETE_DETAILS = 20;

/**
 * What delegation has cost so far, per model.
 *
 * agy reports `cache_read_tokens` outside `total_tokens` — in one sample the
 * cache figure was larger than the total — so the fields are kept separate and
 * only `totalTokens` is ever summed.
 */
export class UsageLedger {
  private readonly byModel = new Map<string, ModelUsage>();

  constructor(
    private readonly budgetTokens?: number,
    private readonly onSpend?: (spent: number, limit: number | undefined, runId?: string) => void,
  ) {}

  record(
    model: string | undefined,
    usage: AgyUsage,
    known = true,
    detail?: { runId?: string; tool?: string; reason?: string },
  ): void {
    const key = model ?? "agy default";
    const row = this.byModel.get(key) ?? {
      model: key,
      runs: 0,
      unknownRuns: 0,
      incompleteDetails: [],
      ...EMPTY_USAGE,
    };
    row.runs++;
    if (!known) {
      row.unknownRuns++;
      row.incompleteDetails.push({
        ...(detail?.runId ? { runId: detail.runId } : {}),
        ...(detail?.tool ? { tool: detail.tool } : {}),
        reason: detail?.reason ?? "agy did not return a complete usage block",
        reportedTokens: usage.totalTokens,
        at: new Date().toISOString(),
      });
      if (row.incompleteDetails.length > MAX_INCOMPLETE_DETAILS) {
        row.incompleteDetails.splice(0, row.incompleteDetails.length - MAX_INCOMPLETE_DETAILS);
      }
    }
    row.inputTokens += usage.inputTokens;
    row.outputTokens += usage.outputTokens;
    row.thinkingTokens += usage.thinkingTokens;
    row.cacheReadTokens += usage.cacheReadTokens;
    row.totalTokens += usage.totalTokens;
    this.byModel.set(key, row);
    this.onSpend?.(this.spent, this.budgetTokens, detail?.runId);
  }

  get spent(): number {
    let sum = 0;
    for (const row of this.byModel.values()) sum += row.totalTokens;
    return sum;
  }

  rows(): ModelUsage[] {
    return [...this.byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  }

  /** Throws before a run starts once the budget is gone. */
  assertWithinBudget(): void {
    if (this.budgetTokens !== undefined) {
      const incomplete = this.rows().flatMap((row) => row.incompleteDetails);
      if (this.rows().some((row) => row.unknownRuns > 0)) {
        throw new BudgetUsageUnknownError(incomplete);
      }
      if (this.spent >= this.budgetTokens) {
        throw new BudgetExceededError(this.spent, this.budgetTokens);
      }
    }
  }

  get budget(): number | undefined {
    return this.budgetTokens;
  }
}
