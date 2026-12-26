import type { Config } from "./config.js";
import { redact } from "./egress.js";
import { EMPTY_USAGE, type AgyEnvelope, type AgyUsage } from "./envelope.js";
import {
  AgyFailure,
  classifyRun,
  classifyTimedOutCause,
  parseAgyError,
  reportsPrintTimeout,
  type OutputLimitError,
} from "./failure.js";
import { detectQuota, QuotaError, type QuotaResetTimes } from "./quota.js";
import { clipPartialOutput } from "./runner-args.js";
import type { RunRequest, RunResult } from "./runner.js";

export interface SettleRunInput {
  malformedStream: boolean;
  duplicateResult: boolean;
  cancelled: boolean;
  treeKillUnconfirmed: boolean;
  req: RunRequest;
  cfg: Config;
  outputFormat: "json" | "stream-json" | undefined;
  finished: { stdout: string; stderr: string; code: number | null };
  envelope: AgyEnvelope | null;
  answer: string;
  spent: AgyUsage | undefined;
  conversationId: string | undefined;
  trailingLog: string;
  resetTimes: QuotaResetTimes;
  timedOut: boolean;
  tokenBudgetExceeded: boolean;
  budgetHit: "tokens" | "cache_read" | undefined;
  idleStalled: boolean;
  idleStallMs: number | undefined;
  earlyAuthFailure: AgyFailure | undefined;
  authLineSeen: string | undefined;
  earlyQuotaFailure: QuotaError | undefined;
  quotaStallActive: boolean;
  outputFailure: OutputLimitError | undefined;
  upstreamAlive: boolean;
  anyNonUserStep: boolean;
  modelSteps: number;
}

/**
 * Classifies a completed/stopped `agy` child process into a `RunResult` or
 * structured `AgyFailure` / `QuotaError` / `OutputLimitError`.
 */
