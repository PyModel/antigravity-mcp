import type { Delegation, DelegationRequest } from "./delegation-types.js";
import { completedFromFanout, type LiveRunTracker } from "./live-runs.js";
import type { ModelRegistry } from "./models.js";
import type { ProgressNotificationUpdate } from "./progress.js";
import { prepareFanoutLegs, type FanoutLeg } from "./routing.js";

/** Wraps a delegation request's `onProgress` to feed LiveRunTracker unconditionally. */
export function wrapTrackedProgress(
  req: DelegationRequest,
  liveRuns: LiveRunTracker,
  runId: string,
): (p: ProgressNotificationUpdate) => void {
  const parent = req.fanoutParent;
  return (p) => {
    if (parent) {
      liveRuns.updateFanoutLeg(parent.runId, parent.legIndex, {
        ...(p.model ? { model: p.model } : {}),
        state: "running",
        stepIndex: p.stepIndex,
        stepType: p.stepType,
        tokens: p.tokens,
        rawText: p.text,
      });
      const snapRun = liveRuns.activeRuns().find((r) => r.runId === parent.runId);
      req.onProgress?.({
        ...p,
        legLabel: parent.legLabel,
        completedLegs: snapRun?.fanout?.completed ?? 0,
        totalLegs: parent.totalLegs,
      });
      return;
    }
    liveRuns.update(runId, {
      ...(p.model ? { model: p.model } : {}),
      state: "running",
      stepIndex: p.stepIndex,
      stepType: p.stepType,
      tokens: p.tokens,
      rawText: p.text,
    });
    req.onProgress?.(p);
  };
}

/**
 * Orchestrates `delegate_many` fan-out legs while keeping a single parent entry
 * in `LiveRunTracker` updated with per-leg state, steps, tokens, and outcomes.
 */
export async function executeFanout(params: {
  req: DelegationRequest;
  legs: FanoutLeg[];
  models: ModelRegistry;
  liveRuns: LiveRunTracker;
  now: () => number;
  runLeg: (legReq: DelegationRequest) => Promise<Delegation>;
}): Promise<{ label: string; delegation?: Delegation; error?: string }[]> {
  const { req, legs, models, liveRuns, now, runLeg } = params;
  const prepared = await prepareFanoutLegs(legs, req.effort, models);
  const startedAt = now();
  const fanoutRunId = liveRuns.start({
    tool: req.tool.name,
    mode: "plan",
    fanoutLegs: prepared.map((l) => ({
      label: l.label,
      ...(l.model ? { model: l.model } : {}),
    })),
  });
  const results = await Promise.all(
    prepared.map(async (leg, legIndex) => {
      if (leg.automatic && !leg.model) {
        const msg = "Not offered in the current model inventory; skipped without dispatch.";
        liveRuns.updateFanoutLeg(fanoutRunId, legIndex, { state: "error", error: msg });
        return { label: leg.label, error: msg };
      }
      try {
        const {
          tasks: _tasks,
          models: _models,
          ...singleArgs
        } = req.args as Record<string, unknown>;
        const delegation = await runLeg({
          ...req,
          fanoutParent: {
            runId: fanoutRunId,
            legIndex,
            legLabel: leg.label,
            totalLegs: prepared.length,
          },
          ...(leg.model ? { model: leg.model } : {}),
          ...(leg.model
            ? { modelOrigin: leg.automatic ? ("automatic" as const) : ("explicit" as const) }
            : {}),
          // The model is now a canonical fixed variant. Its tier was already
          // reconciled above; a second inherited effort must not re-tier it.
          ...(leg.model ? { effort: undefined } : {}),
          // `!== undefined`, not truthiness: an empty task used to fall back to
          // the joined prompt of every task, running all the others again.
          ...(leg.prompt !== undefined ? { args: { ...singleArgs, prompt: leg.prompt } } : {}),
        });
        liveRuns.updateFanoutLeg(fanoutRunId, legIndex, {
          ...(delegation.model ? { model: delegation.model } : {}),
          state: delegation.timedOut ? "timed_out" : "done",
          tokens: delegation.usage.totalTokens,
        });
        return { label: leg.label, delegation };
      } catch (err) {
        const message = (err as Error).message;
        liveRuns.updateFanoutLeg(fanoutRunId, legIndex, { state: "error", error: message });
        return { label: leg.label, error: message };
      }
    }),
  );
  liveRuns.finish(fanoutRunId, {
    ...completedFromFanout(req.tool.name, results),
    startedAt,
  });
  return results;
}
