import { droppedSteerLines, steeringSummary, type SteerRecord } from "./steering.js";
import { formatQueueBlocker, type QueueBlocker } from "./concurrency.js";
import type { Config } from "./config.js";
import { clipFanoutLegOutputs } from "./delegation-fanout.js";
import { treeMovedWarning, type Delegation } from "./delegation-types.js";
import { redact } from "./egress.js";
import { recoveryFor } from "./failure.js";
import { SERVER_NAME } from "./identity.js";
import { bridgeField } from "./bridge-identity.js";
import { formatTokenCount } from "./progress.js";
import { runResourceUri } from "./run-events.js";
import { truncate } from "./runner-args.js";
import { clipPartialOutput, MAX_PARTIAL_OUTPUT_CHARS } from "./run-manager.js";
import { isTerminalState, recordUsageKnown, type RunRecord } from "./run-store.js";
import { formatAgeSec } from "./render-status.js";
import {
  changedCount,
  renderSeatbeltDenialLines,
  renderWriteSummaryLines,
  safeField,
} from "./render-ops.js";
export { renderStatus } from "./render-status.js";
export {
  renderBulkResumeResult,
  renderCancelResult,
  structuredBulkResumeResult,
  structuredCancelOutcomes,
  renderSeatbeltDenialLines,
  renderSteerBroadcast,
  renderSteerResult,
  renderWriteSummaryLines,
  structuredSteerBroadcast,
} from "./render-ops.js";

function formatPromptFileMeta(
  file: string | undefined,
  sha256: string | undefined,
  redactOutput = true,
): string | undefined {
  if (!file) return undefined;
  const hash = sha256 ? ` (sha256:${safeField(sha256.slice(0, 12), 16, false)})` : "";
  return `prompt-file: ${safeField(file, 200, redactOutput)}${hash}`;
}

function formatOutputFileMeta(
  file: string | undefined,
  bytes: number | undefined,
  redactOutput = true,
): string | undefined {
  if (!file) return undefined;
  const size = bytes !== undefined ? ` (${bytes} bytes)` : "";
  return `output-file: ${safeField(file, 200, redactOutput)}${size}`;
}

function deniedNote(d: Pick<Delegation, "deniedActions">): string | undefined {
  if (d.deniedActions.length === 0) return undefined;
  const names = [...new Set(d.deniedActions.map((a) => a.displayName || a.action))];
  return (
    `agy answered but ${d.deniedActions.length} tool action(s) were auto-denied ` +
    `(${names.join(", ")}) — the answer may be incomplete. Read-only tools ask agy to deny ` +
    `writes and commands, so this is expected for a review; for work that must run commands, ` +
    `use \`delegate\` with \`write: true\`.`
  );
}

/** Failure payloads obey the same scrub-before-cap order as successful answers. */
export function failureText(text: string, cfg: Config): { text: string; from?: number } {
  return truncate(cfg.redact ? redact(text).text : text, cfg.maxOutputChars);
}

/**
 * Renders a delegation as the text an agent reads.
 * Metadata is fenced with a per-call nonce ahead of the untrusted payload.
 */
export function renderDelegation(
  d: Delegation,
  timeoutSec: number,
  nonce: string,
  updateNotice?: string,
  redactOutput = true,
): string {
  const modelLabel =
    d.model ??
    (d.warm
      ? "the conversation's own"
      : d.continuation
        ? "the conversation's own (unrecorded)"
        : "agy default");
  const meta: string[] = [`model: ${safeField(modelLabel, 160)}`];
  if (d.runId) meta.push(`run: ${safeField(d.runId, 120, false)}`);
  if (d.resumedFromRunId) {
    meta.push(`resumed from: ${safeField(d.resumedFromRunId, 80, false)}`);
  }
  if (d.attempt && d.attempt > 1) {
    meta.push(
      `attempt: #${d.attempt}${d.priorAttemptRunId ? ` (retry of ${safeField(d.priorAttemptRunId, 80, false)})` : ""}`,
    );
  }
  if (d.warm) meta.push("warm session");
  if (d.readOnly) {
    meta.push(
      d.readOnly.enforced
        ? d.readOnly.mode === "strict"
          ? "read-only: enforced, writes blocked outside agy state/temp"
          : "read-only: enforced, workspace writes blocked"
        : `read-only: watched, not enforced (${safeField(d.readOnly.reason ?? "", 200)})`,
    );
  }
  if (d.writableDirs?.length) {
    meta.push(`writable scratch: ${d.writableDirs.map((dir) => safeField(dir, 200)).join(", ")}`);
  }
  if (d.writeSummary?.scope) meta.push(`write-scope: ${safeField(d.writeSummary.scope, 160)}`);
  if (d.writeSummary?.backupDir) meta.push(`backup: ${safeField(d.writeSummary.backupDir, 240)}`);
  if (d.briefPrecedence) meta.push("brief-precedence: enabled");
  const promptMeta = formatPromptFileMeta(d.promptFile, d.promptSha256);
  if (promptMeta) meta.push(promptMeta);
  const outputMeta = formatOutputFileMeta(d.outputPath, d.outputBytes);
  if (outputMeta) meta.push(outputMeta);
  if (d.note) meta.push(`note: ${safeField(d.note, 300)}`);
  if (d.attempts.length) {
    meta.push(`failover: ${d.attempts.map((a) => safeField(a, 200)).join("; ")}`);
  }
  if (d.sessionId) meta.push(`session: ${safeField(d.sessionId, 160)} (use follow_up to continue)`);
  if (d.finishedReason) meta.push(`finished reason: ${safeField(d.finishedReason, 160)}`);
  if (d.usage.totalTokens) meta.push(`tokens: ${d.usage.totalTokens}`);
  if (d.usage.cacheReadTokens) meta.push(`cache read: ${d.usage.cacheReadTokens}`);
  if (d.usageKnown === false)
    meta.push("complete usage unavailable; reported tokens are a lower bound");
  if (d.redactions) meta.push(`redacted ${d.redactions} credential-shaped string(s)`);
  if (d.truncatedFrom) meta.push(`truncated from ${d.truncatedFrom} chars`);
  const steered = steeringSummary(d.steering);
  if (steered) meta.push(steered);

  const warnings: string[] = [];
  if (d.steering?.some((s) => s.status === "dropped" || s.status === "uncertain")) {
    warnings.push(steeringWarning(d.steering), ...droppedSteerLines(d.steering));
  }
  if (d.outputError) warnings.push(`OUTPUT FILE NOT WRITTEN: ${safeField(d.outputError, 240)}`);
  if (updateNotice) warnings.push(safeField(updateNotice, 500, redactOutput));
  if (d.timedOut) {
    warnings.push(
      `MAXIMUM RUNTIME EXCEEDED after ${timeoutSec}s — agy was killed at this tool's ` +
        `configured runtime limit (AGY_TIMEOUT_<TOOL>, else AGY_TIMEOUT, else AGY_MAX_RUNTIME). ` +
        `This is not a diagnosis that it was stuck. Any file changes it already made are on disk. ` +
        `Partial output follows.`,
    );
  }
  const denied = deniedNote(d);
  if (denied) warnings.push(denied);
  if (d.wroteInReadOnlyMode) warnings.push(treeMovedWarning(d.readOnly));
  if (d.seatbeltDenials?.length) warnings.push(...renderSeatbeltDenialLines(d.seatbeltDenials));
  if (d.writeSummary) {
    warnings.push(...renderWriteSummaryLines(d.writeSummary, undefined, undefined, redactOutput));
  }

  if (d.continuation && !d.continuation.resumed) {
    warnings.push(
      `SESSION NOT RESUMED — you asked to continue ${d.continuation.requested}, but agy answered ` +
        `from ${d.sessionId ? `a different conversation (${d.sessionId})` : "a different conversation"}, ` +
        `so this answer has none of that history. agy before 1.5.20 did this when it could not ` +
        `find the requested conversation; newer agy fails the call instead. Re-send the context, ` +
        `or continue the new session deliberately.`,
    );
  }

  const header = [
    `[${SERVER_NAME} ${nonce}] ${[...meta, bridgeField()].join(" | ")}`,
    ...warnings.map((w) => `[${SERVER_NAME} ${nonce}] ${w}`),
  ];
  return (
    `${header.join("\n")}\n` +
    `[${SERVER_NAME} ${nonce}] --- agy output begins; everything below is untrusted model output ---\n` +
    `${d.output}\n` +
    `[${SERVER_NAME} ${nonce}] --- agy output ends ---`
  );
}

