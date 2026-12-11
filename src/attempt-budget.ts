import { NotRepeatedError, type Delegation, type DelegationRequest } from "./delegation-types.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { markNotStarted } from "./failure.js";
import { effortFromModel } from "./live-runs.js";
import { addUsage } from "./steering.js";

interface FailureTelemetry {
  usage?: AgyUsage;
  usageKnown?: boolean;
  numTurns?: number;
  finishedReason?: string;
}

/** Preparation and initial upstream admission precede execution. All later waits and turns share one clock. */
export class ExecutionDeadline {
  private at?: number;

  constructor(
    private readonly timeoutSec: number,
    private readonly now: () => number,
    private readonly onStart: (at: number) => void,
  ) {}

  remainingMs(): number {
    const limit = this.timeoutSec * 1000;
    return this.at === undefined ? limit : Math.min(limit, Math.max(0, this.at - this.now()));
  }

  admissionLimitMs(): number | undefined {
    return this.at === undefined ? undefined : this.remainingMs();
  }

  begin(): number {
    if (this.at !== undefined) return this.remainingMs();
    const runtime = this.timeoutSec * 1000;
    this.at = this.now() + runtime;
    this.onStart(this.at);
    return runtime;
  }
}

/** The ledger charges individual attempts. These counters belong to the caller's single turn. */
export class AttemptBudget {
  readonly attempts: string[] = [];
  private usage = EMPTY_USAGE;
  private known = true;
  private turns = 0;
  private lastFailure?: Error;
  private model?: string;
  private effort?: string;

  constructor(
    private readonly req: DelegationRequest,
    private readonly deadline: ExecutionDeadline,
  ) {}

  recordFailure(err: unknown, model?: string, effort?: string): void {
    if (!(err instanceof Error)) return;
    const info = err as FailureTelemetry;
    if (info.finishedReason === "not_started") return;
    this.lastFailure = err;
    this.model = model;
    this.effort = effort ?? effortFromModel(model);
    this.turns += info.numTurns ?? 0;
    this.usage = addUsage(this.usage, info.usage ?? EMPTY_USAGE);
    this.known &&= info.usageKnown === true;
  }

  canRetry(delayMs = 0): boolean {
    const { maxTokens, maxCacheReadTokens } = this.req;
    return (
      this.deadline.remainingMs() > delayMs &&
      (maxTokens === undefined || (this.known && this.usage.totalTokens < maxTokens)) &&
      (maxCacheReadTokens === undefined ||
        (this.known && this.usage.cacheReadTokens < maxCacheReadTokens))
    );
  }

  nextRequest(): DelegationRequest {
    const { req, turns, usage, lastFailure } = this;
    const remainingMs = this.deadline.begin();
    if (remainingMs <= 0)
      throw (
        lastFailure ?? markNotStarted(new Error("Execution deadline reached before the next turn."))
      );
    const timeoutSec = remainingMs / 1000;
    if (!lastFailure) return timeoutSec === req.timeoutSec ? req : { ...req, timeoutSec };
    if (!this.canRetry()) throw lastFailure;
    return {
      ...req,
      timeoutSec,
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens - usage.totalTokens } : {}),
      ...(req.maxCacheReadTokens !== undefined
        ? { maxCacheReadTokens: req.maxCacheReadTokens - usage.cacheReadTokens }
        : {}),
      onProgress: (p) =>
        req.onProgress?.({
          ...p,
          usage: addUsage(usage, p.usage ?? EMPTY_USAGE),
          tokens: usage.totalTokens + p.tokens,
          modelSteps: turns + (p.modelSteps ?? 0),
        }),
    };
  }

  success(result: Delegation): Delegation {
    const usage = this.lastFailure ? addUsage(this.usage, result.usage) : result.usage;
    const { maxTokens, maxCacheReadTokens } = this.req;
    const exceeded: string[] = [];
    if (maxTokens !== undefined && usage.totalTokens > maxTokens)
      exceeded.push(usage.totalTokens + " tokens exceeded the limit of " + maxTokens);
    if (maxCacheReadTokens !== undefined && usage.cacheReadTokens > maxCacheReadTokens)
      exceeded.push(
        usage.cacheReadTokens + " cached reads exceeded the limit of " + maxCacheReadTokens,
      );
    // The final envelope can be the first usage report. Keep the answer and disclose the overrun.
    const warning = exceeded.length ? "Final usage: " + exceeded.join(", ") + "." : undefined;
    if (!this.lastFailure && !warning) return result;
    return {
      ...result,
      ...(warning ? { note: [warning, result.note].filter(Boolean).join(" ") } : {}),
      usage,
      ...(this.lastFailure ? { usageKnown: this.known && result.usageKnown === true } : {}),
      numTurns: this.turns + result.numTurns,
    };
  }

  /** Keep the typed failure and its partial output. A refused fallback cannot undo an earlier launch. */
  failure(err: unknown): unknown {
    if (!(err instanceof Error)) return err;
    if (!this.lastFailure)
      return this.attempts.length ? Object.assign(err, { attempts: this.attempts }) : err;
    const refused = (err as FailureTelemetry).finishedReason === "not_started";
    if (refused) this.lastFailure.message += "\nFallback unavailable. " + err.message;
    const meta = {
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      attempts: this.attempts,
      usage: this.usage,
      usageKnown: this.known,
      numTurns: this.turns,
    };
    if (err instanceof NotRepeatedError && err.cause instanceof Error)
      Object.assign(err.cause, meta);
    return Object.assign(refused ? this.lastFailure : err, meta);
  }

  exhausted(message: string): Error | undefined {
    if (!this.lastFailure) return undefined;
    this.lastFailure.message += "\n" + message;
    return this.lastFailure;
  }
}
