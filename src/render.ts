import { droppedSteerLines, headerSafe, steeringSummary, type SteerRecord } from "./steering.js";
import { formatUntil, renderAccountQuota, type AccountQuota } from "./account-quota.js";
import { formatQueueBlocker, type QueueBlocker } from "./concurrency.js";
import type { Config } from "./config.js";
import { Delegator } from "./delegation.js";
import { clipFanoutLegOutputs } from "./delegation-fanout.js";
import { treeMovedWarning, type Delegation } from "./delegation-types.js";
import { redact } from "./egress.js";
import { recoveryFor } from "./failure.js";
import type { FaultEntry } from "./fault-log.js";
import { SERVER_NAME } from "./identity.js";
import type { LoginStatus } from "./status-view.js";
import { COUNCIL_SLOTS } from "./routing.js";
import { truncate } from "./runner-args.js";
import { clipPartialOutput, MAX_PARTIAL_OUTPUT_CHARS, type CancelResult } from "./run-manager.js";
import {
  isTerminalState,
  recordUsageKnown,
  type ChangedFile,
  type RunRecord,
  type WriteSummary,
} from "./run-store.js";
import type { UpstreamState } from "./upstream-breaker.js";
import { renderBridgeSpend } from "./bridge-spend.js";
import { TOOLS } from "./tools.js";
import { UPSTREAM_AGY_RELEASE_URL, UPSTREAM_AGY_VERSION } from "./upstream-agy.js";

function shortHash(hash: string | undefined): string {
  if (!hash) return "none";
  return hash.startsWith("meta:") || hash.startsWith("symlink:") || hash.startsWith("unreadable:")
    ? hash
    : hash.slice(0, 12);
}

function formatChangedFile(f: ChangedFile): string {
  const code =
    f.status === "added"
      ? "A"
      : f.status === "deleted"
        ? "D"
        : f.status === "mode_changed"
          ? "T"
          : "M";
  const tag = f.gitignored ? " [gitignored]" : "";
  const hashes =
    f.status === "added"
      ? `sha256:${shortHash(f.afterHash)}`
      : f.status === "deleted"
        ? `was sha256:${shortHash(f.beforeHash)}`
        : `sha256:${shortHash(f.beforeHash)} -> ${shortHash(f.afterHash)}`;
  return `  ${code} ${f.path}${tag} (${hashes})`;
}

/**
 * `runView` is the get_run rendering: it lists every recorded file, so its
 * overflow note must not send the caller back to get_run.
 */
export function renderWriteSummaryLines(
  summary: WriteSummary,
  maxShown = 40,
  runView = false,
): string[] {
  const lines: string[] = [];
  if (summary.scopeViolations?.length) {
    lines.push(
      `WRITE SCOPE VIOLATION — ${summary.scopeViolations.length} file(s) changed outside the allowed write scope: ` +
        `${summary.scopeViolations.slice(0, 10).join(", ")}${summary.scopeViolations.length > 10 ? "…" : ""}`,
    );
  }
  if (summary.totalChanged === 0) {
    lines.push(
      summary.reason ? `changed files: none observed (${summary.reason})` : "changed files: none",
    );
    return lines;
  }
  const ignoredCount = summary.changedFiles.filter((f) => f.gitignored).length;
  const noteParts = [
    ...(summary.truncated ? ["list truncated"] : []),
    ...(summary.reason ? [`scan note: ${headerSafe(summary.reason, 200)}`] : []),
  ];
  lines.push(
    "write summary: every file changed under the run's roots while it ran, by any process " +
      `(not attributed to the run)${ignoredCount ? `; ${ignoredCount} gitignored listed last` : ""}`,
    `changed files (${summary.totalChanged}${noteParts.length ? `, ${noteParts.join("; ")}` : ""}):`,
    ...summary.changedFiles.slice(0, maxShown).map(formatChangedFile),
  );
  const shown = Math.min(summary.changedFiles.length, maxShown);
  const total = Math.max(summary.totalChanged, summary.changedFiles.length);
  if (total > shown) {
    lines.push(
      runView
        ? `  … and ${total - shown} more not recorded (a run keeps its first ${shown}; ` +
            "with backup: true its backup manifest lists every file)"
        : `  … and ${total - shown} more (inspect via get_run)`,
    );
  }
  return lines;
}