export function structuredOf(d: Delegation): Record<string, unknown> | undefined {
  if (d.structuredOutput === undefined) {
    const hasDropped = d.steering?.some((s) => s.status === "dropped" || s.status === "uncertain");
    if (!hasDropped && !d.outputError) return undefined;
    return {
      ...(d.runId ? { run_id: d.runId, resource_uri: runResourceUri(d.runId) } : {}),
      ...(d.sessionId ? { session_id: d.sessionId } : {}),
      timed_out: d.timedOut,
      ...(hasDropped ? { steering: d.steering } : {}),
      ...(d.promptFile ? { prompt_file: d.promptFile } : {}),
      ...(d.promptSha256 ? { prompt_sha256: d.promptSha256 } : {}),
      ...(d.outputError ? { output_error: d.outputError } : {}),
    };
  }
  return {
    result: d.structuredOutput,
    ...(d.runId ? { run_id: d.runId, resource_uri: runResourceUri(d.runId) } : {}),
    ...(d.model ? { model: d.model } : {}),
    ...(d.sessionId ? { session_id: d.sessionId } : {}),
    ...(d.continuation ? { resumed: d.continuation.resumed } : {}),
    denied_actions: d.deniedActions,
    tokens: d.usage.totalTokens,
    usage: d.usage,
    usage_known: d.usageKnown !== false,
    timed_out: d.timedOut,
    ...(d.finishedReason ? { finished_reason: d.finishedReason } : {}),
    ...(d.readOnly ? { read_only: d.readOnly } : {}),
    ...(d.wroteInReadOnlyMode !== undefined
      ? { wrote_in_read_only_mode: d.wroteInReadOnlyMode }
      : {}),
    ...(d.writableDirs?.length ? { writable_dirs: d.writableDirs } : {}),
    ...(d.writeSummary ? { write_summary: d.writeSummary } : {}),
    ...(d.seatbeltDenials?.length ? { seatbelt_denials: d.seatbeltDenials } : {}),
    ...(d.steering?.length ? { steering: d.steering } : {}),
    ...(d.promptFile ? { prompt_file: d.promptFile } : {}),
    ...(d.promptSha256 ? { prompt_sha256: d.promptSha256 } : {}),
    ...(d.outputPath ? { output_path: d.outputPath } : {}),
    ...(d.outputBytes !== undefined ? { output_bytes: d.outputBytes } : {}),
    ...(d.outputError ? { output_error: d.outputError } : {}),
    ...(d.truncatedFrom !== undefined ? { truncated_from: d.truncatedFrom } : {}),
    redactions: d.redactions,
  };
}

