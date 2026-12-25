import type { Config } from "./config.js";
import type { Confinement } from "./confine.js";
import { EMPTY_USAGE } from "./envelope.js";
import {
  AgyFailure,
  classifyRun,
  classifyTimedOutCause,
  isPrintTimeoutDetails,
  markNotStarted,
  parseAgyError,
  PRINT_TIMEOUT_BANNER_RE,
} from "./failure.js";
import { detectQuota, QuotaError } from "./quota.js";
import { clipPartialOutput } from "./runner-args.js";
import type { UsageLedger } from "./usage.js";
import { WarmSessions, WarmTimeout, WarmUnavailable } from "./warm.js";
import { confineTargetsFor, dirsForRequest } from "./delegation-policy.js";
import { NotRepeatedError, type Delegation, type DelegationRequest } from "./delegation-types.js";

function continuationOf(
  requested: string | undefined,
  reported: string | undefined,
): Pick<Delegation, "continuation"> {
  if (requested === undefined || reported === undefined) return {};
  return { continuation: { requested, resumed: requested === reported } };
}

export interface WarmAttemptContext {
  cfg: Config;
  confinement?: Confinement;
  warm: WarmSessions;
  env?: Record<string, string>;
  remainingMs: () => number;
  ledger: UsageLedger;
  knownModel?: string;
  runId: string;
  attempts: string[];
  onSessionId: (id: string) => void;
  finish: (partial: Omit<Delegation, "redactions" | "truncatedFrom">) => Delegation;
  recordQuotaCooldown: (
    model: string,
    resetSeconds: number | undefined,
    errorMessage: string,
  ) => Promise<void>;
  recordFailedSpend: (
    model: string | undefined,
    err: unknown,
    runId?: string,
    tool?: string,
  ) => void;
}

/**
 * Attempts to answer a read-only follow-up on a resident warm agy session.
 * Returns `Delegation` if handled, or `null` when warm is unavailable and the
 * caller should fall back to a fresh cold agy process.
 */
