import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";

export interface StepUpdateInput {
  stepIndex: number;
  hasStepIndex: boolean;
  stepType: string;
  textDelta: string;
  usage?: AgyUsage;
}

export interface ObservedStepProgress {
  isModelStep: boolean;
  modelSteps: number;
  modelEvents: number;
  usage: AgyUsage | undefined;
}

function addUsageCounters(a: AgyUsage, b: AgyUsage): AgyUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** Per-turn delta between cumulative `result.usage` totals in a warm session. */
export function usageDelta(now: AgyUsage, before: AgyUsage): AgyUsage {
  const d = (a: number, b: number) => Math.max(0, a - b);
  return {
    inputTokens: d(now.inputTokens, before.inputTokens),
    outputTokens: d(now.outputTokens, before.outputTokens),
    thinkingTokens: d(now.thinkingTokens, before.thinkingTokens),
    cacheReadTokens: d(now.cacheReadTokens, before.cacheReadTokens),
    totalTokens: d(now.totalTokens, before.totalTokens),
  };
}

/**
 * Tracks distinct model steps and cumulative turn usage across `agy
 * --output-format stream-json` `step_update` events.
 *
 * Verified against live `agy 1.6.4` (both cold and warm multi-turn streams):
 * - One model step streams many `step_update` frames sharing `step_index`.
 *   Counting distinct `step_index` values keeps `liveSteps` accurate while
 *   `modelEvents` still advances on every chunk so quota-stall detection
 *   disarms if a retry resumes streaming within the same step.
 * - `step_update.usage` is per-step (NOT cumulative across steps or prior warm
 *   turns), whereas `result.usage` is cumulative across the whole conversation.
 *   Keying usage by `step_index` replaces intra-step snapshots and sums across
 *   distinct steps so live usage and mid-stream budget caps see full spend.
 */
export class StreamProgressTracker {
  private readonly seenModelSteps = new Set<number>();
  private unindexedSteps = 0;
  private modelEventCount = 0;
  private readonly usageByStep = new Map<number, AgyUsage>();
  private unindexedUsage: AgyUsage | undefined;
  private cachedUsage: AgyUsage | undefined;

  observeStep(ev: StepUpdateInput): ObservedStepProgress {
    const isModelStep = ev.stepType !== "user_input" && Boolean(ev.textDelta || ev.usage);
    if (isModelStep) {
      this.modelEventCount += 1;
      if (ev.hasStepIndex) {
        this.seenModelSteps.add(ev.stepIndex);
      } else {
        this.unindexedSteps += 1;
      }
    }
    if (ev.usage) {
      if (ev.hasStepIndex) {
        this.usageByStep.set(ev.stepIndex, ev.usage);
      } else {
        this.unindexedUsage = this.unindexedUsage
          ? addUsageCounters(this.unindexedUsage, ev.usage)
          : { ...ev.usage };
      }
      this.cachedUsage = this.sumUsage();
    }
    return {
      isModelStep,
      modelSteps: this.modelSteps,
      modelEvents: this.modelEventCount,
      usage: this.cachedUsage,
    };
  }

  get modelSteps(): number {
    return this.seenModelSteps.size + this.unindexedSteps;
  }

  get modelEvents(): number {
    return this.modelEventCount;
  }

  get usage(): AgyUsage | undefined {
    return this.cachedUsage;
  }

  private sumUsage(): AgyUsage {
    const sum: AgyUsage = { ...EMPTY_USAGE };
    for (const u of this.usageByStep.values()) {
      sum.inputTokens += u.inputTokens;
      sum.outputTokens += u.outputTokens;
      sum.thinkingTokens += u.thinkingTokens;
      sum.cacheReadTokens += u.cacheReadTokens;
      sum.totalTokens += u.totalTokens;
    }
    if (this.unindexedUsage) {
      sum.inputTokens += this.unindexedUsage.inputTokens;
      sum.outputTokens += this.unindexedUsage.outputTokens;
      sum.thinkingTokens += this.unindexedUsage.thinkingTokens;
      sum.cacheReadTokens += this.unindexedUsage.cacheReadTokens;
      sum.totalTokens += this.unindexedUsage.totalTokens;
    }
    return sum;
  }
}