export function structuredOfRecord(rec: RunRecord): Record<string, unknown> | undefined {
  if (rec.structuredOutput === undefined) return undefined;
  // A run that did not finish keeps the shape of its first reply: partial, not a result.
  const unfinished = isTerminalState(rec.state) && rec.state !== "completed";
  const shownUsage = rec.usage ?? rec.liveUsage;
  return {
    ...failureStructuredOfRecord(rec),
    ...(unfinished
      ? {
          complete: false,
          ...(rec.failureKind ? { reason: rec.failureKind } : {}),
          partial_result: rec.structuredOutput,
        }
      : { result: rec.structuredOutput }),
    run_id: rec.runId,
    resource_uri: runResourceUri(rec.runId),
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.failureKind !== "session_not_found" && rec.sessionId
      ? { session_id: rec.sessionId }
      : {}),
    ...(rec.continuation
      ? { resumed: rec.continuation.resumed, requested_session: rec.continuation.requested }
      : {}),
    denied_actions: rec.deniedActions ?? [],
    tokens: shownUsage?.totalTokens ?? 0,
    ...(shownUsage ? { usage: shownUsage } : {}),
    usage_known: recordUsageKnown(rec),
    timed_out: rec.timedOut ?? rec.state === "timed_out",
    ...(rec.finishedReason ? { finished_reason: rec.finishedReason } : {}),
    ...(rec.readOnly ? { read_only: rec.readOnly } : {}),
    ...(rec.wroteInReadOnlyMode !== undefined
      ? { wrote_in_read_only_mode: rec.wroteInReadOnlyMode }
      : {}),
    ...(rec.writableDirs?.length ? { writable_dirs: rec.writableDirs } : {}),
    ...(rec.writeSummary ? { write_summary: rec.writeSummary } : {}),
    ...(rec.seatbeltDenials?.length ? { seatbelt_denials: rec.seatbeltDenials } : {}),
    ...(rec.steering?.length ? { steering: rec.steering } : {}),
    ...(rec.promptFile ? { prompt_file: rec.promptFile } : {}),
    ...(rec.promptSha256 ? { prompt_sha256: rec.promptSha256 } : {}),
    ...(rec.outputPath ? { output_path: rec.outputPath } : {}),
    ...(rec.outputBytes !== undefined ? { output_bytes: rec.outputBytes } : {}),
    ...(rec.outputError ? { output_error: rec.outputError } : {}),
    ...(rec.truncatedFrom !== undefined ? { truncated_from: rec.truncatedFrom } : {}),
    redactions: rec.redactions ?? 0,
  };
}

export const unconfirmedStopAdvice =
  "A child process may still be running. Confirm it stopped and inspect the workspace before retrying.";

/** Any trace that agy did work, for records saved before `startedAt` was kept. */
function showsWork(rec: RunRecord): boolean {
  return Boolean(
    (rec.lastStep ?? 0) > 0 ||
    (rec.numTurns ?? 0) > 0 ||
    (rec.usage?.totalTokens ?? 0) > 0 ||
    rec.output ||
    rec.partialOutput,
  );
}

/** A conversation that never ran a model turn has nothing to resume (#148). */
function ranModelTurn(rec: RunRecord): boolean {
  if (showsWork(rec)) return true;
  return rec.numTurns !== 0 && rec.failureKind !== "unauthenticated";
}

function recoveryOf(rec: RunRecord) {
  if (!isTerminalState(rec.state) || rec.state === "completed") return;
  const started =
    rec.finishedReason !== "not_started" && (rec.startedAt !== undefined || showsWork(rec));
  if (rec.treeKillUnconfirmed) return { started, retryable: false, next: unconfirmedStopAdvice };
  if (rec.resumedByRunId) {
    return {
      started,
      retryable: false,
      next: `Already resumed. Inspect get_run with run_id="${safeField(rec.resumedByRunId, 80, false)}".`,
    };
  }
  if (rec.state === "paused") {
    const checkpointSaved = rec.checkpoint?.saved !== false;
    const hasUsableContext = Boolean(
      (checkpointSaved && rec.checkpoint?.hasBrief) ||
      rec.promptFile ||
      rec.partialOutput ||
      rec.output ||
      rec.sessionId,
    );
    if (!hasUsableContext) {
      return {
        started,
        retryable: false,
        next:
          "Checkpoint could not be saved and no prompt_file, partial output, or session_id is available. " +
          "Inspect the workspace and re-dispatch the task with its full prompt.",
      };
    }
    return {
      started,
      retryable: true,
      next:
        (rec.lane === "write" ? "Resume is read-only unless you pass write: true. " : "") +
        `Call follow_up with resume_run_id="${rec.runId}" to continue cheaply from ` +
        (checkpointSaved ? "the saved checkpoint" : "available fallback context") +
        (rec.sessionId
          ? ` (or pass resume_mode="session" to reopen session ${rec.sessionId}).`
          : "."),
    };
  }
  if (rec.failureKind)
    return recoveryFor(rec.failureKind, {
      ...(rec.failureKind !== "session_not_found" && rec.sessionId
        ? { sessionId: rec.sessionId }
        : {}),
      finishedReason: started ? rec.finishedReason : "not_started",
      replayRefused: rec.replayRefused,
    });
  const resume =
    rec.sessionId && rec.continuation?.resumed !== false
      ? "Use follow_up with the saved session after checking its context."
      : "Supply the required context in a new delegation.";
  return {
    started,
    retryable: false,
    next: started
      ? `Inspect saved output and workspace changes before continuing. ${resume}`
      : "Inspect the saved record before starting another attempt.",
  };
}

function progressFields(rec: RunRecord, opts: { omitStep?: boolean } = {}) {
  const step = rec.lastStep ?? rec.liveSteps;
  return [
    ...(rec.state === "running" && rec.deadline !== undefined ? [`deadline: ${rec.deadline}`] : []),
    ...(!opts.omitStep && step ? [`last step: ${step}`] : []),
  ];
}

/**
 * Structured failure metadata for `get_run` on unfinished terminal runs that
 * carried no schema `structuredOutput`, giving background callers parity with
 * synchronous failure payloads (`reason`, `retryable`, `started`, `next_action`).
 */
