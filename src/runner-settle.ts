import type { Config } from "./config.js";
import { redact } from "./egress.js";
import { EMPTY_USAGE, type AgyEnvelope, type AgyUsage } from "./envelope.js";
import {
  AgyFailure,
  classifyRun,
  classifyTimedOutCause,
  isPrintTimeoutDetails,
  parseAgyError,
  PRINT_TIMEOUT_BANNER_RE,
  type OutputLimitError,
} from "./failure.js";
import { detectQuota, QuotaError } from "./quota.js";
import { clipPartialOutput } from "./runner-args.js";
import type { RunRequest, RunResult } from "./runner.js";

export interface SettleRunInput {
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
  let { timedOut, earlyQuotaFailure } = input;
  const details = parseAgyError(finished.stderr);
  const partialMeta = answer ? { partialOutput: clipPartialOutput(answer, cfg.redact) } : {};
  const sessionMeta =
    conversationId || req.conversationId
      ? { conversationId: conversationId ?? req.conversationId }
      : {};
  const envelopeTurns = envelope
    ? { numTurns: envelope.numTurns, deniedActions: envelope.deniedActions }
    : {};

  if (outputFailure || input.treeKillUnconfirmed) {
    const failure =
      outputFailure ??
      Object.assign(
        new AgyFailure(
          "agy_error",
          "Child process termination unconfirmed. Inspect the workspace before retrying.",
          req.model,
        ),
        { finishedReason: "interrupted" },
      );
    throw Object.assign(failure, {
      ...(input.treeKillUnconfirmed ? { treeKillUnconfirmed: true } : {}),
      ...(spent ? { usage: spent } : {}),
      ...(details ? { details } : {}),
      usageKnown: envelope?.usageKnown ?? false,
      ...partialMeta,
      ...(outputFailure ? sessionMeta : conversationId ? { conversationId } : {}),
      ...envelopeTurns,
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
        ...(spent ? { usage: spent } : {}),
        usageKnown: Boolean(envelope?.usageKnown),
        ...partialMeta,
        ...sessionMeta,
        finishedReason: "token_budget_exceeded",
        ...envelopeTurns,
      },
    );
  }
  if (earlyAuthFailure) throw earlyAuthFailure;

  // Cached reads are billed separately and may be nonzero even with a zero total.
  const noSpend = !spent || Object.values(spent).every((count) => count === 0);
  const envelopeZeroTurn =
    envelope !== null &&
    envelope.numTurnsKnown === true &&
    envelope.numTurns === 0 &&
    envelope.deniedActions.length === 0 &&
    envelope.structuredOutput === undefined &&
    !anyNonUserStep &&
    !answer &&
    noSpend;
  const earlyQuotaZeroTurn =
    envelope === null &&
    outputFormat === "stream-json" &&
    !upstreamAlive &&
    !anyNonUserStep &&
    modelSteps === 0 &&
    !answer &&
    noSpend;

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
  if (idleStalled && !earlyQuotaFailure && input.quotaStallActive) {
    const info = detectQuota(trailingLog) ?? {};
    earlyQuotaFailure = Object.assign(new QuotaError(req.model, info), {
      finishedReason: "quota_stall",
    });
  }
  if (earlyQuotaFailure) {
    const zeroTurn = envelopeZeroTurn || earlyQuotaZeroTurn;
    const zeroMeta = { noExecution: zeroTurn, ...(!envelope && zeroTurn ? { numTurns: 0 } : {}) };
    throw Object.assign(earlyQuotaFailure, {
      ...(spent ? { usage: spent } : {}),
      usageKnown: Boolean(envelope?.usageKnown) || zeroTurn,
      ...partialMeta,
      ...sessionMeta,
      ...envelopeTurns,
      ...zeroMeta,
    });
  }
  let finishedReason = envelope?.finishedReason;
  if (!finishedReason) {
    if (idleStalled) finishedReason = "idle_stall";
    else if (
      PRINT_TIMEOUT_BANNER_RE.test(finished.stderr) ||
      isPrintTimeoutDetails(details) ||
      timedOut
    ) {
      finishedReason = "print_timeout";
    }
  }
  if (finishedReason === "print_timeout") timedOut = true;

  const throwClassified = (failure: { kind: AgyFailure["kind"]; message: string }): never => {
    const quota =
      failure.kind === "quota"
        ? detectQuota(`${trailingLog}\n${finished.stderr}\n${envelope?.error ?? ""}`)
        : null;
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
      ...(spent ? { usage: spent } : {}),
      ...(details ? { details } : {}),
      usageKnown: Boolean(envelope?.usageKnown) || zeroTurn,
      ...partialMeta,
      ...(resumable ? { conversationId: resumable } : {}),
      ...(finishedReason ? { finishedReason } : {}),
      ...envelopeTurns,
      ...zeroMeta,
      ...(envelope?.structuredOutput === undefined
        ? {}
        : { structuredOutput: envelope.structuredOutput }),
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
        ...(spent ? { usage: spent } : {}),
        usageKnown: Boolean(envelope?.usageKnown),
        ...partialMeta,
        ...sessionMeta,
        finishedReason: "idle_stall",
        ...envelopeTurns,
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