export function settleRunResult(input: SettleRunInput): RunResult {
  const {
    req,
    cfg,
    outputFormat,
    finished,
    envelope,
    answer,
    spent,
    conversationId,
    trailingLog,
    tokenBudgetExceeded,
    budgetHit,
    idleStalled,
    idleStallMs,
    earlyAuthFailure,
    authLineSeen,
    outputFailure,
    upstreamAlive,
    anyNonUserStep,
    modelSteps,
  } = input;
  let { timedOut } = input;
  const { earlyQuotaFailure } = input;
  const terminalQuota = () =>
    detectQuota(trailingLog, finished.stderr, envelope?.error, input.resetTimes);
  const details = parseAgyError(finished.stderr);
  const partialMeta = answer ? { partialOutput: clipPartialOutput(answer, cfg.redact) } : {};
  const sessionMeta =
    conversationId || req.conversationId
      ? { conversationId: conversationId ?? req.conversationId }
      : {};
  const envelopeTurns = envelope
    ? { numTurns: envelope.numTurns, deniedActions: envelope.deniedActions }
    : {};

  const stoppedMeta = {
    ...(spent ? { usage: spent } : {}),
    ...(details ? { details } : {}),
    usageKnown: envelope?.usageKnown ?? false,
    ...partialMeta,
    ...envelopeTurns,
    ...(envelope?.structuredOutput === undefined
      ? {}
      : { structuredOutput: envelope.structuredOutput }),
  };

  if (outputFailure || input.treeKillUnconfirmed || input.cancelled) {
    const failure =
      outputFailure ??
      Object.assign(
        new AgyFailure(
          "agy_error",
          input.treeKillUnconfirmed
            ? "Child process termination unconfirmed. Inspect the workspace before retrying."
            : "agy run cancelled by client.",
          req.model,
        ),
        { finishedReason: "interrupted" },
      );
    throw Object.assign(failure, {
      ...(input.treeKillUnconfirmed ? { treeKillUnconfirmed: true } : {}),
      ...stoppedMeta,
      ...(outputFailure || input.cancelled || conversationId ? sessionMeta : {}),
    });
  }

  if (tokenBudgetExceeded) {
    // agy can report a total without its parts; zeros would then be wrong.
    const split =
      spent && spent.inputTokens + spent.outputTokens > 0
        ? `: ${spent.inputTokens} input, ${spent.outputTokens} output`
        : "";
    const what =
      budgetHit === "cache_read"
        ? `Per-call cached-read budget exceeded (${spent?.cacheReadTokens ?? 0} >= ${req.maxCacheReadTokens} cache read tokens). `
        : `Per-call token budget exceeded (${spent?.totalTokens ?? 0} >= ${req.maxTokens} tokens${split}). The budget counts input and output; raise max_tokens, or AGY_MAX_TOKENS_PER_RUN when the call sets no max_tokens. `;
    throw Object.assign(
      new AgyFailure(
        "agy_error",
        `${what}agy was stopped early; partial output and session id are preserved below.`,
        req.model,
      ),
      {
        ...stoppedMeta,
        ...sessionMeta,
        finishedReason: "token_budget_exceeded",
      },
    );
  }

  // Cached reads are billed separately and may be nonzero even with a zero total.
  const noWork =
    !input.malformedStream &&
    !anyNonUserStep &&
    !upstreamAlive &&
    modelSteps === 0 &&
    !answer &&
    (!spent || Object.values(spent).every((count) => count === 0)) &&
    !envelope?.numTurns &&
    !envelope?.deniedActions.length &&
    envelope?.structuredOutput === undefined;
  if (earlyAuthFailure) {
    // An init event on its own does not establish a resumable conversation.
    if (noWork) throw earlyAuthFailure;
    throw Object.assign(earlyAuthFailure, stoppedMeta, sessionMeta);
  }
  const envelopeZeroTurn = noWork && envelope?.numTurnsKnown === true && envelope.numTurns === 0;
  const earlyQuotaZeroTurn = noWork && envelope === null && outputFormat === "stream-json";

  // If idle_timeout_sec / AGY_IDLE_STALL_SEC fired before authStallMs or quotaStallMs,
  // resolve the underlying auth/quota failure so cooldowns, failover, and sign-in advice still trigger (`S9`).
  if (
    idleStalled &&
    outputFormat === "stream-json" &&
    authLineSeen &&
    !upstreamAlive &&
    !anyNonUserStep &&
    modelSteps === 0 &&
    !answer
  ) {
    const shown = (cfg.redact ? redact(authLineSeen).text : authLineSeen).trim().slice(0, 300);
    throw Object.assign(
      new AgyFailure(
        "unauthenticated",
        `agy reported an authentication failure before stalling: ${shown}`,
        req.model,
      ),
      {
        ...(spent ? { usage: spent } : {}),
        usageKnown: Boolean(envelope?.usageKnown) || envelopeZeroTurn || earlyQuotaZeroTurn,
        ...partialMeta,
        ...sessionMeta,
        finishedReason: "idle_stall",
      },
    );
  }
  if (earlyQuotaFailure || (idleStalled && input.quotaStallActive)) {
    const info = terminalQuota();
    const failure = earlyQuotaFailure?.withReset(info) ?? new QuotaError(req.model, info ?? {});
    const zeroTurn = envelopeZeroTurn || earlyQuotaZeroTurn;
    const zeroMeta = { noExecution: zeroTurn, ...(!envelope && zeroTurn ? { numTurns: 0 } : {}) };
    throw Object.assign(failure, {
      finishedReason: failure.finishedReason ?? "quota_stall",
      ...stoppedMeta,
      ...sessionMeta,
      usageKnown: stoppedMeta.usageKnown || zeroTurn,
      ...zeroMeta,
    });
  }
  let finishedReason = envelope?.finishedReason;
  if (!finishedReason) {
    if (idleStalled) finishedReason = "idle_stall";
    else if (timedOut || reportsPrintTimeout(envelope, finished.stderr)) {
      finishedReason = "print_timeout";
    }
  }
  if (finishedReason === "print_timeout") timedOut = true;

  const throwClassified = (failure: { kind: AgyFailure["kind"]; message: string }): never => {
    const quota = failure.kind === "quota" ? terminalQuota() : null;
    const quotaErr = quota ? new QuotaError(req.model, quota) : null;
    if (quotaErr && failure.message && !quotaErr.message.includes(failure.message)) {
      // Redact before slicing: a cut through a key leaves a fragment no rule matches (EGR-9).
      const message = cfg.redact ? redact(failure.message).text : failure.message;
      const detail = message.length > 500 ? `${message.slice(0, 500)}…` : message;
      quotaErr.message = `${quotaErr.message} (${detail})`;
    }
    const resumable = failure.kind === "session_not_found" ? undefined : conversationId;
    const zeroTurn = envelopeZeroTurn || (idleStalled && earlyQuotaZeroTurn);
    const zeroMeta = { noExecution: zeroTurn, ...(!envelope && zeroTurn ? { numTurns: 0 } : {}) };
    throw Object.assign(quotaErr ?? new AgyFailure(failure.kind, failure.message, req.model), {
      ...stoppedMeta,
      usageKnown: stoppedMeta.usageKnown || zeroTurn,
      ...(resumable ? { conversationId: resumable } : {}),
      ...(finishedReason ? { finishedReason } : {}),
      ...zeroMeta,
    });
  };

  if (idleStalled) {
    const stallCause = classifyTimedOutCause({
      envelope,
      stderr: finished.stderr,
      ...(upstreamAlive || anyNonUserStep ? {} : { trailingLog }),
    });
    if (stallCause) throwClassified(stallCause);
    const label =
      req.idleStallSec === undefined
        ? `${Math.round((idleStallMs ?? 0) / 1000)}s`
        : `${req.idleStallSec}s`;
    throw Object.assign(
      new AgyFailure(
        "agy_error",
        `Run stalled with no stdout, stderr, or log activity for ${label} (idle_timeout_sec / AGY_IDLE_STALL_SEC). ` +
          "agy was stopped; partial output and session id are preserved below.",
        req.model,
      ),
      {
        ...stoppedMeta,
        ...sessionMeta,
        finishedReason: "idle_stall",
      },
    );
  }

  if (timedOut) {
    // Only scan the historical run log for a timeout cause when no model step
    // ever arrived; an active run that hit its deadline must not be hijacked by
    // an older recovered network/429 blip in trailingLog.
    const timeoutCause = classifyTimedOutCause({
      envelope,
      stderr: finished.stderr,
      ...(upstreamAlive || anyNonUserStep ? {} : { trailingLog }),
    });
    if (timeoutCause) throwClassified(timeoutCause);
  } else {
    const failure = classifyRun({
      envelope,
      exitCode: finished.code,
      stderr: finished.stderr,
      ...(outputFormat ? {} : { stdout: answer }),
    });
    if (failure) throwClassified(failure);
    if (outputFormat && !envelope) {
      throw Object.assign(
        new AgyFailure("agy_error", "agy exited without a complete result envelope.", req.model),
        {
          ...(spent ? { usage: spent } : {}),
          ...partialMeta,
          ...(conversationId ? { conversationId } : {}),
          finishedReason: "missing_result",
          usageKnown: false,
        },
      );
    }
  }

  // Keep a classified terminal error (including its cooldown) above. A
  // conflicting success cannot establish that this one-shot run completed.
  if (input.duplicateResult) {
    throw Object.assign(
      new AgyFailure(
        "agy_error",
        "agy returned multiple terminal results. Check the run before retrying.",
        req.model,
      ),
      {
        ...stoppedMeta,
        ...sessionMeta,
        noExecution: false,
        usageKnown: false,
        finishedReason: "duplicate_result",
      },
    );
  }
  return {
    output: answer,
    ...(conversationId ? { conversationId } : {}),
    deniedActions: envelope?.deniedActions ?? [],
    usage: spent ?? EMPTY_USAGE,
    usageKnown: envelope?.usageKnown ?? false,
    ...(envelope && envelope.structuredOutput !== undefined
      ? { structuredOutput: envelope.structuredOutput }
      : {}),
    numTurns: envelope?.numTurns ?? 0,
    timedOut,
    ...(finishedReason ? { finishedReason } : {}),
  };
}