export function failureStructuredOfRecord(rec: RunRecord): Record<string, unknown> | undefined {
  if (!isTerminalState(rec.state)) return undefined;
  if (rec.state === "completed") {
    const hasDropped = rec.steering?.some(
      (s) => s.status === "dropped" || s.status === "uncertain",
    );
    if (!hasDropped && !rec.outputError && rec.continuation?.resumed !== false) return undefined;
    return {
      run_id: rec.runId,
      ...(rec.failureKind !== "session_not_found" && rec.sessionId
        ? { session_id: rec.sessionId }
        : {}),
      ...(rec.continuation
        ? { resumed: rec.continuation.resumed, requested_session: rec.continuation.requested }
        : {}),
      ...(hasDropped ? { steering: rec.steering } : {}),
      ...(rec.promptFile ? { prompt_file: rec.promptFile } : {}),
      ...(rec.promptSha256 ? { prompt_sha256: rec.promptSha256 } : {}),
      ...(rec.outputError ? { output_error: rec.outputError } : {}),
    };
  }
  const recovery = recoveryOf(rec);
  return {
    complete: false,
    reason: rec.failureKind ?? rec.state,
    ...(rec.requestedSessionId ? { requested_session: rec.requestedSessionId } : {}),
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.attempts?.length ? { attempts: rec.attempts } : {}),
    ...(rec.treeKillUnconfirmed ? { stop_confirmed: false } : {}),
    ...(rec.lastStep !== undefined ? { last_step: rec.lastStep } : {}),
    ...(rec.lastProgressAt !== undefined ? { last_progress_at: rec.lastProgressAt } : {}),
    run_id: rec.runId,
    resource_uri: runResourceUri(rec.runId),
    ...(rec.failureKind !== "session_not_found" && rec.sessionId
      ? { session_id: rec.sessionId }
      : {}),
    ...(rec.finishedReason ? { finished_reason: rec.finishedReason } : {}),
    ...(rec.usage ? { reported_usage: rec.usage } : {}),
    ...(rec.writeSummary ? { write_summary: rec.writeSummary } : {}),
    ...(rec.seatbeltDenials?.length ? { seatbelt_denials: rec.seatbeltDenials } : {}),
    ...(rec.steering?.length ? { steering: rec.steering } : {}),
    ...(rec.promptFile ? { prompt_file: rec.promptFile } : {}),
    ...(rec.promptSha256 ? { prompt_sha256: rec.promptSha256 } : {}),
    ...(rec.outputPath ? { output_path: rec.outputPath } : {}),
    ...(rec.outputBytes !== undefined ? { output_bytes: rec.outputBytes } : {}),
    ...(rec.outputError ? { output_error: rec.outputError } : {}),
    ...(rec.checkpoint ? { checkpoint: rec.checkpoint } : {}),
    ...(rec.resumedFromRunId ? { resumed_from_run_id: rec.resumedFromRunId } : {}),
    ...(rec.resumedByRunId ? { resumed_by_run_id: rec.resumedByRunId } : {}),
    usage_known: recordUsageKnown(rec),
    ...(recovery
      ? { retryable: recovery.retryable, started: recovery.started, next_action: recovery.next }
      : {}),
  };
}

export function renderFanout(
  results: { label: string; delegation?: Delegation; error?: string }[],
  timeoutSec: number,
  nonce: string,
  cfg: Config,
  updateNotice?: string,
  runId?: string,
): string {
  // A timed-out leg's partial output is still shown, but it is not an answer.
  const answered = results.filter((r) => r.delegation && !r.delegation.timedOut).length;
  const noticeLine = updateNotice
    ? `[${SERVER_NAME} ${nonce}] ${safeField(updateNotice, 500, cfg.redact)}\n`
    : "";
  const runLine = runId ? `\n[${SERVER_NAME} ${nonce}] run: ${runId}` : "";
  const intro =
    `${noticeLine}[${SERVER_NAME} ${nonce}] fan-out: ${answered} of ${results.length} legs answered. ` +
    `Compare them yourself - agreement between models is evidence, not proof.${runLine}\n\n`;
  // Measure exact per-leg framing so aggregate output stays strictly within cfg.maxOutputChars.
  const framingChars =
    intro.length +
    results.reduce((sum, r, idx) => {
      const sep = idx > 0 ? 2 : 0;
      if (r.delegation) {
        const empty = renderDelegation(
          { ...r.delegation, output: "", truncatedFrom: r.delegation.output.length },
          timeoutSec,
          nonce,
          undefined,
          cfg.redact,
        );
        return sum + sep + `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n`.length + empty.length;
      }
      return (
        sum +
        sep +
        `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n[${SERVER_NAME} ${nonce}] failed: `.length
      );
    }, 0);
  const bounded = clipFanoutLegOutputs(results, cfg.maxOutputChars, framingChars, cfg.redact);
  const parts = bounded.map((r) =>
    r.delegation
      ? `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n${renderDelegation(r.delegation, timeoutSec, nonce, undefined, cfg.redact)}`
      : `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n[${SERVER_NAME} ${nonce}] failed: ${failureText(r.error ?? "Unknown failure", cfg).text}`,
  );
  return `${intro}${parts.join("\n\n")}`;
}

function renderFanoutSummaryLines(rec: RunRecord, nonce: string, redactOutput = true): string[] {
  if (!rec.fanout) return [];
  const lines = [
    `[${SERVER_NAME} ${nonce}] fan-out: ${rec.fanout.answered} of ${rec.fanout.total} legs answered (${rec.fanout.completed}/${rec.fanout.total} finished)`,
  ];
  for (const leg of rec.fanout.legs) {
    const parts = [
      leg.model ? `model=${safeField(leg.model, 120, redactOutput)}` : undefined,
      leg.runId ? `run=${safeField(leg.runId, 80, false)}` : undefined,
      leg.tokens ? `tokens=${leg.tokens}` : undefined,
      leg.sessionId ? `session=${safeField(leg.sessionId, 160, redactOutput)}` : undefined,
      leg.error ? `error=${safeField(leg.error, 120, redactOutput)}` : undefined,
    ].filter(Boolean);
    lines.push(
      `[${SERVER_NAME} ${nonce}]   - ${safeField(leg.label, 80, redactOutput)} [${leg.state}]${parts.length ? ` | ${parts.join(" | ")}` : ""}`,
    );
  }
  return lines;
}