function deniedNote(d: Delegation): string | undefined {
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
): string {
  const modelLabel =
    d.model ??
    (d.warm
      ? "the conversation's own"
      : d.continuation
        ? "the conversation's own (unrecorded)"
        : "agy default");
  const meta: string[] = [`model: ${modelLabel}`];
  if (d.runId) meta.push(`run: ${d.runId}`);
  if (d.warm) meta.push("warm session");
  if (d.readOnly) {
    meta.push(
      d.readOnly.enforced
        ? d.readOnly.mode === "strict"
          ? "read-only: enforced, writes blocked outside agy state/temp"
          : "read-only: enforced, workspace writes blocked"
        : `read-only: watched, not enforced (${d.readOnly.reason})`,
    );
  }
  if (d.writableDirs?.length) meta.push(`writable scratch: ${d.writableDirs.join(", ")}`);
  if (d.writeSummary?.scope) meta.push(`write-scope: ${d.writeSummary.scope}`);
  if (d.writeSummary?.backupDir) meta.push(`backup: ${d.writeSummary.backupDir}`);
  if (d.briefPrecedence) meta.push("brief-precedence: enabled");
  if (d.note) meta.push(`note: ${d.note}`);
  if (d.attempts.length) meta.push(`failover: ${d.attempts.join("; ")}`);
  if (d.sessionId) meta.push(`session: ${d.sessionId} (use follow_up to continue)`);
  if (d.finishedReason) meta.push(`finished reason: ${d.finishedReason}`);
  if (d.usage.totalTokens) meta.push(`tokens: ${d.usage.totalTokens}`);
  if (d.usageKnown === false)
    meta.push("complete usage unavailable; reported tokens are a lower bound");
  if (d.redactions) meta.push(`redacted ${d.redactions} credential-shaped string(s)`);
  if (d.truncatedFrom) meta.push(`truncated from ${d.truncatedFrom} chars`);
  const steered = steeringSummary(d.steering);
  if (steered) meta.push(steered);

  const warnings: string[] = [];
  if (d.steering?.some((s) => s.status === "dropped")) {
    warnings.push(STEERING_DROPPED, ...droppedSteerLines(d.steering));
  }
  if (updateNotice) warnings.push(updateNotice);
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
  if (d.writeSummary) warnings.push(...renderWriteSummaryLines(d.writeSummary));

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
    `[${SERVER_NAME} ${nonce}] ${meta.join(" | ")}`,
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
    if (!d.steering?.some((s) => s.status === "dropped")) return undefined;
    return {
      ...(d.runId ? { run_id: d.runId } : {}),
      ...(d.sessionId ? { session_id: d.sessionId } : {}),
      timed_out: d.timedOut,
      steering: d.steering,
    };
  }
  return {
    result: d.structuredOutput,
    ...(d.runId ? { run_id: d.runId } : {}),
    ...(d.model ? { model: d.model } : {}),
    ...(d.sessionId ? { session_id: d.sessionId } : {}),
    ...(d.continuation ? { resumed: d.continuation.resumed } : {}),
    denied_actions: d.deniedActions,
    tokens: d.usage.totalTokens,
    usage_known: d.usageKnown !== false,
    timed_out: d.timedOut,
    ...(d.finishedReason ? { finished_reason: d.finishedReason } : {}),
    ...(d.readOnly ? { read_only: d.readOnly } : {}),
    ...(d.wroteInReadOnlyMode !== undefined
      ? { wrote_in_read_only_mode: d.wroteInReadOnlyMode }
      : {}),
    ...(d.writableDirs?.length ? { writable_dirs: d.writableDirs } : {}),
    ...(d.writeSummary ? { write_summary: d.writeSummary } : {}),
    ...(d.steering?.length ? { steering: d.steering } : {}),
    ...(d.truncatedFrom !== undefined ? { truncated_from: d.truncatedFrom } : {}),
    redactions: d.redactions,
  };
}

