import {
  buildRunCheckpoint,
  hasMidRunWork,
  isPauseAbortReason,
  shouldPauseOnFailure,
} from "./checkpoint.js";
import { NotRepeatedError } from "./delegation-types.js";
import { redact, redactDeep } from "./egress.js";
import { AgyFailure, type FailureKind } from "./failure.js";
import { sanitizeRunTitle } from "./live-runs.js";
import { QuotaError } from "./quota.js";
import {
  isTerminalState,
  type RunRecord,
  type SeatbeltDenial,
  type WriteSummary,
} from "./run-store.js";

/** Maximum tail characters kept for streaming `partialOutput` in memory, on disk, and in `get_run`. */
export const MAX_PARTIAL_OUTPUT_CHARS = 16_000;

/** Redacts before slicing so a credential straddling the tail boundary never leaks. */
export function clipPartialOutput(
  text: string,
  redactOutput: boolean,
  maxChars = MAX_PARTIAL_OUTPUT_CHARS,
): string {
  const safe = redactOutput ? redact(text).text : text;
  return safe.length > maxChars ? safe.slice(-maxChars) : safe;
}

/** Scrubs secrets and ANSI/control sequences from every persisted field of a `RunRecord`. */
export function scrubRunRecord(rec: RunRecord, redactOutput: boolean): RunRecord {
  const scrubText = (text: string | undefined): string | undefined =>
    text === undefined ? undefined : redactOutput ? redact(text).text : text;
  const safeTitle = sanitizeRunTitle(rec.title, redactOutput);
  return {
    ...rec,
    ...(rec.title !== undefined ? { title: safeTitle } : {}),
    ...(rec.output !== undefined ? { output: scrubText(rec.output) } : {}),
    ...(rec.partialOutput !== undefined ? { partialOutput: scrubText(rec.partialOutput) } : {}),
    ...(rec.error !== undefined ? { error: scrubText(rec.error) } : {}),
    ...(rec.outputError !== undefined ? { outputError: scrubText(rec.outputError) } : {}),
    ...(rec.writeSummary &&
    redactOutput &&
    (rec.writeSummary.git || rec.writeSummary.seatbeltDenials?.length)
      ? {
          writeSummary: {
            ...rec.writeSummary,
            ...(rec.writeSummary.git
              ? {
                  git: {
                    ...rec.writeSummary.git,
                    ...(rec.writeSummary.git.commits
                      ? {
                          commits: rec.writeSummary.git.commits.map((c) => ({
                            sha: c.sha,
                            subject: scrubText(c.subject)!,
                          })),
                        }
                      : {}),
                    ...(rec.writeSummary.git.diffStat !== undefined
                      ? { diffStat: scrubText(rec.writeSummary.git.diffStat)! }
                      : {}),
                    ...(rec.writeSummary.git.porcelain
                      ? {
                          porcelain: rec.writeSummary.git.porcelain.map((l) => scrubText(l)!),
                        }
                      : {}),
                  },
                }
              : {}),
            ...(rec.writeSummary.seatbeltDenials?.length
              ? {
                  seatbeltDenials: rec.writeSummary.seatbeltDenials.map((d) => ({
                    ...d,
                    path: scrubText(d.path)!,
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(rec.seatbeltDenials?.length && redactOutput
      ? {
          seatbeltDenials: rec.seatbeltDenials.map((d) => ({
            ...d,
            path: scrubText(d.path)!,
          })),
        }
      : {}),
    ...(rec.structuredOutput !== undefined && redactOutput
      ? { structuredOutput: redactDeep(rec.structuredOutput).value }
      : {}),
    // A leg's provider error is scrubbed in its own record; the parent's copy
    // in the fan-out summary must be scrubbed too before it reaches disk.
    ...(rec.fanout
      ? {
          fanout: {
            ...rec.fanout,
            legs: rec.fanout.legs.map((leg) =>
              leg.error !== undefined ? { ...leg, error: scrubText(leg.error)! } : leg,
            ),
          },
        }
      : {}),
  };
}

export type SettledFailureError = Error & {
  cause?: Error & Record<string, unknown>;
  model?: string;
  effort?: string;
  treeKillUnconfirmed?: boolean;
  attempts?: string[];
  conversationId?: string;
  partialOutput?: string;
  finishedReason?: string;
  usage?: RunRecord["usage"];
  usageKnown?: boolean;
  numTurns?: number;
  deniedActions?: RunRecord["deniedActions"];
  seatbeltDenials?: SeatbeltDenial[];
  structuredOutput?: unknown;
  writeSummary?: WriteSummary;
  outputPath?: string;
  outputBytes?: number;
  outputError?: string;
};

/**
 * Applies a rejected delegation error to `record` in place, transitioning to
 * `paused`, `cancelled`, or `failed` as appropriate and preserving partial
 * output, usage, write/git summaries, and checkpoint metadata.
 *
 * Returns `{ dirty, alreadyTerminal }` so `RunManager` knows whether to persist.
 */
export function applyFailureToRecord(params: {
  record: RunRecord;
  err: unknown;
  signal: AbortSignal;
  now: number;
  redactOutput: boolean;
}): { dirty: boolean; alreadyTerminal: boolean; error: SettledFailureError } {
  const { record, err, signal, now, redactOutput } = params;
  const e = err as SettledFailureError;
  const applyOutputFile = () => {
    if (typeof e.outputPath === "string") record.outputPath = e.outputPath;
    if (typeof e.outputBytes === "number") record.outputBytes = e.outputBytes;
    if (typeof e.outputError === "string") record.outputError = e.outputError;
  };
  if (isTerminalState(record.state)) {
    let dirty = false;
    if (e.treeKillUnconfirmed || e.cause?.treeKillUnconfirmed === true) {
      record.treeKillUnconfirmed = true;
      dirty = true;
    }
    if (e.outputPath || e.outputError) {
      applyOutputFile();
      dirty = true;
    }
    if (e.writeSummary && !record.writeSummary) {
      record.writeSummary = e.writeSummary;
      dirty = true;
    }
    if (e.seatbeltDenials?.length && !record.seatbeltDenials) {
      record.seatbeltDenials = e.seatbeltDenials;
      dirty = true;
    }
    return { dirty, alreadyTerminal: true, error: e };
  }

  const cause = (e.cause ?? e) as Record<string, unknown>;
  const wasPaused = isPauseAbortReason(signal.reason);
  const wasCancelled =
    !wasPaused &&
    (signal.aborted || e.name === "AbortError" || /cancelled by client/i.test(e.message ?? ""));
  record.finishedAt = now;
  record.error = e.message || String(err);
  delete record.childPid;
  delete record.childPgid;
  delete record.childLogPath;

  const typedCause = e instanceof NotRepeatedError ? e.cause : e;
  const failureKind: FailureKind | undefined =
    typedCause instanceof QuotaError
      ? "quota"
      : typedCause instanceof AgyFailure
        ? typedCause.kind
        : undefined;
  if (failureKind) record.failureKind = failureKind;
  if (e.model && record.model !== e.model) delete record.effort;
  if (e.model) record.model = e.model;
  if (e.effort) record.effort = e.effort;
  if (e.attempts?.length) record.attempts = e.attempts;
  if (e.treeKillUnconfirmed || cause.treeKillUnconfirmed) record.treeKillUnconfirmed = true;
  if (e instanceof NotRepeatedError) record.replayRefused = true;
  if (typeof cause.conversationId === "string" && cause.conversationId) {
    record.sessionId = cause.conversationId;
  } else if (e.conversationId) {
    record.sessionId = e.conversationId;
  }
  if (failureKind === "session_not_found") {
    record.requestedSessionId ??= record.sessionId;
    delete record.sessionId;
  }
  if (typeof cause.partialOutput === "string" && cause.partialOutput) {
    record.partialOutput = clipPartialOutput(cause.partialOutput, redactOutput);
  } else if (e.partialOutput) {
    record.partialOutput = clipPartialOutput(e.partialOutput, redactOutput);
  }
  if (typeof cause.finishedReason === "string") {
    record.finishedReason = cause.finishedReason;
  } else if (e.finishedReason) {
    record.finishedReason = e.finishedReason;
  } else if (!wasPaused && !wasCancelled && record.startedAt === undefined) {
    record.finishedReason = "not_started";
  }
  if (e.usage) {
    record.usage = e.usage;
  } else if (cause.usage && typeof cause.usage === "object") {
    record.usage = cause.usage as RunRecord["usage"];
  } else if (record.liveUsage) {
    record.usage = record.liveUsage;
    record.usageKnown = false;
  }
  delete record.liveUsage;
  delete record.liveSteps;
  if (typeof e.usageKnown === "boolean") record.usageKnown = e.usageKnown;
  else if (typeof cause.usageKnown === "boolean") record.usageKnown = cause.usageKnown;
  if (typeof e.numTurns === "number") record.numTurns = e.numTurns;
  else if (typeof cause.numTurns === "number") record.numTurns = cause.numTurns;
  if (Array.isArray(cause.deniedActions) && cause.deniedActions.length) {
    record.deniedActions = cause.deniedActions as RunRecord["deniedActions"];
  } else if (Array.isArray(e.deniedActions) && e.deniedActions.length) {
    record.deniedActions = e.deniedActions;
  }
  if (cause.structuredOutput !== undefined) {
    record.structuredOutput = cause.structuredOutput;
  } else if (e.structuredOutput !== undefined) {
    record.structuredOutput = e.structuredOutput;
  }
  if (e.writeSummary) record.writeSummary = e.writeSummary;
  if (e.seatbeltDenials?.length) record.seatbeltDenials = e.seatbeltDenials;
  applyOutputFile();

  const hasWork = hasMidRunWork({
    lastStep: record.lastStep,
    totalTokens: record.usage?.totalTokens,
    partialOutput: record.partialOutput,
    hasWriteSummary: Boolean(record.writeSummary),
    failureKind,
  });
  const isFanout = record.fanoutParent === true || Boolean(record.fanout);
  const pauseDecision =
    wasPaused && !record.treeKillUnconfirmed && !isFanout
      ? { pause: true as const, reason: "paused_by_caller" }
      : !wasCancelled && !wasPaused
        ? shouldPauseOnFailure({
            failureKind,
            finishedReason: record.finishedReason,
            startedAt: record.startedAt,
            hasWork,
            replayRefused: e instanceof NotRepeatedError,
            treeKillUnconfirmed: Boolean(record.treeKillUnconfirmed),
            fanoutParent: isFanout,
          })
        : { pause: false as const };
  record.state = pauseDecision.pause
    ? "paused"
    : wasCancelled || (wasPaused && isFanout)
      ? "cancelled"
      : "failed";
  if (pauseDecision.pause) {
    record.finishedReason ??= pauseDecision.reason;
    const prevCp = record.checkpoint;
    const built = buildRunCheckpoint({
      capturedAt: record.finishedAt,
      reason: pauseDecision.reason,
      ...(prevCp?.saved !== undefined ? { saved: prevCp.saved } : {}),
      record,
    });
    record.checkpoint = {
      ...built,
      turnCount: Math.max(prevCp?.turnCount ?? 0, built.turnCount, hasWork ? 1 : 0),
      hasBrief: Boolean(prevCp?.hasBrief || built.hasBrief),
    };
  } else if (record.checkpoint) {
    record.checkpoint = {
      ...record.checkpoint,
      capturedAt: record.finishedAt,
      reason: failureKind ?? record.finishedReason ?? record.state,
      resumable: !record.treeKillUnconfirmed && !isFanout,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.model ? { model: record.model } : {}),
    };
  }
  return { dirty: true, alreadyTerminal: false, error: e };
}