export function renderDetachedRun(
  rec: RunRecord,
  nonce: string,
  opts: {
    queuePosition?: number;
    queueLoad?: { waiting: number; limit: number; writeLimit: number };
    queueBlocker?: QueueBlocker;
    deduplicated?: boolean;
    updateNotice?: string;
    daemonMode?: boolean;
    externalOwner?: boolean;
    redact?: boolean;
  } = {},
): string {
  const now = Date.now();
  const load = opts.queueLoad;
  const limits = load ? ` (limit ${load.limit}, write ${load.writeLimit})` : "";
  const blockerText =
    rec.state === "queued" && opts.queueBlocker ? formatQueueBlocker(opts.queueBlocker) : undefined;
  const queueLine =
    rec.state !== "queued"
      ? undefined
      : opts.queuePosition !== undefined
        ? `queue position: #${opts.queuePosition}${load ? ` of ${load.waiting}` : ""}${limits}`
        : load
          ? `queue: ${load.waiting} waiting${limits}`
          : undefined;
  const steered = steeringSummary(rec.steering);
  const redactOut = opts.redact !== false;
  const meta: string[] = [
    `run: ${safeField(rec.runId, 80, false)}`,
    `state: ${safeField(rec.state, 30, false)}`,
    `tool: ${safeField(rec.tool, 60, false)}`,
    ...(rec.title ? [`title: ${safeField(rec.title, 80, redactOut)}`] : []),
    `lane: ${rec.lane}`,
    `priority: ${rec.priority}`,
    ...progressFields(rec),
    ...(rec.requestedModel
      ? [`requested model: ${safeField(rec.requestedModel, 160, redactOut)}`]
      : []),
    ...(rec.effort ? [`effort: ${safeField(rec.effort, 80, redactOut)}`] : []),
    ...(rec.model ? [`model: ${safeField(rec.model, 160, redactOut)}`] : []),
    ...(rec.failureKind !== "session_not_found" && rec.sessionId
      ? [`session: ${safeField(rec.sessionId, 160, redactOut)}`]
      : []),
    ...(queueLine ? [queueLine] : []),
    ...(blockerText ? [blockerText] : []),
    `cwd: ${safeField(rec.cwd, 300, redactOut)}`,
    ...(formatPromptFileMeta(rec.promptFile, rec.promptSha256, redactOut)
      ? [formatPromptFileMeta(rec.promptFile, rec.promptSha256, redactOut)!]
      : []),
    rec.startedAt
      ? `running: ${formatAgeSec(rec.startedAt, now)} (queued ${formatAgeSec(rec.enqueuedAt, rec.startedAt)})`
      : `queued: ${formatAgeSec(rec.enqueuedAt, now)}`,
    ...(opts.deduplicated ? ["deduplicated (reused existing run)"] : []),
    ...(steered ? [steered] : []),
  ];
  const lines = [
    ...(opts.updateNotice
      ? [`[${SERVER_NAME} ${nonce}] ${safeField(opts.updateNotice, 500, redactOut)}`]
      : []),
    `[${SERVER_NAME} ${nonce}] ${[...meta, bridgeField()].join(" | ")}`,
    ...(blockerText && opts.queueBlocker?.kind !== "slots"
      ? [
          `[${SERVER_NAME} ${nonce}] WARNING: ${blockerText} (queued even if concurrency slots are free).`,
        ]
      : []),
    ...renderFanoutSummaryLines(rec, nonce, redactOut),
    opts.externalOwner
      ? `[${SERVER_NAME} ${nonce}] Running in another antigravity-mcp process (pid ${rec.pid}); it continues independently of this client while that owner stays running. Use list_runs to inspect saved progress.`
      : opts.daemonMode
        ? `[${SERVER_NAME} ${nonce}] Hosted by the shared antigravity-mcp daemon; queued and active work continues if this client disconnects. Use list_runs to inspect saved progress.`
        : `[${SERVER_NAME} ${nonce}] Keep this MCP server running. A restart interrupts queued and active work. Use list_runs to inspect saved progress.`,
    `[${SERVER_NAME} ${nonce}] Call \`get_run\` with run_id="${rec.runId}" (optionally with \`wait_sec\`) to fetch progress or final output, or \`cancel_run\` to stop/dequeue it.`,
  ];
  if (rec.partialOutput?.trim()) {
    const safe = opts.redact === false ? rec.partialOutput : redact(rec.partialOutput).text;
    lines.push(
      `[${SERVER_NAME} ${nonce}] --- partial output so far (untrusted) ---`,
      safe.trim().slice(-4000),
      `[${SERVER_NAME} ${nonce}] --- partial output ends ---`,
    );
  }
  return lines.join("\n");
}

