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
import type { LiveRunTracker } from "./live-runs.js";
import type { Effort, ModelRegistry } from "./models.js";
import { formatDuration, QuotaError } from "./quota.js";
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
  req: DelegationRequest;
  prompt: string;
  route: Route;
  runId: string;
  onSessionId: (id: string) => void;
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
  prompt: string,
  model: string | undefined,
  effort: Effort | undefined,
  attempts: string[],
  note: string | undefined,
  runId: string,
  onSessionId: (id: string) => void,
  writeConfinement?: WriteConfinementSpec,
  onUpstreamAlive?: () => void,
  onChildSpawn?: (info: { pid: number; pgid?: number; logPath: string }) => void,
  onScrubbedOutput?: (text: string) => void,
): Promise<Delegation> {
  if (req.conversationId) await host.warm.invalidate(req.conversationId);
  host.ledger.assertWithinBudget();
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
      confinement: host.deps.confinement,
      timing: host.deps.timing,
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
      ...(attributedModel ? { model: attributedModel } : {}),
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

async function runAttemptLoop(host: AttemptHost, input: AttemptInput): Promise<Delegation> {
  const {
    req,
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
  const attempts: string[] = [];
  const retryDelayMs = host.deps.timing?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const recordFailedSpend = (model: string | undefined, err: unknown, id?: string, tool?: string) =>
    recordFailedAttemptSpend(host.ledger, model, err, id, tool);

  if (warmEligible(host, req)) {
    const knownModel = host.lookupConversationModel(req.conversationId);
    if (!req.fanoutParent) {
      host.liveRuns.update(runId, { warm: true, ...(knownModel ? { model: knownModel } : {}) });
    }
    const lease = await host.upstream.admit(req.signal);
    let warmResult: Delegation | null;
    try {
      warmResult = await runWarmAttempt(req, prompt, {
        cfg: host.cfg,
        confinement: host.deps.confinement,
        warm: host.warm,
        ledger: host.ledger,
        knownModel,
        runId,
        attempts,
        onSessionId,
        finish: (partial) => finishDelegation(host.cfg, partial, onScrubbedOutput),
        recordQuotaCooldown: (m, r, msg) => host.inventory.recordQuotaCooldown(m, r, msg),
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
    const pinned = i === 0 && req.model !== undefined && req.modelOrigin !== "automatic";
    const cooling = model && !pinned ? await host.inventory.coolingFor(model) : undefined;
    if (cooling !== undefined) {
      attempts.push(`${model}: ${cooling}`);
      continue;
    }
    let retriedNetwork = false;
    while (true) {
      // Outside the try: a run the breaker refuses never started, so it is final.
      const lease = await host.upstream.admit(req.signal);
      try {
        if (!req.fanoutParent) {
          host.liveRuns.update(runId, {
            warm: false,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          });
        }
        const result = await runOnce(
          host,
          req,
          prompt,
          model,
          effort,
          attempts,
          route.note,
          runId,
          onSessionId,
          writeConfinement,
          () => host.upstream.recordHealthy(),
          onChildSpawn,
          onScrubbedOutput,
        );
        // A run cut off at its deadline says nothing about the upstream.
        if (!result.timedOut) host.upstream.recordHealthy();
        return result;
      } catch (err) {
        host.upstream.recordOutcome(err);
        // Free the probe slot now before awaiting cooldown/fingerprint/backoff.
        lease.release();
        const attributed = model ?? host.lookupConversationModel(req.conversationId);
        recordFailedSpend(attributed, err, runId, req.tool.name);
        const quota =
          err instanceof QuotaError || (err instanceof AgyFailure && err.policy.failover);
        const network = err instanceof AgyFailure && err.kind === "network";
        const invalidModel = err instanceof AgyFailure && err.kind === "invalid_model";
        if (!quota && !network && !invalidModel) throw err;

        const treeMoved = readOnlyPlan ? treeChanged(before, await fingerprint()) : false;
        const repeatable = canSafelyRepeat(err, readOnlyPlan, treeMoved, readOnlyEnforced);
        let budgetAllowsRetry = true;
        if (repeatable) {
          try {
            host.ledger.assertWithinBudget();
          } catch {
            budgetAllowsRetry = false;
          }
        }

        if (quota && attributed) {
          const reset = err instanceof QuotaError ? err.resetSeconds : undefined;
          await host.inventory.recordQuotaCooldown(attributed, reset, (err as Error).message);
          if (!repeatable) {
            throw new NotRepeatedError(err as Error, "failed over to the next model");
          }
          if (!budgetAllowsRetry) throw err;
          attempts.push(
            `${attributed}: quota exhausted${reset !== undefined ? ` (resets in ${formatDuration(reset)})` : ""}`,
          );
          if (route.candidates.length === 1) throw err;
          break;
        }
        if (network) {
          if (!repeatable) throw new NotRepeatedError(err, "retried");
          if (!budgetAllowsRetry || retriedNetwork) throw err;
          retriedNetwork = true;
          attempts.push(`${model ?? "default"}: transient network error; retried once`);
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

  throw markNotStarted(
    new Error(
      `All candidate models are quota-exhausted or cooling down:\n` +
        `${attempts.map((a) => `- ${a}`).join("\n")}\n` +
        `Retry after the quota resets, or pass an explicit \`model\`.`,
    ),
  );
}

/** Runs warm/candidate attempts and invalidates cached models on auth or retired-model failures. */
export async function executeAttemptWithRefresh(
  host: AttemptHost,
  input: AttemptInput,
): Promise<Delegation> {
  try {
    return await runAttemptLoop(host, input);
  } catch (err) {
    const cause = err instanceof NotRepeatedError ? err.cause : err;
    if (
      cause instanceof AgyFailure &&
      (cause.kind === "invalid_model" || cause.kind === "unauthenticated")
    ) {
      host.models.invalidate();
    }
    throw err;
  }
}