export async function runWarmAttempt(
  req: DelegationRequest,
  prompt: string,
  ctx: WarmAttemptContext,
): Promise<Delegation | null> {
  const conversationId = req.conversationId!;
  const { knownModel, runId, attempts } = ctx;
  let usageRecorded = false;
  try {
    ctx.ledger.assertWithinBudget();
    const { confineTo, confineOpts } = confineTargetsFor(req, ctx.cfg, ctx.confinement);
    const dirs = [...new Set([...dirsForRequest(req), ...(req.writableDirs ?? [])])];
    const envelope = await ctx.warm.turn(conversationId, req.cwd, prompt, {
      timeoutMs: req.timeoutSec * 1000,
      remainingMs: ctx.remainingMs,
      ...(ctx.env ? { env: ctx.env } : {}),
      ...(req.client?.env ? { baseEnv: req.client.env } : {}),
      dirs,
      slashCommands: req.slashCommands,
      ...(req.agent ? { agent: req.agent } : {}),
      ...(req.remoteAgent !== undefined ? { remoteAgent: req.remoteAgent } : {}),
      sandbox: req.sandbox,
      ...(confineTo ? { confineTo } : {}),
      ...(confineOpts ? { confineOpts } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      ...(req.onProgress
        ? {
            onProgress: (text: string, meta) =>
              req.onProgress?.({
                text,
                stepIndex: meta?.stepIndex ?? 0,
                stepType: meta?.stepType || "agent_response",
                tokens: meta?.tokens ?? 0,
                ...(meta?.usage ? { usage: meta.usage } : {}),
                ...(meta?.modelSteps !== undefined ? { modelSteps: meta.modelSteps } : {}),
                ...(knownModel ? { model: knownModel } : {}),
              }),
          }
        : {}),
    });
    ctx.ledger.record(knownModel, envelope.usage, envelope.usageKnown, {
      runId,
      tool: req.tool.name,
      reason: envelope.finishedReason ?? "warm turn omitted complete usage block",
    });
    usageRecorded = true;
    const warmStderr = envelope.stderr ?? "";
    const warmDetails = parseAgyError(warmStderr);
    const isPrintTimeout =
      envelope.finishedReason === "print_timeout" ||
      PRINT_TIMEOUT_BANNER_RE.test(warmStderr) ||
      isPrintTimeoutDetails(warmDetails);
    const warmFinishedReason =
      envelope.finishedReason ?? (isPrintTimeout ? "print_timeout" : undefined);
    const warmText = envelope.response.trim() || envelope.streamedText?.trim() || "";
    const classified = isPrintTimeout
      ? classifyTimedOutCause({
          envelope,
          stderr: warmStderr,
          ...((envelope.streamedSteps ?? 0) > 0 ? {} : { trailingLog: envelope.quotaLog }),
        })
      : classifyRun({ envelope, exitCode: 0, stderr: warmStderr });
    if (!classified) {
      const sid = envelope.conversationId ?? conversationId;
      ctx.onSessionId(sid);
      return ctx.finish({
        output: warmText,
        ...(knownModel ? { model: knownModel } : {}),
        attempts,
        sessionId: sid,
        ...continuationOf(conversationId, envelope.conversationId),
        timedOut: isPrintTimeout,
        ...(warmFinishedReason ? { finishedReason: warmFinishedReason } : {}),
        deniedActions: envelope.deniedActions,
        usage: envelope.usage,
        usageKnown: envelope.usageKnown,
        ...(envelope.structuredOutput !== undefined
          ? { structuredOutput: envelope.structuredOutput }
          : {}),
        numTurns: envelope.numTurns,
        warm: true,
      });
    }
    const details = warmDetails;
    const quotaInfo =
      classified.kind === "quota"
        ? detectQuota(`${envelope.quotaLog ?? ""}\n${warmStderr}\n${envelope.error ?? ""}`)
        : null;
    const failure = quotaInfo
      ? new QuotaError(knownModel, quotaInfo)
      : new AgyFailure(
          classified.kind,
          classified.message || "The resident agy session did not complete.",
          knownModel,
        );
    Object.assign(failure, {
      usage: envelope.usage,
      usageKnown: envelope.usageKnown,
      ...(details ? { details } : {}),
      ...(warmText ? { partialOutput: clipPartialOutput(warmText, ctx.cfg.redact) } : {}),
      ...(classified.kind !== "session_not_found"
        ? { conversationId: envelope.conversationId ?? conversationId }
        : {}),
      finishedReason: warmFinishedReason,
      numTurns: envelope.numTurns,
      deniedActions: envelope.deniedActions,
      structuredOutput: envelope.structuredOutput,
    });
    await ctx.warm.invalidate(conversationId);
    if (classified.kind === "session_not_found") {
      throw failure;
    }
    if (classified.kind === "quota" && knownModel) {
      await ctx.recordQuotaCooldown(knownModel, quotaInfo?.resetSeconds, failure.message);
    }
    throw new NotRepeatedError(
      failure,
      classified.kind === "quota" ? "failed over to the next model" : "retried",
    );
  } catch (err) {
    if (err instanceof WarmTimeout) {
      // Streamed steps can carry only some counters: a timed-out turn's usage is
      // never complete, so it must not pass a budget check as known.
      ctx.ledger.record(knownModel, err.usage ?? EMPTY_USAGE, false, {
        runId,
        tool: req.tool.name,
        reason: "warm session turn timed out before complete usage",
      });
      const cause = classifyTimedOutCause({
        envelope: null,
        stderr: err.stderr ?? "",
        ...((err.steps ?? 0) > 0 ? {} : { trailingLog: err.log }),
      });
      if (cause) {
        const timeoutDetails = err.stderr ? parseAgyError(err.stderr) : undefined;
        const quotaInfo =
          cause.kind === "quota" ? detectQuota(`${err.log ?? ""}\n${err.stderr ?? ""}`) : null;
        const failure = quotaInfo
          ? new QuotaError(knownModel, quotaInfo)
          : new AgyFailure(cause.kind, cause.message, knownModel);
        Object.assign(failure, {
          ...(err.usage ? { usage: err.usage } : {}),
          ...(timeoutDetails ? { details: timeoutDetails } : {}),
          usageKnown: false,
          ...(err.text ? { partialOutput: clipPartialOutput(err.text, ctx.cfg.redact) } : {}),
          conversationId: err.conversationId ?? conversationId,
          finishedReason: err.finishedReason ?? "print_timeout",
          ...(err.numTurns !== undefined ? { numTurns: err.numTurns } : {}),
          ...(err.deniedActions ? { deniedActions: err.deniedActions } : {}),
        });
        if (cause.kind === "quota" && knownModel) {
          await ctx.recordQuotaCooldown(knownModel, quotaInfo?.resetSeconds, failure.message);
        }
        throw new NotRepeatedError(
          failure,
          cause.kind === "quota" ? "failed over to the next model" : "retried",
        );
      }
      return ctx.finish({
        output: err.text.trim(),
        ...(knownModel ? { model: knownModel } : {}),
        attempts,
        sessionId: err.conversationId ?? conversationId,
        timedOut: true,
        finishedReason: err.finishedReason ?? "print_timeout",
        deniedActions: err.deniedActions ?? [],
        usage: err.usage ?? EMPTY_USAGE,
        usageKnown: false,
        numTurns: err.numTurns ?? 0,
        warm: true,
      });
    }
    if (err instanceof WarmUnavailable) {
      if (ctx.remainingMs() <= 0) throw markNotStarted(err);
      attempts.push(`warm session unavailable (${err.message}); ran a fresh agy process`);
      return null;
    }
    if (!usageRecorded) ctx.recordFailedSpend(knownModel, err, runId, req.tool.name);
    throw err;
  }
}