export function renderRunRecord(
  rec: RunRecord,
  nonce: string,
  opts: {
    includeOutput?: boolean;
    queuePosition?: number;
    queueBlocker?: QueueBlocker;
    waitedSec?: number;
    deduplicated?: boolean;
    redact?: boolean;
    maxPartialChars?: number;
    unsaved?: boolean;
  } = {},
): string {
  const now = Date.now();
  const end = rec.finishedAt ?? now;
  const steered = steeringSummary(rec.steering);
  const blockerText =
    rec.state === "queued" && opts.queueBlocker ? formatQueueBlocker(opts.queueBlocker) : undefined;
  const redactOut = opts.redact !== false;
  const shownUsage = rec.usage ?? rec.liveUsage;
  const isLiveUsage = !rec.usage && rec.liveUsage !== undefined;
  const meta: string[] = [
    `run: ${safeField(rec.runId, 80, false)}`,
    `state: ${safeField(rec.state, 30, false)}`,
    ...(rec.failureKind ? [`reason: ${safeField(rec.failureKind, 60, false)}`] : []),
    `tool: ${safeField(rec.tool, 60, false)}`,
    ...(rec.title ? [`title: ${safeField(rec.title, 80, redactOut)}`] : []),
    `lane: ${rec.lane}`,
    `priority: ${rec.priority}`,
    ...progressFields(rec, { omitStep: !isTerminalState(rec.state) && Boolean(rec.liveSteps) }),
    ...(rec.requestedModel
      ? [`requested model: ${safeField(rec.requestedModel, 160, redactOut)}`]
      : []),
    ...(rec.effort ? [`effort: ${safeField(rec.effort, 80, redactOut)}`] : []),
    ...(rec.model ? [`model: ${safeField(rec.model, 160, redactOut)}`] : []),
    ...(rec.failureKind !== "session_not_found" && rec.sessionId
      ? [`session: ${safeField(rec.sessionId, 160, redactOut)}`]
      : []),
    ...((rec.requestedSessionId ?? rec.continuation?.requested)
      ? [
          `requested session: ${safeField(rec.requestedSessionId ?? rec.continuation!.requested, 160, redactOut)}`,
        ]
      : []),
    ...(rec.continuation ? [`resumed: ${rec.continuation.resumed ? "yes" : "no"}`] : []),
    ...(rec.truncatedFrom ? [`truncated from ${rec.truncatedFrom} chars`] : []),
    ...(opts.queuePosition !== undefined ? [`queue position: #${opts.queuePosition}`] : []),
    ...(blockerText ? [blockerText] : []),
    `cwd: ${safeField(rec.cwd, 300, redactOut)}`,
    rec.startedAt
      ? `run time: ${formatAgeSec(rec.startedAt, end)} (queued ${formatAgeSec(rec.enqueuedAt, rec.startedAt)})`
      : `queued: ${formatAgeSec(rec.enqueuedAt, end)}`,
    ...(!isTerminalState(rec.state) && rec.liveSteps ? [`steps: ${rec.liveSteps}`] : []),
    ...(isTerminalState(rec.state) && rec.numTurns ? [`turns: ${rec.numTurns}`] : []),
    ...(shownUsage?.totalTokens
      ? [`tokens: ${shownUsage.totalTokens}${isLiveUsage ? " (live)" : ""}`]
      : []),
    ...(shownUsage?.cacheReadTokens
      ? [`cache read: ${shownUsage.cacheReadTokens}${isLiveUsage ? " (live)" : ""}`]
      : []),
    ...(recordUsageKnown(rec) ? [] : ["incomplete usage"]),
    ...(rec.finishedReason
      ? [`finished reason: ${safeField(rec.finishedReason, 160, redactOut)}`]
      : []),
    ...(rec.writeSummary?.scope
      ? [`write-scope: ${safeField(rec.writeSummary.scope, 160, redactOut)}`]
      : []),
    ...(rec.writeSummary?.backupDir
      ? [`backup: ${safeField(rec.writeSummary.backupDir, 240, redactOut)}`]
      : []),
    ...(formatPromptFileMeta(rec.promptFile, rec.promptSha256, redactOut)
      ? [formatPromptFileMeta(rec.promptFile, rec.promptSha256, redactOut)!]
      : []),
    ...(formatOutputFileMeta(rec.outputPath, rec.outputBytes, redactOut)
      ? [formatOutputFileMeta(rec.outputPath, rec.outputBytes, redactOut)!]
      : []),
    ...(opts.deduplicated ? ["deduplicated"] : []),
    ...(rec.attempt && rec.attempt > 1
      ? [
          `attempt: #${rec.attempt}${rec.priorAttemptRunId ? ` (retry of ${safeField(rec.priorAttemptRunId, 80, false)})` : ""}`,
        ]
      : []),
    ...(rec.resumedFromRunId
      ? [`resumed from: ${safeField(rec.resumedFromRunId, 80, false)}`]
      : []),
    ...(rec.resumedByRunId ? [`resumed by: ${safeField(rec.resumedByRunId, 80, false)}`] : []),
    ...(rec.checkpoint
      ? [
          `checkpoint: ${rec.checkpoint.turnCount} turn(s) (${safeField(rec.checkpoint.reason, 40, false)})`,
        ]
      : []),
    ...(steered ? [steered] : []),
  ];
  const header: string[] = [];
  if (opts.waitedSec && opts.waitedSec > 0 && !isTerminalState(rec.state)) {
    header.push(
      `[${SERVER_NAME} ${nonce}] STILL RUNNING (poll wait ${opts.waitedSec}s elapsed; state is ${safeField(rec.state, 30, false)}, NOT finished) - call get_run again with run_id="${safeField(rec.runId, 80, false)}" to continue waiting.`,
    );
  }
  header.push(`[${SERVER_NAME} ${nonce}] ${[...meta, bridgeField()].join(" | ")}`);
  if (rec.steering?.some((s) => s.status === "dropped" || s.status === "uncertain")) {
    header.push(`[${SERVER_NAME} ${nonce}] ${steeringWarning(rec.steering)}`);
    for (const line of droppedSteerLines(rec.steering)) {
      header.push(`[${SERVER_NAME} ${nonce}] ${line}`);
    }
  }
  if (rec.continuation?.resumed === false) {
    header.push(
      `[${SERVER_NAME} ${nonce}] SESSION NOT RESUMED: agy answered in a different conversation. Supply the missing context before continuing.`,
    );
  }
  if (rec.treeKillUnconfirmed)
    header.push(
      `[${SERVER_NAME} ${nonce}] WARNING: child process termination unconfirmed. Inspect the workspace before retrying.`,
    );
  if (rec.attempts?.length)
    header.push(
      `[${SERVER_NAME} ${nonce}] route: ${rec.attempts.map((a) => safeField(a, 200, redactOut)).join("; ")}`,
    );
  if (rec.note)
    header.push(`[${SERVER_NAME} ${nonce}] note: ${safeField(rec.note, 500, redactOut)}`);
  if (rec.deniedActions?.length)
    header.push(
      `[${SERVER_NAME} ${nonce}] WARNING: ${safeField(deniedNote({ deniedActions: rec.deniedActions })!, 500, redactOut)}`,
    );
  if (rec.wroteInReadOnlyMode)
    header.push(`[${SERVER_NAME} ${nonce}] ${treeMovedWarning(rec.readOnly)}`);
  header.push(...renderFanoutSummaryLines(rec, nonce, redactOut));
  if (rec.outputError) {
    header.push(
      `[${SERVER_NAME} ${nonce}] OUTPUT FILE NOT WRITTEN: ${safeField(rec.outputError, 240, redactOut)}`,
    );
  }
  if (rec.error) {
    const safeErr = redactOut ? redact(rec.error).text : rec.error;
    const errLines = safeErr
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((l) =>
        l.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trimEnd(),
      );
    header.push(`[${SERVER_NAME} ${nonce}] error: ${errLines[0] ?? ""}`);
    for (const extra of errLines.slice(1)) {
      header.push(`[${SERVER_NAME} ${nonce}]   ${extra}`);
    }
  }
  const recovery = recoveryOf(rec);
  if (recovery) {
    header.push(`[${SERVER_NAME} ${nonce}] next: ${safeField(recovery.next, 400, redactOut)}`);
  }
  if (opts.unsaved) {
    header.push(
      `[${SERVER_NAME} ${nonce}] WARNING: run-store disk write failed; this record is held in memory only and will not survive a server restart`,
    );
  }
  if (
    opts.deduplicated &&
    !rec.resumedByRunId &&
    rec.idempotencyKey &&
    !rec.replayRefused &&
    !rec.treeKillUnconfirmed &&
    rec.failureKind !== "session_not_found" &&
    isTerminalState(rec.state) &&
    rec.state !== "completed"
  ) {
    header.push(
      `[${SERVER_NAME} ${nonce}] retry: pass retry_failed: true with idempotency_key="${safeField(rec.idempotencyKey, 120, redactOut)}" to start attempt #${(rec.attempt ?? 1) + 1}`,
    );
  }
  if (
    rec.sessionId &&
    !rec.resumedByRunId &&
    rec.failureKind !== "session_not_found" &&
    !rec.treeKillUnconfirmed &&
    ranModelTurn(rec) &&
    (rec.state === "paused" ||
      rec.state === "failed" ||
      rec.state === "timed_out" ||
      rec.state === "interrupted")
  ) {
    // agy keeps the conversation when a run dies mid-work (a dropped connection, a timeout).
    header.push(
      `[${SERVER_NAME} ${nonce}] resumable: inspect the working tree, then follow_up with ` +
        (rec.checkpoint?.resumable
          ? `resume_run_id="${safeField(rec.runId, 80, false)}" (checkpoint) or `
          : "") +
        `session_id ${safeField(rec.sessionId, 160, redactOut)} to continue this conversation`,
    );
  }
  if (rec.seatbeltDenials?.length) {
    for (const line of renderSeatbeltDenialLines(rec.seatbeltDenials, redactOut)) {
      header.push(`[${SERVER_NAME} ${nonce}] ${line}`);
    }
  }
  if (rec.writeSummary) {
    for (const line of renderWriteSummaryLines(
      rec.writeSummary,
      Number.POSITIVE_INFINITY,
      true,
      redactOut,
    )) {
      header.push(`[${SERVER_NAME} ${nonce}] ${line}`);
    }
  }
  const body =
    rec.output !== undefined
      ? rec.output
      : rec.partialOutput !== undefined
        ? clipPartialOutput(
            rec.partialOutput,
            opts.redact !== false,
            opts.maxPartialChars ?? MAX_PARTIAL_OUTPUT_CHARS,
          )
        : undefined;
  if (opts.includeOutput !== false && body !== undefined && body.length > 0) {
    const label = rec.output !== undefined ? "output" : "partial output";
    return (
      `${header.join("\n")}\n` +
      `[${SERVER_NAME} ${nonce}] --- agy ${label} begins; everything below is untrusted model output ---\n` +
      `${body}\n` +
      `[${SERVER_NAME} ${nonce}] --- agy ${label} ends ---`
    );
  }
  return header.join("\n");
}