export function structuredOfRecord(rec: RunRecord): Record<string, unknown> | undefined {
  if (rec.structuredOutput === undefined) return undefined;
  // A run that did not finish keeps the shape of its first reply: partial, not a result.
  const unfinished = isTerminalState(rec.state) && rec.state !== "completed";
  return {
    ...(unfinished
      ? {
          complete: false,
          ...(rec.failureKind ? { reason: rec.failureKind } : {}),
          partial_result: rec.structuredOutput,
        }
      : { result: rec.structuredOutput }),
    run_id: rec.runId,
    ...(rec.model ? { model: rec.model } : {}),
    ...(rec.sessionId ? { session_id: rec.sessionId } : {}),
    ...(rec.continuation ? { resumed: rec.continuation.resumed } : {}),
    denied_actions: rec.deniedActions ?? [],
    tokens: rec.usage?.totalTokens ?? 0,
    usage_known: recordUsageKnown(rec),
    timed_out: rec.timedOut ?? rec.state === "timed_out",
    ...(rec.finishedReason ? { finished_reason: rec.finishedReason } : {}),
    ...(rec.readOnly ? { read_only: rec.readOnly } : {}),
    ...(rec.wroteInReadOnlyMode !== undefined
      ? { wrote_in_read_only_mode: rec.wroteInReadOnlyMode }
      : {}),
    ...(rec.writableDirs?.length ? { writable_dirs: rec.writableDirs } : {}),
    ...(rec.writeSummary ? { write_summary: rec.writeSummary } : {}),
    ...(rec.steering?.length ? { steering: rec.steering } : {}),
    ...(rec.truncatedFrom !== undefined ? { truncated_from: rec.truncatedFrom } : {}),
    redactions: rec.redactions ?? 0,
  };
}

/**
 * Structured failure metadata for `get_run` on unfinished terminal runs that
 * carried no schema `structuredOutput`, giving background callers parity with
 * synchronous failure payloads (`reason`, `retryable`, `started`, `next_action`).
 */
export function failureStructuredOfRecord(rec: RunRecord): Record<string, unknown> | undefined {
  if (!isTerminalState(rec.state)) return undefined;
  if (rec.state === "completed") {
    if (!rec.steering?.some((s) => s.status === "dropped")) return undefined;
    return {
      run_id: rec.runId,
      ...(rec.sessionId ? { session_id: rec.sessionId } : {}),
      steering: rec.steering,
    };
  }
  const recovery = rec.failureKind
    ? recoveryFor(rec.failureKind, {
        ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
        ...(rec.finishedReason ? { finishedReason: rec.finishedReason } : {}),
        ...(rec.replayRefused ? { replayRefused: true } : {}),
      })
    : undefined;
  return {
    complete: false,
    reason: rec.failureKind ?? rec.state,
    run_id: rec.runId,
    ...(rec.sessionId ? { session_id: rec.sessionId } : {}),
    ...(rec.finishedReason ? { finished_reason: rec.finishedReason } : {}),
    ...(rec.usage ? { reported_usage: rec.usage } : {}),
    ...(rec.writeSummary ? { write_summary: rec.writeSummary } : {}),
    ...(rec.steering?.length ? { steering: rec.steering } : {}),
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
  const noticeLine = updateNotice ? `[${SERVER_NAME} ${nonce}] ${updateNotice}\n` : "";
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
      ? `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n${renderDelegation(r.delegation, timeoutSec, nonce)}`
      : `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n[${SERVER_NAME} ${nonce}] failed: ${failureText(r.error ?? "Unknown failure", cfg).text}`,
  );
  return `${intro}${parts.join("\n\n")}`;
}

function formatAgeSec(from: number, to = Date.now()): string {
  const s = Math.max(0, Math.round((to - from) / 1000));
  return `${s}s`;
}

