import { AttemptBudget, type ExecutionDeadline } from "./attempt-budget.js";
import type { Capabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import type { WriteConfinementSpec } from "./confine.js";
import {
  buildRunAgyRequest,
  finishDelegation,
  recordFailedAttemptSpend,
} from "./delegation-policy.js";
import type { QuotaInventory } from "./delegation-quota.js";
import {
  canSafelyRepeat,
  continuationOf,
  NotRepeatedError,
  waitRetryBackoff,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
} from "./delegation-types.js";
import { runWarmAttempt } from "./delegation-warm.js";
import { AgyFailure, markNotStarted } from "./failure.js";
import { effortFromModel, type LiveRunTracker } from "./live-runs.js";
import type { Effort, ModelRegistry } from "./models.js";
import { formatDuration, QuotaError, type QuotaObservation } from "./quota.js";
import type { Route } from "./routing.js";
import { runAgy, type AgyProcess } from "./runner.js";
import { modeFor } from "./tools.js";
import type { UpstreamBreaker } from "./upstream-breaker.js";
import type { UsageLedger } from "./usage.js";
import type { WarmSessions } from "./warm.js";
import { treeChanged, type TreeSnapshot } from "./worktree.js";

const DEFAULT_RETRY_DELAY_MS = 500;

export interface AttemptHost {
  readonly cfg: Config;
  readonly caps: Capabilities;
  readonly deps: DelegationDeps;
  readonly models: ModelRegistry;
  readonly ledger: UsageLedger;
  readonly warm: WarmSessions;
  readonly live: Set<AgyProcess>;
  readonly liveRuns: LiveRunTracker;
  readonly inventory: QuotaInventory;
  readonly upstream: UpstreamBreaker;
  childEnv(): Record<string, string>;
  lookupConversationModel(conversationId: string | undefined): string | undefined;
  rememberConversationModel(conversationId: string | undefined, model: string | undefined): void;
}

export interface AttemptInput {
  deadline: ExecutionDeadline;
  req: DelegationRequest;
  prompt: string;
  route: Route;
  runId: string;
  onSessionId: (id: string) => void;
  /** An attempt failed. Another one can follow, in a session of its own. */
  onAttemptEnded?: () => void;
  onModelChange?: (model?: string, effort?: string) => void;
  networkRetry?: { used: boolean };
  readOnlyPlan: boolean;
  readOnlyEnforced: boolean;
  before: TreeSnapshot;
  fingerprint: () => Promise<TreeSnapshot>;
  writeConfinement?: WriteConfinementSpec;
  onChildSpawn?: (info: { pid: number; pgid?: number; logPath: string }) => void;
  onScrubbedOutput?: (text: string) => void;
}

function warmEligible(host: AttemptHost, req: DelegationRequest): boolean {
  return (
    host.warm.enabled &&
    req.conversationId !== undefined &&
    !req.jsonSchema &&
    !req.model &&
    !req.effort &&
    !req.maxTokens &&
    !req.maxCacheReadTokens &&
    !req.idleTimeoutSec &&
    modeFor(req.tool, req.write) === "plan"
  );
}

async function runOnce(
  host: AttemptHost,
  req: DelegationRequest,
  deadline: ExecutionDeadline,
  prompt: string,
  model: string | undefined,
  effort: Effort | undefined,
  attempts: string[],
  note: string | undefined,
  runId: string,
  onSessionId: (id: string) => void,
  writeConfinement: WriteConfinementSpec | undefined,
  onBeforeSettlement: () => void,
  onUpstreamAlive?: () => void,
  onChildSpawn?: (info: { pid: number; pgid?: number; logPath: string }) => void,
  onScrubbedOutput?: (text: string) => void,
): Promise<Delegation> {
  const result = await runAgy(
    buildRunAgyRequest({
      req,
      prompt,
      model,
      effort,
      cfg: host.cfg,
      confinement: host.deps.confinement,
      env: host.childEnv(),
      onSessionId,
      writeConfinement,
      onUpstreamAlive,
      onChildSpawn,
    }),
    host.cfg,
    host.caps,
    {
      spawn: host.deps.spawn,
      onBeforeSettlement,
      resetTimes: host.inventory.resetTimes(),
      confinement: host.deps.confinement,
      timing: host.deps.timing,
      remainingMs: () => deadline.remainingMs(),
      track: (proc) => {
        host.live.add(proc);
        return () => host.live.delete(proc);
      },
    },
  );

  const attributedModel =
    model ??
    host.lookupConversationModel(result.conversationId) ??
    host.lookupConversationModel(req.conversationId);
  host.ledger.record(attributedModel, result.usage, result.usageKnown, {
    runId,
    tool: req.tool.name,
    reason: result.timedOut
      ? "timed out before complete usage envelope"
      : (result.finishedReason ?? "agy did not return complete usage fields"),
  });
  host.rememberConversationModel(result.conversationId ?? req.conversationId, attributedModel);
  if (!result.timedOut && attributedModel) host.inventory.clearModelCooldown(attributedModel);
  return finishDelegation(
    host.cfg,
    {
      output: result.output,
      ...(attributedModel
        ? { model: attributedModel, effort: effort ?? effortFromModel(attributedModel) }
        : {}),
      attempts,
      ...(note ? { note } : {}),
      ...(result.conversationId ? { sessionId: result.conversationId } : {}),
      ...continuationOf(req.conversationId, result.conversationId),
      timedOut: result.timedOut,
      ...(result.finishedReason ? { finishedReason: result.finishedReason } : {}),
      deniedActions: result.deniedActions,
      usage: result.usage,
      usageKnown: result.usageKnown,
      ...(result.structuredOutput !== undefined
        ? { structuredOutput: result.structuredOutput }
        : {}),
      numTurns: result.numTurns,
      warm: false,
    },
    onScrubbedOutput,
  );
}

async function runAttemptLoop(
  host: AttemptHost,
  input: AttemptInput,
  budget: AttemptBudget,
): Promise<Delegation> {
  const {
    req,
    deadline,
    prompt,
    route,
    runId,
    onSessionId,
    readOnlyPlan,
    readOnlyEnforced,
    before,
    fingerprint,
    writeConfinement,
    onChildSpawn,
    onScrubbedOutput,
  } = input;
  const { attempts } = budget;
  const networkRetry = input.networkRetry ?? { used: false };
  const retryDelayMs = host.deps.timing?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const recordFailedSpend = (model: string | undefined, err: unknown, id?: string, tool?: string) =>
    recordFailedAttemptSpend(host.ledger, model, err, id, tool);

  // Observe each attempt before shutdown drains, log collection or
  // filesystem checks can let another successful run clear the same model.
  let observation: QuotaObservation | undefined;
  const observeQuota = () => {
    observation ??= host.inventory.observeQuota();
  };
  const quotaBudget = {
    signal: req.signal,
    remainingMs: () => deadline.remainingMs(),
  };
  // Keep the failure time and clear ordering independent of the selected reset.
  const origin = (error: Error) =>
    observation && error instanceof QuotaError && error.resetAt !== undefined
      ? { ...observation, resetAt: error.resetAt }
      : observation;

  if (warmEligible(host, req)) {
    const knownModel = host.lookupConversationModel(req.conversationId);
    if (!req.fanoutParent) {
      host.liveRuns.update(runId, { warm: true, ...(knownModel ? { model: knownModel } : {}) });
    }
    const lease = await host.upstream.admit(req.signal, deadline.admissionLimitMs());
    let warmResult: Delegation | null;
    try {
      warmResult = await runWarmAttempt(budget.nextRequest(), prompt, {
        cfg: host.cfg,
        confinement: host.deps.confinement,
        warm: host.warm,
        env: host.childEnv(),
        remainingMs: () => deadline.remainingMs(),
        ledger: host.ledger,
        knownModel,
        runId,
        attempts,
        onSessionId,
        finish: (partial) => finishDelegation(host.cfg, partial, onScrubbedOutput),
        observeQuota,
        resetTimes: host.inventory.resetTimes(),
        recordQuotaCooldown: (model, error) =>
          host.inventory.recordQuotaCooldown(
            model,
            error instanceof QuotaError ? error.resetSeconds : undefined,
            error.message,
            quotaBudget,
            origin(error),
          ),
        recordFailedSpend,
      });
    } catch (err) {
      host.upstream.recordOutcome(err instanceof NotRepeatedError ? err.cause : err);
      throw err;
    } finally {
      lease.release();
    }
    if (warmResult) {
      if (!warmResult.timedOut) {
        host.upstream.recordHealthy();
        if (warmResult.model) host.inventory.clearModelCooldown(warmResult.model);
      }
      return warmResult;
    }
  }

  for (const [i, { model, effort }] of route.candidates.entries()) {
    const pinned =
      i === 0 &&
      req.modelOrigin !== "automatic" &&
      (req.model !== undefined || (model && route.savedPin === model));
    const cooling = model && !pinned ? await host.inventory.coolingFor(model) : undefined;
    if (cooling !== undefined) {
      attempts.push(`${model}: ${cooling}`);
      continue;
    }
    let retrying = false;
    while (true) {
      // Do not charge a refused launch to the model or to the usage ledger.
      const lease = await host.upstream.admit(req.signal, deadline.admissionLimitMs());
      let started = false;
      try {
        if (req.conversationId) await host.warm.invalidate(req.conversationId);
        host.ledger.assertWithinBudget();
        const remaining = budget.nextRequest();
        const actualEffort = effort ?? effortFromModel(model);
        if (model && i > 0) input.onModelChange?.(model, actualEffort);
        if (!req.fanoutParent) {
          host.liveRuns.update(runId, {
            warm: false,
            ...(model ? { model } : {}),
            ...(actualEffort ? { effort: actualEffort } : {}),
          });
        } else if (model) {
          host.liveRuns.updateFanoutLeg(req.fanoutParent.runId, req.fanoutParent.legIndex, {
            model,
          });
        }
        if (retrying) attempts[attempts.length - 1] += "; retried once";
        started = true;
        observation = undefined;
        const result = await runOnce(
          host,
          remaining,
          deadline,
          prompt,
          model,
          effort,
          attempts,
          route.note,
          runId,
          onSessionId,
          writeConfinement,
          observeQuota,
          () => host.upstream.recordHealthy(),
          onChildSpawn,
          onScrubbedOutput,
        );
        // A run cut off at its deadline says nothing about the upstream.
        if (!result.timedOut) host.upstream.recordHealthy();
        return budget.success(result);
      } catch (err) {
        if (!started) throw err;
        input.onAttemptEnded?.();
        host.upstream.recordOutcome(err);
        // Free the probe slot now before awaiting cooldown/fingerprint/backoff.
        lease.release();
        const attributed = model ?? host.lookupConversationModel(req.conversationId);
        recordFailedSpend(attributed, err, runId, req.tool.name);
        budget.recordFailure(err, attributed, effort);
        const quota =
          err instanceof QuotaError || (err instanceof AgyFailure && err.policy.failover);
        const network = err instanceof AgyFailure && err.kind === "network";
        const invalidModel = err instanceof AgyFailure && err.kind === "invalid_model";
        if (!quota && !network && !invalidModel) throw err;

        const reset = err instanceof QuotaError ? err.resetSeconds : undefined;
        const cooldown =
          quota && attributed
            ? host.inventory.beginQuotaCooldown(
                attributed,
                reset,
                err.message,
                origin(err),
                readOnlyPlan,
              )
            : undefined;
        let treeMoved: boolean | undefined = false;
        try {
          if (readOnlyPlan) treeMoved = treeChanged(before, await fingerprint());
        } finally {
          // The cache can be inside the protected tree. Publish only after measuring it.
          cooldown?.publish?.();
        }
        // Only the runner sees silent tool steps. Counters alone cannot authorize another write.
        const repeatable =
          (readOnlyPlan || ("noExecution" in err && err.noExecution === true)) &&
          canSafelyRepeat(err, readOnlyPlan, treeMoved, readOnlyEnforced);
        let budgetAllowsRetry = budget.canRetry();
        if (repeatable) {
          try {
            host.ledger.assertWithinBudget();
          } catch {
            budgetAllowsRetry = false;
          }
        }

        if (cooldown) {
          await cooldown.refresh(quotaBudget);
          if (!repeatable) {
            throw new NotRepeatedError(err as Error, "failed over to the next model");
          }
          if (!budgetAllowsRetry || req.signal?.aborted || !budget.canRetry()) throw err;
          attempts.push(
            `${attributed}: quota exhausted${reset !== undefined ? ` (resets in ${formatDuration(reset)})` : ""}`,
          );
          if (route.candidates.length === 1) throw err;
          break;
        }
        if (network) {
          if (!repeatable) throw new NotRepeatedError(err, "retried");
          if (!budgetAllowsRetry || networkRetry.used || !budget.canRetry(retryDelayMs)) throw err;
          networkRetry.used = true;
          retrying = true;
          attempts.push(`${model ?? "default"}: transient network error`);
          await waitRetryBackoff(retryDelayMs, req.signal);
          continue;
        }
        if (invalidModel) {
          host.models.invalidate();
          if (!repeatable) throw new NotRepeatedError(err, "retried");
          if (!budgetAllowsRetry) throw err;
          if (i + 1 < route.candidates.length) {
            attempts.push(`${model ?? "default"}: model unavailable; fell back`);
            break;
          }
          throw err;
        }
        throw err;
      } finally {
        lease.release();
      }
    }
  }

  const message =
    `All candidate models are quota-exhausted or cooling down:\n` +
    `${attempts.map((a) => `- ${a}`).join("\n")}\n` +
    `Retry after the quota resets, or pass an explicit \`model\`.`;
  throw budget.exhausted(message) ?? markNotStarted(new Error(message));
}

/** Runs warm/candidate attempts and invalidates cached models/quota on auth or retired-model failures. */
export async function executeAttemptWithRefresh(
  host: AttemptHost,
  input: AttemptInput,
): Promise<Delegation> {
  const budget = new AttemptBudget(input.req, input.deadline);
  try {
    return await runAttemptLoop(host, input, budget);
  } catch (err) {
    const cause = err instanceof NotRepeatedError ? err.cause : err;
    if (cause instanceof AgyFailure) {
      if (cause.kind === "invalid_model" || cause.kind === "unauthenticated") {
        host.models.invalidate();
      }
      if (cause.kind === "unauthenticated") {
        host.inventory.invalidateQuota();
      }
    }
    throw budget.failure(err);
  }
}