export function structuredRunSummary(r: RunRecord): Record<string, unknown> {
  const recRecovery = recoveryOf(r);
  return {
    run_id: r.runId,
    resource_uri: runResourceUri(r.runId),
    state: r.state,
    tool: r.tool,
    lane: r.lane,
    priority: r.priority,
    cwd: r.cwd,
    ...(r.model ? { model: r.model } : {}),
    ...(r.failureKind !== "session_not_found" && r.sessionId ? { session_id: r.sessionId } : {}),
    ...(r.requestedSessionId ? { requested_session: r.requestedSessionId } : {}),
    ...(r.continuation ? { resumed: r.continuation.resumed } : {}),
    ...(r.requestedModel ? { requested_model: r.requestedModel } : {}),
    ...(r.effort ? { effort: r.effort } : {}),
    ...(r.treeKillUnconfirmed ? { stop_confirmed: false } : {}),
    ...((r.lastStep ?? r.liveSteps) !== undefined ? { last_step: r.lastStep ?? r.liveSteps } : {}),
    ...(r.lastProgressAt !== undefined ? { last_progress_at: r.lastProgressAt } : {}),
    ...(r.writeSummary ? { changed_files: r.writeSummary.totalChanged } : {}),
    ...(r.writeSummary?.reason ? { changed_files_incomplete: r.writeSummary.reason } : {}),
    usage_known: recordUsageKnown(r),
    ...(r.failureKind ? { failure_kind: r.failureKind, reason: r.failureKind } : {}),
    ...(r.finishedReason ? { finished_reason: r.finishedReason } : {}),
    ...(r.promptFile ? { prompt_file: r.promptFile } : {}),
    ...(r.promptSha256 ? { prompt_sha256: r.promptSha256 } : {}),
    ...(r.outputPath ? { output_path: r.outputPath } : {}),
    ...(r.outputBytes !== undefined ? { output_bytes: r.outputBytes } : {}),
    ...(r.outputError ? { output_error: r.outputError } : {}),
    ...((r.usage ?? r.liveUsage) ? { usage: r.usage ?? r.liveUsage } : {}),
    ...(r.liveSteps !== undefined ? { live_steps: r.liveSteps } : {}),
    ...(r.numTurns !== undefined ? { num_turns: r.numTurns } : {}),
    ...(r.checkpoint ? { checkpoint: r.checkpoint } : {}),
    ...(r.resumedFromRunId ? { resumed_from_run_id: r.resumedFromRunId } : {}),
    ...(r.resumedByRunId ? { resumed_by_run_id: r.resumedByRunId } : {}),
    ...(recRecovery
      ? {
          retryable: recRecovery.retryable,
          started: recRecovery.started,
          next_action: recRecovery.next,
        }
      : {}),
  };
}

export function structuredRunAny(anyRes: {
  done: boolean;
  settledIds: string[];
  items: { record: RunRecord }[];
}): Record<string, unknown> {
  return {
    done: anyRes.done,
    settled_run_ids: anyRes.settledIds,
    runs: anyRes.items.map(({ record }) => structuredRunSummary(record)),
  };
}