function renderFanoutSummaryLines(rec: RunRecord, nonce: string): string[] {
  if (!rec.fanout) return [];
  const lines = [
    `[${SERVER_NAME} ${nonce}] fan-out: ${rec.fanout.answered} of ${rec.fanout.total} legs answered (${rec.fanout.completed}/${rec.fanout.total} finished)`,
  ];
  for (const leg of rec.fanout.legs) {
    const parts = [
      leg.model ? `model=${leg.model}` : undefined,
      leg.runId ? `run=${leg.runId}` : undefined,
      leg.tokens ? `tokens=${leg.tokens}` : undefined,
      leg.sessionId ? `session=${leg.sessionId}` : undefined,
      leg.error ? `error=${leg.error.slice(0, 120)}` : undefined,
    ].filter(Boolean);
    lines.push(
      `[${SERVER_NAME} ${nonce}]   - ${leg.label} [${leg.state}]${parts.length ? ` | ${parts.join(" | ")}` : ""}`,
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
  const meta: string[] = [
    `run: ${rec.runId}`,
    `state: ${rec.state}`,
    `tool: ${rec.tool}`,
    `lane: ${rec.lane}`,
    `priority: ${rec.priority}`,
    ...(rec.model ? [`model: ${rec.model}`] : []),
    ...(rec.sessionId ? [`session: ${rec.sessionId}`] : []),
    ...(queueLine ? [queueLine] : []),
    ...(blockerText ? [blockerText] : []),
    `cwd: ${rec.cwd}`,
    rec.startedAt
      ? `running: ${formatAgeSec(rec.startedAt, now)} (queued ${formatAgeSec(rec.enqueuedAt, rec.startedAt)})`
      : `queued: ${formatAgeSec(rec.enqueuedAt, now)}`,
    ...(opts.deduplicated ? ["deduplicated (reused existing run)"] : []),
    ...(steered ? [steered] : []),
  ];
  const lines = [
    ...(opts.updateNotice ? [`[${SERVER_NAME} ${nonce}] ${opts.updateNotice}`] : []),
    `[${SERVER_NAME} ${nonce}] ${meta.join(" | ")}`,
    ...(blockerText && opts.queueBlocker?.kind !== "slots"
      ? [
          `[${SERVER_NAME} ${nonce}] WARNING: ${blockerText} (queued even if concurrency slots are free).`,
        ]
      : []),
    ...renderFanoutSummaryLines(rec, nonce),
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
  const meta: string[] = [
    `run: ${rec.runId}`,
    `state: ${rec.state}`,
    ...(rec.failureKind ? [`reason: ${rec.failureKind}`] : []),
    `tool: ${rec.tool}`,
    `lane: ${rec.lane}`,
    `priority: ${rec.priority}`,
    ...(rec.model ? [`model: ${rec.model}`] : []),
    ...(rec.sessionId ? [`session: ${rec.sessionId}`] : []),
    ...(opts.queuePosition !== undefined ? [`queue position: #${opts.queuePosition}`] : []),
    ...(blockerText ? [blockerText] : []),
    `cwd: ${rec.cwd}`,
    rec.startedAt
      ? `run time: ${formatAgeSec(rec.startedAt, end)} (queued ${formatAgeSec(rec.enqueuedAt, rec.startedAt)})`
      : `queued: ${formatAgeSec(rec.enqueuedAt, end)}`,
    ...(rec.usage?.totalTokens ? [`tokens: ${rec.usage.totalTokens}`] : []),
    ...(recordUsageKnown(rec) ? [] : ["incomplete usage"]),
    ...(rec.finishedReason ? [`finished reason: ${rec.finishedReason}`] : []),
    ...(rec.writeSummary?.scope ? [`write-scope: ${rec.writeSummary.scope}`] : []),
    ...(rec.writeSummary?.backupDir ? [`backup: ${rec.writeSummary.backupDir}`] : []),
    ...(opts.deduplicated ? ["deduplicated"] : []),
    ...(steered ? [steered] : []),
  ];
  const header: string[] = [];
  if (opts.waitedSec && opts.waitedSec > 0 && !isTerminalState(rec.state)) {
    header.push(
      `[${SERVER_NAME} ${nonce}] STILL RUNNING (poll wait ${opts.waitedSec}s elapsed; state is ${rec.state}, NOT finished) - call get_run again with run_id="${rec.runId}" to continue waiting.`,
    );
  }
  header.push(`[${SERVER_NAME} ${nonce}] ${meta.join(" | ")}`);
  if (rec.steering?.some((s) => s.status === "dropped")) {
    header.push(`[${SERVER_NAME} ${nonce}] ${STEERING_DROPPED}`);
    for (const line of droppedSteerLines(rec.steering)) {
      header.push(`[${SERVER_NAME} ${nonce}] ${line}`);
    }
  }
  header.push(...renderFanoutSummaryLines(rec, nonce));
  if (rec.error) header.push(`[${SERVER_NAME} ${nonce}] error: ${rec.error}`);
  if (rec.failureKind && rec.state === "failed") {
    const recovery = recoveryFor(rec.failureKind, {
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.finishedReason ? { finishedReason: rec.finishedReason } : {}),
      ...(rec.replayRefused ? { replayRefused: true } : {}),
    });
    header.push(`[${SERVER_NAME} ${nonce}] next: ${recovery.next}`);
  }
  if (opts.unsaved) {
    header.push(
      `[${SERVER_NAME} ${nonce}] WARNING: run-store disk write failed; this record is held in memory only and will not survive a server restart`,
    );
  }
  if (
    rec.sessionId &&
    (rec.state === "failed" || rec.state === "timed_out" || rec.state === "interrupted")
  ) {
    // agy keeps the conversation when a run dies mid-work (a dropped connection, a timeout).
    header.push(
      `[${SERVER_NAME} ${nonce}] resumable: inspect the working tree, then follow_up with ` +
        `session_id ${rec.sessionId} to continue this conversation`,
    );
  }
  if (rec.writeSummary) {
    for (const line of renderWriteSummaryLines(rec.writeSummary, Number.POSITIVE_INFINITY, true)) {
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
    return (
      `${header.join("\n")}\n` +
      `[${SERVER_NAME} ${nonce}] --- agy ${rec.output !== undefined ? "output" : "partial output"} begins; everything below is untrusted model output ---\n` +
      `${body}\n` +
      `[${SERVER_NAME} ${nonce}] --- agy output ends ---`
    );
  }
  return header.join("\n");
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
    const changes = r.writeSummary ? ` files=${r.writeSummary.totalChanged}` : "";
    const tokens = r.usage?.totalTokens ? ` tokens=${r.usage.totalTokens}` : "";
    const sid = r.sessionId ? ` session=${r.sessionId}` : "";
    const reason = r.failureKind ? ` reason=${r.failureKind}` : "";
    return `  ${r.runId} [${r.state}] ${r.tool} (${r.lane}/${r.priority}) model=${r.model ?? "pending"} ${elapsed}${tokens}${changes}${sid}${reason} cwd=${r.cwd}`;
  });
  return `[${SERVER_NAME} ${nonce}] runs (${records.length}):\n${lines.join("\n")}`;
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
  if (!log?.some((s) => s.status === "dropped")) return [];
  const summary = steeringSummary(log);
  return [
    ...(summary ? [`[${SERVER_NAME} ${nonce}] ${summary}`] : []),
    `[${SERVER_NAME} ${nonce}] ${STEERING_DROPPED}`,
    ...droppedSteerLines(log).map((l) => `[${SERVER_NAME} ${nonce}] ${l}`),
  ];
}

export function renderSteerResult(
  res: { accepted: boolean; reason?: string; position?: number; record: RunRecord },
  nonce: string,
): string {
  const rec = res.record;
  const head = `[${SERVER_NAME} ${nonce}] steer_run | run: ${rec.runId} | state: ${rec.state}`;
  if (res.accepted) {
    if (rec.state === "queued") {
      return (
        `${head}\n[${SERVER_NAME} ${nonce}] queued as steer #${res.position}: this run is still ` +
        `queued, so it will be folded into turn 1's prompt when the run starts (or sent when the ` +
        `current turn ends if it starts first). get_run shows whether it was delivered.`
      );
    }
    return (
      `${head}\n[${SERVER_NAME} ${nonce}] queued as steer #${res.position}: it is sent when the ` +
      `run's current turn ends, as the next turn of the same conversation. ` +
      `get_run shows whether it was delivered.`
    );
  }
  const follow = rec.sessionId
    ? ` To continue the conversation, call follow_up with session_id="${rec.sessionId}".`
    : "";
  return `${head}\n[${SERVER_NAME} ${nonce}] not queued: ${res.reason}.${follow}`;
}

export function renderCancelResult(res: CancelResult, nonce: string): string {
  const lines: string[] = [];
  if (res.cancelled.length) {
    lines.push(`cancelled (${res.cancelled.length}):`);
    for (const c of res.cancelled) {
      const note =
        c.previousState === "queued"
          ? "dequeued before start — zero side effects"
          : c.hadSideEffects
            ? "killed while running write turn — inspect working tree / get_run for partial output & changed files"
            : "killed while running";
      lines.push(
        `  ${c.runId} (was ${c.previousState}${c.sessionId ? `, session=${c.sessionId}` : ""}): ${note}`,
      );
    }
  }
  if (res.alreadyFinished.length) {
    lines.push(
      `already finished (${res.alreadyFinished.length}): ` +
        res.alreadyFinished.map((f) => `${f.runId} (${f.state})`).join(", "),
    );
  }
  for (const o of res.otherProcess) {
    lines.push(
      `not cancelled: ${o.runId} is ${o.state} in another bridge process (pid ${o.pid}); ` +
        "cancel it from the session that started it",
    );
  }
  if (res.notFound.length) {
    lines.push(`not found: ${res.notFound.join(", ")}`);
  }
  if (lines.length === 0) lines.push("no matching active or queued runs to cancel");
  return `[${SERVER_NAME} ${nonce}] cancel_run\n${lines.join("\n")}`;
}

export function renderStatus(
  status: ReturnType<Delegator["status"]>,
  available: { id: string; name: string }[] | null,
  nonce: string,
  version: string,
  protocolLabel: string,
  effective: Awaited<ReturnType<Delegator["effectiveRoutes"]>> = [],
  account?: AccountQuota,
  agents: string[] = [],
  extraLines: readonly string[] = [],
  diagnostics?: { modelsError?: string; login?: LoginStatus; faults?: FaultEntry[] },
): string {
  const now = Date.now();
  const lines: string[] = [
    `server: ${SERVER_NAME} ${version} (${protocolLabel})`,
    ...extraLines,
    `agy ${status.agyVersion}`,
    `tracked upstream agy CLI: ${UPSTREAM_AGY_VERSION} (${UPSTREAM_AGY_RELEASE_URL})`,
    status.preference
      ? `model choice (set_model): ${status.preference.model}` +
        (status.preference.effort ? ` at ${status.preference.effort} effort` : "") +
        ", placed ahead of every tool chain"
      : status.askModel
        ? "model choice (set_model): none yet — tools refuse to run until the user picks one"
        : "model choice (set_model): none; AGY_ASK_MODEL is off, tool chains route on their own",
    ...(status.preference?.reviewerModel || status.reviewerModel
      ? [
          `reviewer model (adversarial_review): ${status.preference?.reviewerModel ?? status.reviewerModel}` +
            (status.preference?.reviewerEffort
              ? ` at ${status.preference.reviewerEffort} effort`
              : ""),
        ]
      : []),
    ...(status.preference?.toolEfforts || Object.keys(status.perToolEfforts).length
      ? [
          `per-tool effort defaults: ${Object.entries({
            ...status.perToolEfforts,
            ...status.preference?.toolEfforts,
          })
            .map(([t, e]) => `${t}=${e}`)
            .join(", ")}`,
        ]
      : []),
    status.missingFlags.length
      ? `flags this agy lacks: ${status.missingFlags.join(", ")}`
      : "all flags this bridge uses are supported",
    `runs: ${status.inFlight} in flight (${status.inFlightRead} read, ${status.inFlightWrite} write), ${status.queued} queued`,
    `concurrency: max=${status.concurrency.max} (AGY_MAX_CONCURRENCY), max_write=${status.concurrency.maxWrite} (AGY_MAX_WRITE_CONCURRENCY)` +
      (status.concurrency.maxQueueDepth !== undefined
        ? `, max_queue=${status.concurrency.maxQueueDepth} (AGY_MAX_QUEUE_DEPTH)`
        : "") +
      (status.concurrency.maxQueueWaitSec !== undefined
        ? `, max_queue_wait=${status.concurrency.maxQueueWaitSec}s (AGY_MAX_QUEUE_WAIT_SEC)`
        : ""),
    `delegation depth: ${status.depth}`,
    (status.budget !== undefined
      ? `reported tokens: ${status.spent} of ${status.budget} admission budget (in-flight/unknown usage may exceed it)`
      : `reported tokens: ${status.spent} (no budget set)`) +
      (status.maxTokensPerRun !== undefined
        ? ` | per-run limit: ${status.maxTokensPerRun} (AGY_MAX_TOKENS_PER_RUN)`
        : ""),
    ...renderBridgeSpend(status.bridgeSpend),
    ...(status.upstream ? [upstreamLine(status.upstream)] : []),
    ...(diagnostics?.login?.status === "unauthenticated"
      ? [
          `login: not signed in${diagnostics.login.reason ? ` (${diagnostics.login.reason})` : ""} - run agy in a terminal to sign in`,
        ]
      : diagnostics?.login?.status === "unknown" && diagnostics.login.reason
        ? [`login: unknown (${diagnostics.login.reason})`]
        : []),
    ...(status.runStore && status.runStore.failedWrites > 0
      ? [
          `run store: degraded (${status.runStore.failedWrites} failed write(s)${status.runStore.lastError ? `, last error: ${status.runStore.lastError}` : ""}) - finished runs are held in memory fallback until disk writes recover`,
        ]
      : []),
    `warm sessions: ${status.warm.resident} resident`,
    `read-only runs: ${
      status.readOnly.enforced
        ? status.readOnly.mode === "strict"
          ? "enforced, writes blocked outside agy state/temp"
          : "enforced, workspace writes blocked"
        : status.readOnly.policy === "require" || status.readOnly.policy === "strict"
          ? `refused, they cannot be confined — ${status.readOnly.reason}`
          : `watched, not enforced — ${status.readOnly.reason}`
    } (AGY_READ_ONLY_ENFORCEMENT=${status.readOnly.policy})`,
    `write confinement default: ${status.writeConfinement} (AGY_WRITE_CONFINEMENT) | brief precedence default: ${status.briefPrecedence ? "on" : "off"} (AGY_BRIEF_PRECEDENCE)`,
  ];

  if (status.activeRuns.running.length) {
    lines.push("", "in-flight runs:");
    for (const r of status.activeRuns.running) {
      const runElapsed = formatAgeSec(r.startedAt ?? r.enqueuedAt, now);
      const qElapsed = r.startedAt ? formatAgeSec(r.enqueuedAt, r.startedAt) : "0s";
      lines.push(
        `  ${r.runId} | ${r.tool} (${r.lane}/${r.priority}) | model=${r.model ?? "pending"} | running=${runElapsed} (queued=${qElapsed}) | cwd=${r.cwd}${r.sessionId ? ` | session=${r.sessionId}` : ""}`,
      );
    }
  }
  if (status.activeRuns.queued.length) {
    lines.push("", "queued runs (priority order):");
    for (const r of status.activeRuns.queued) {
      const blocker = r.queueBlocker ? ` | ${formatQueueBlocker(r.queueBlocker)}` : "";
      lines.push(
        `  #${r.queuePosition ?? "?"} ${r.runId} | ${r.tool} (${r.lane}/${r.priority}) | model=${r.model ?? "pending"} | queued=${formatAgeSec(r.enqueuedAt, now)}${blocker} | cwd=${r.cwd}`,
      );
    }
  }
  if (status.recentRuns.length) {
    lines.push("", "recent finished runs (fetch full result via get_run):");
    for (const r of status.recentRuns.slice(0, 5)) {
      const end = r.finishedAt ?? now;
      const elapsed = r.startedAt
        ? `run=${formatAgeSec(r.startedAt, end)}${r.startedAt > r.enqueuedAt ? ` (q=${formatAgeSec(r.enqueuedAt, r.startedAt)})` : ""}`
        : `queued=${formatAgeSec(r.enqueuedAt, end)} (not started)`;
      lines.push(
        `  ${r.runId} [${r.state}] ${r.tool} | model=${r.model ?? "unknown"} | ${elapsed}${r.usage?.totalTokens ? ` | ${r.usage.totalTokens} tok` : ""}${r.writeSummary ? ` | ${r.writeSummary.totalChanged} file(s)` : ""}`,
      );
    }
  }

  if (status.usage.length) {
    lines.push("", "usage by model:");
    for (const row of status.usage) {
      lines.push(
        `  ${row.model}: ${row.runs} run(s), ${row.totalTokens} reported tokens${row.unknownRuns ? `, ${row.unknownRuns} run(s) with incomplete usage` : ""}`,
      );
      for (const detail of row.incompleteDetails.slice(-3)) {
        lines.push(
          `    incomplete: ${detail.runId ?? "run"}${detail.tool ? ` (${detail.tool})` : ""} — ${detail.reason} (${detail.reportedTokens} reported tokens)`,
        );
      }
    }
  }
  lines.push("", status.cooldowns.length ? "quota cooldowns:" : "quota cooldowns: none");
  for (const c of status.cooldowns) {
    lines.push(`  ${c.model}: ${formatUntil(c.secondsLeft, now)}`);
  }
  if (account) lines.push("", ...renderAccountQuota(account));
  lines.push("", "configured tool chains (selectors, not observed model use):");
  for (const tool of TOOLS) {
    if (tool.chain) lines.push(`  ${tool.name}: ${tool.chain.join(" -> ")}`);
  }
  lines.push("", "effective single-call routes (listed IDs, subject to cooldown):");
  for (const row of effective) lines.push(`  ${row.tool}: ${row.error ?? row.models.join(" -> ")}`);
  lines.push(
    "default council policy (separate paid legs): " +
      COUNCIL_SLOTS.map((slot) => `${slot.label} (${slot.selectors.join(" | ")})`).join(", "),
  );
  lines.push(
    "",
    available
      ? "models agy offers:"
      : diagnostics?.modelsError
        ? `models agy offers: could not be listed (${diagnostics.modelsError})`
        : "models agy offers: could not be listed",
  );
  for (const m of available ?? []) lines.push(`  ${m.id} — ${m.name}`);
  if (agents.length) {
    lines.push("", `agents available (agy agents): ${agents.join(", ")}`);
  }
  if (diagnostics?.faults && diagnostics.faults.length > 0) {
    lines.push("", "recent bridge diagnostics:");
    for (const f of diagnostics.faults.slice(0, 10)) {
      const repeat = f.count > 1 ? ` (x${f.count})` : "";
      const code = f.code ? ` [${f.code}]` : "";
      lines.push(`  [${f.category}/${f.component}]${code} ${f.summary}${repeat}`);
    }
  }
  return `[${SERVER_NAME} ${nonce}] status\n${lines.join("\n")}`;
}

/** The breaker's state in one line, worded for what it does at this failure count. */
function upstreamLine(u: UpstreamState): string {
  if (u.kind === "unauthenticated") {
    const head = `upstream: ${u.failures} run(s) in a row failed authentication; `;
    // The breaker fails waiting runs at once only from the second sign-in failure.
    if (u.failures >= 2)
      return (
        head + "one run at a time checks the login, the rest fail at once (run agy to sign in)"
      );
    return head + "the next run checks the login while the rest wait for it";
  }
  const head = u.shared
    ? "upstream: another bridge on this machine saw network failures; "
    : `upstream: ${u.failures} failure(s) in a row while unreachable; `;
  if (u.holdSec > 0) return `${head}new runs wait ${u.holdSec}s, then one probes`;
  return `${head}the next run probes before the rest start`;
}