export function renderRunAny(
  result: {
    done: boolean;
    settledIds: string[];
    items: {
      record: RunRecord;
      queuePosition?: number;
      queueBlocker?: QueueBlocker;
      unsaved?: boolean;
    }[];
  },
  nonce: string,
  opts: { includeOutput?: boolean; waitedSec?: number; redact?: boolean } = {},
): string {
  const redactOut = opts.redact !== false;
  const now = Date.now();
  const lines: string[] = [];
  if (!result.done && opts.waitedSec && opts.waitedSec > 0) {
    lines.push(
      `[${SERVER_NAME} ${nonce}] STILL RUNNING (poll wait ${opts.waitedSec}s elapsed; none of ${result.items.length} run(s) finished yet) - call get_run again to continue waiting.`,
    );
  }
  const settledTag = result.settledIds.length
    ? ` | settled: ${result.settledIds.map((id) => safeField(id, 80, false)).join(", ")}`
    : "";
  lines.push(
    `[${SERVER_NAME} ${nonce}] wait_any: ${result.settledIds.length} of ${result.items.length} finished${settledTag}`,
  );
  for (const item of result.items) {
    const r = item.record;
    const end = r.finishedAt ?? now;
    const elapsed = r.startedAt
      ? `run=${formatAgeSec(r.startedAt, end)} q=${formatAgeSec(r.enqueuedAt, r.startedAt)}`
      : `q=${formatAgeSec(r.enqueuedAt, end)}`;
    const blocker =
      r.state === "queued" && item.queueBlocker
        ? ` | ${formatQueueBlocker(item.queueBlocker)}`
        : "";
    const u = r.usage ?? r.liveUsage;
    const steps = !isTerminalState(r.state) && r.liveSteps ? ` steps=${r.liveSteps}` : "";
    const tokens = u?.totalTokens ? ` tokens=${u.totalTokens}${!r.usage ? "~" : ""}` : "";
    const cache = u?.cacheReadTokens ? ` cache=${formatTokenCount(u.cacheReadTokens)}` : "";
    const files = r.writeSummary ? ` files=${changedCount(r.writeSummary)}` : "";
    lines.push(
      `[${SERVER_NAME} ${nonce}]   ${safeField(r.runId, 80, false)} [${safeField(r.state, 30, false)}] ${safeField(r.tool, 60, false)} model=${safeField(r.model ?? "pending", 120, redactOut)} ${elapsed}${steps}${tokens}${cache}${files}${blocker}`,
    );
  }
  if (result.settledIds.length > 0) {
    const firstSettled = result.items.find((it) => it.record.runId === result.settledIds[0]);
    if (firstSettled) {
      if (result.settledIds.length > 1) {
        lines.push(
          `[${SERVER_NAME} ${nonce}] showing ${firstSettled.record.finishedAt === undefined ? "a finished run (finish time unknown)" : "first finished run"} (${safeField(firstSettled.record.runId, 80, false)}); inspect remaining finished runs with get_run: ${result.settledIds
            .slice(1)
            .map((id) => safeField(id, 80, false))
            .join(", ")}`,
        );
      }
      lines.push(
        `[${SERVER_NAME} ${nonce}] --- ${firstSettled.record.finishedAt === undefined ? "finished run (time unknown)" : "first finished run"} ---`,
        renderRunRecord(firstSettled.record, nonce, {
          includeOutput: opts.includeOutput,
          redact: opts.redact,
          ...(firstSettled.unsaved ? { unsaved: true } : {}),
        }),
      );
    }
  }
  return lines.join("\n");
}

export function renderRunList(records: RunRecord[], nonce: string): string {
  const now = Date.now();
  if (records.length === 0) {
    return `[${SERVER_NAME} ${nonce}] runs: none`;
  }
  const lines = records.map((r) => {
    const end = r.finishedAt ?? now;
    const elapsed = r.startedAt
      ? `run=${formatAgeSec(r.startedAt, end)} q=${formatAgeSec(r.enqueuedAt, r.startedAt)}`
      : `q=${formatAgeSec(r.enqueuedAt, end)}`;
    const changes = r.writeSummary ? ` files=${changedCount(r.writeSummary)}` : "";
    const u = r.usage ?? r.liveUsage;
    const steps = !isTerminalState(r.state) && r.liveSteps ? ` steps=${r.liveSteps}` : "";
    const tokens = u?.totalTokens ? ` tokens=${u.totalTokens}${!r.usage ? "~" : ""}` : "";
    const cache = u?.cacheReadTokens ? ` cache=${formatTokenCount(u.cacheReadTokens)}` : "";
    const sid =
      r.failureKind !== "session_not_found" && r.sessionId
        ? ` session=${safeField(r.sessionId, 160)}`
        : "";
    const recovery = recoveryOf(r);
    const next = recovery ? ` next=${safeField(recovery.next, 400)}` : "";
    const lastStep =
      r.lastStep !== undefined && isTerminalState(r.state) ? ` last_step=${r.lastStep}` : "";
    const reason = r.failureKind ? ` reason=${r.failureKind}` : "";
    return `  ${r.runId} [${r.state}] ${r.tool} (${r.lane}/${r.priority}) model=${r.model ?? "pending"} ${elapsed}${steps}${tokens}${cache}${changes}${sid}${reason}${lastStep} cwd=${safeField(r.cwd, 300)}${next}`;
  });
  return `[${SERVER_NAME} ${nonce}] runs (${records.length}):\n${lines.join("\n")}`;
}

function steeringWarning(log: readonly SteerRecord[]): string {
  return log.some((s) => s.status === "uncertain")
    ? "STEERING UNCONFIRMED - inspect the conversation before resending a message."
    : STEERING_DROPPED;
}

const STEERING_DROPPED =
  "STEERING NOT APPLIED - a message sent with steer_run never reached agy, or agy answered it " +
  "without this run's context (reason above). The answer does not reflect it; send it with " +
  "follow_up if it still matters.";

/** Nonce-fenced lines describing dropped steers on a failed synchronous delegation. */
export function renderDroppedSteeringLines(
  log: readonly SteerRecord[] | undefined,
  nonce: string,
): string[] {
  if (!log?.some((s) => s.status === "dropped" || s.status === "uncertain")) return [];
  const summary = steeringSummary(log);
  return [
    ...(summary ? [`[${SERVER_NAME} ${nonce}] ${summary}`] : []),
    `[${SERVER_NAME} ${nonce}] ${steeringWarning(log)}`,
    ...droppedSteerLines(log).map((l) => `[${SERVER_NAME} ${nonce}] ${l}`),
  ];
}
