import { sessionDrainNote, type DrainState } from "./delegation-types.js";
import { redact } from "./egress.js";
import { emptyStatusText } from "./git-truth.js";
import { SERVER_NAME } from "./identity.js";
import type { CancelResult } from "./run-manager.js";
import type { BulkResumeResult } from "./run-resume.js";
import type {
  ChangedFile,
  GitTruthSummary,
  RunRecord,
  SeatbeltDenial,
  WriteSummary,
} from "./run-store.js";
import { headerSafe, type SteerBroadcastResult, type SteerMode } from "./steering.js";

/** Scrubs secrets BEFORE clipping via headerSafe so credential fragments never survive caps. */
export function safeField(text: string, max = 300, redactOutput = true): string {
  const scrubbed = redactOutput ? redact(text).text : text;
  return headerSafe(scrubbed, max);
}

function shortHash(hash: string | undefined): string {
  if (!hash) return "none";
  return /^(?:meta|symlink|unreadable|unread):/.test(hash) ? hash : hash.slice(0, 12);
}

/** How many files changed. A plus sign marks a minimum: the scan could not see everything. */
export function changedCount(summary: WriteSummary): string {
  return `${summary.totalChanged}${summary.reason ? "+" : ""}`;
}

function formatChangedFile(f: ChangedFile, redactOutput: boolean): string {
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
  return `  ${code} ${safeField(f.path, 300, redactOutput)}${tag} (${hashes})`;
}

function renderGitTruthLines(git: GitTruthSummary, redactOutput = true): string[] {
  const lines: string[] = [];
  const head =
    git.beforeHead && git.afterHead
      ? git.beforeHead === git.afterHead
        ? `${git.afterHead.slice(0, 12)} (unchanged)`
        : `${git.beforeHead.slice(0, 12)} -> ${git.afterHead.slice(0, 12)}`
      : git.afterHead
        ? `(unborn) -> ${git.afterHead.slice(0, 12)}`
        : git.beforeHead
          ? `${git.beforeHead.slice(0, 12)} -> (unborn)`
          : "unborn";
  const branch = git.branch ? ` | branch: ${safeField(git.branch, 120, redactOutput)}` : "";
  const commitCount = git.totalCommits ?? git.commits?.length ?? 0;
  const commitsTag = commitCount > 0 ? ` | ${commitCount} commit(s)` : "";
  const dirtyTag = git.porcelain?.length
    ? ` | ${git.porcelain.length}${git.porcelainTruncated ? "+" : ""} dirty path(s)`
    : ` | working tree ${emptyStatusText(git)}`;
  lines.push(`git truth: HEAD ${head}${branch}${commitsTag}${dirtyTag}`);
  if (git.commits?.length) {
    for (const c of git.commits.slice(0, 10)) {
      lines.push(`  commit ${c.sha.slice(0, 12)} ${safeField(c.subject, 200, redactOutput)}`);
    }
    const total = git.totalCommits ?? git.commits.length;
    if (total > 10) lines.push(`  ... and ${total - 10} more commit(s)`);
  }
  if (git.diffStat) {
    lines.push("git diff --stat:");
    for (const l of git.diffStat.split(/\r?\n/)) {
      lines.push(`  ${safeField(l, 240, redactOutput)}`);
    }
  }
  if (git.porcelain?.length) {
    lines.push(
      `git status --porcelain (${git.porcelain.length}${git.porcelainTruncated ? "+" : ""}):`,
    );
    for (const l of git.porcelain.slice(0, 20)) {
      lines.push(`  ${safeField(l, 240, redactOutput)}`);
    }
    if (git.porcelain.length > 20 || git.porcelainTruncated) {
      lines.push("  ... (more paths in git status)");
    }
  }
  return lines;
}

export function renderSeatbeltDenialLines(
  denials: readonly SeatbeltDenial[] | undefined,
  redactOutput = true,
): string[] {
  if (!denials?.length) return [];
  const total = denials.reduce((sum, d) => sum + d.count, 0);
  const lines = [
    `SEATBELT WRITE DENIALS (${denials.length} path(s), ${total} event(s) blocked by macOS sandbox; add write_profiles or scratch_dir/writable_dirs if expected):`,
  ];
  for (const d of denials.slice(0, 15)) {
    const times = d.count > 1 ? ` (x${d.count})` : "";
    lines.push(
      `  ${safeField(d.process, 60, false)}: ${safeField(d.operation, 60, false)} ${safeField(d.path, 260, redactOutput)}${times}`,
    );
  }
  if (denials.length > 15) {
    lines.push(`  ... and ${denials.length - 15} more denied path(s)`);
  }
  return lines;
}

/**
 * `runView` is the get_run rendering: it lists every recorded file, so its
 * overflow note must not send the caller back to get_run.
 */
export function renderWriteSummaryLines(
  summary: WriteSummary,
  maxShown = 40,
  runView = false,
  redactOutput = true,
): string[] {
  const lines: string[] = [];
  if (summary.git) {
    lines.push(...renderGitTruthLines(summary.git, redactOutput));
  }
  if (summary.scopeViolations?.length) {
    lines.push(
      `WRITE SCOPE VIOLATION - ${summary.scopeViolations.length} file(s) changed outside the allowed write scope: ` +
        `${summary.scopeViolations
          .slice(0, 10)
          .map((v) => safeField(v, 200, redactOutput))
          .join(", ")}${summary.scopeViolations.length > 10 ? "…" : ""}`,
    );
  }
  const unscanned = summary.unscannedDirs?.length
    ? [
        `not scanned: ${summary.unscannedDirs.map((d) => safeField(d, 200, redactOutput)).join(", ")} ` +
          "(dependency and build folders; a change in them is listed only for files git does not ignore)",
      ]
    : [];
  if (summary.totalChanged === 0) {
    lines.push(
      summary.reason
        ? `changed files: none observed (${safeField(summary.reason, 200, redactOutput)})`
        : "changed files: none",
      ...unscanned,
    );
    return lines;
  }
  const ignoredCount = summary.changedFiles.filter((f) => f.gitignored).length;
  const noteParts = [
    ...(summary.truncated ? ["list truncated"] : []),
    ...(summary.reason ? [`scan note: ${safeField(summary.reason, 200, redactOutput)}`] : []),
  ];
  lines.push(
    "write summary: every file changed under the run's roots while it ran, by any process " +
      `(not attributed to the run)${ignoredCount ? `; ${ignoredCount} gitignored listed last` : ""}`,
    `changed files (${summary.totalChanged}${noteParts.length ? `, ${noteParts.join("; ")}` : ""}):`,
    ...summary.changedFiles.slice(0, maxShown).map((f) => formatChangedFile(f, redactOutput)),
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
  lines.push(...unscanned);
  return lines;
}

export function renderSteerResult(
  res: {
    accepted: boolean;
    mode?: SteerMode;
    interrupted?: boolean;
    reason?: string;
    position?: number;
    record: RunRecord;
  },
  nonce: string,
): string {
  const rec = res.record;
  const mode = res.mode ?? "append";
  const head = `[${SERVER_NAME} ${nonce}] steer_run | run: ${rec.runId} | state: ${rec.state}${mode !== "append" ? ` | mode: ${mode}` : ""}`;
  if (res.accepted) {
    if (mode === "replace") {
      return (
        `${head}\n[${SERVER_NAME} ${nonce}] queued prompt replaced in place: turn 1 will run ` +
        `the new prompt when this run starts. get_run shows whether it was delivered.`
      );
    }
    if (mode === "interrupt" && res.interrupted) {
      return (
        `${head}\n[${SERVER_NAME} ${nonce}] interrupting active turn and queueing steer #${res.position}: ` +
        `partial output is preserved and the steered turn will start immediately inside the same run, slot, and write lock. ` +
        `get_run shows whether it was delivered.`
      );
    }
    if (rec.state === "queued") {
      return (
        `${head}\n[${SERVER_NAME} ${nonce}] queued as steer #${res.position}: this run is still ` +
        `queued, so it will be folded into turn 1's prompt when the run starts (or sent when the ` +
        `current turn ends if it starts first). get_run shows whether it was delivered.`
      );
    }
    const deadline =
      rec.deadline !== undefined
        ? ` Execution deadline: ${new Date(rec.deadline).toISOString()}.`
        : "";
    const notInterrupted =
      mode === "interrupt"
        ? "the active turn was not interrupted, because it has no session to continue yet or is already stopping; "
        : "";
    return (
      `${head}\n[${SERVER_NAME} ${nonce}] ${notInterrupted}queued as steer #${res.position}: it is sent when the ` +
      `run's current turn ends, as the next turn of the same conversation.${deadline} ` +
      `get_run shows whether it was delivered.`
    );
  }
  const follow = rec.sessionId
    ? ` To continue the conversation, call follow_up with session_id="${rec.sessionId}".`
    : "";
  return `${head}\n[${SERVER_NAME} ${nonce}] not queued: ${res.reason}.${follow}`;
}

/** Says that a bulk action kept to its own session, and how to reach one of the other runs. */
function otherSessionsLine(count: number, action: "cancel" | "steer"): string {
  return (
    `left alone: ${count} active run(s) that other host sessions started. ` +
    `To ${action} one of them, pass its run_id (list_runs with state="active" shows them).`
  );
}

export function structuredSteerBroadcast(res: SteerBroadcastResult): Record<string, unknown> {
  return {
    mode: res.mode,
    total: res.total,
    accepted: res.accepted,
    rejected: res.rejected,
    results: res.results.map((r) => ({
      run_id: r.runId,
      accepted: r.accepted,
      mode: r.mode,
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.state ? { state: r.state } : {}),
      ...(r.position !== undefined ? { position: r.position } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
    })),
  };
}

export function renderSteerBroadcast(res: SteerBroadcastResult, nonce: string): string {
  const lines = [
    `[${SERVER_NAME} ${nonce}] steer_run broadcast | mode: ${res.mode} | ${res.accepted} of ${res.total} accepted`,
  ];
  if (res.otherSessions) {
    lines.push(`[${SERVER_NAME} ${nonce}] ${otherSessionsLine(res.otherSessions, "steer")}`);
  }
  if (res.total === 0) {
    lines.push(
      `[${SERVER_NAME} ${nonce}] no active runs ${res.otherSessions ? "of this session" : "owned by this bridge"} to steer.`,
    );
    return lines.join("\n");
  }
  for (const r of res.results) {
    const state = r.state ? ` [${safeField(r.state, 30, false)}]` : "";
    const detail = r.accepted
      ? r.mode === "replace"
        ? "queued prompt replaced in place"
        : r.interrupted
          ? `interrupting active turn (steer #${r.position})`
          : r.mode === "interrupt" && r.state === "running"
            ? `not interrupted yet, queued as steer #${r.position} for the end of the turn`
            : `queued as steer #${r.position}`
      : `rejected: ${safeField(r.reason ?? "unknown", 240)}`;
    lines.push(`[${SERVER_NAME} ${nonce}]   ${safeField(r.runId, 80, false)}${state}: ${detail}`);
  }
  return lines.join("\n");
}

export function structuredCancelOutcomes(res: CancelResult) {
  return [
    ...res.cancelled.map((c) => ({ run_id: c.runId, status: "cancelled", state: "cancelled" })),
    ...(res.paused ?? []).map((c) => ({
      run_id: c.runId,
      status: "paused",
      state: "paused",
      ...(c.checkpoint ? { checkpoint: c.checkpoint } : {}),
    })),
    ...(res.pending ?? []).map((c) => ({ run_id: c.runId, status: "pending", state: c.state })),
    ...(res.unconfirmed ?? []).map((c) => ({
      run_id: c.runId,
      status: "unconfirmed",
      state: c.state,
    })),
    ...res.alreadyFinished.map((c) => ({
      run_id: c.runId,
      status: "already_finished",
      state: c.state,
    })),
    ...res.otherProcess.map((c) => ({
      run_id: c.runId,
      status: "other_process",
      state: c.state,
      pid: c.pid,
    })),
    ...res.notFound.map((run_id) => ({ run_id, status: "not_found" })),
  ];
}

export function renderCancelResult(
  res: CancelResult,
  nonce: string,
  drain?: DrainState,
  redactOutput = true,
): string {
  const lines: string[] = [];
  if (drain) {
    lines.push(
      drain.draining
        ? drain.safeToUpdate
          ? "drain mode: ON - SAFE TO UPDATE (0 in-flight, 0 queued)"
          : `drain mode: ON - refusing new dispatches; waiting for ${drain.inFlight} in-flight, ${drain.queued} queued run(s) before safe_to_update`
        : `drain mode: OFF - accepting new dispatches (${drain.inFlight} in-flight, ${drain.queued} queued)`,
    );
    lines.push(...sessionDrainNote(drain));
  }
  for (const c of res.pending ?? [])
    lines.push(`stop pending: ${c.runId} is ${c.state}. Check get_run before retrying.`);
  for (const c of res.unconfirmed ?? [])
    lines.push(
      `stop unconfirmed: ${c.runId}. A child process may still be running. Inspect the workspace before retrying.`,
    );
  if (res.paused?.length) {
    lines.push(`paused (${res.paused.length}):`);
    for (const c of res.paused) {
      const saved = c.checkpoint?.saved !== false;
      const canResume =
        c.canResume ?? Boolean((saved && c.checkpoint?.hasBrief) || c.sessionId || c.writeSummary);
      const resumeHint = !canResume
        ? "no recovery brief or output available; re-dispatch with full prompt"
        : saved
          ? `resume with follow_up(resume_run_id="${c.runId}")`
          : `fallback resume available via follow_up(resume_run_id="${c.runId}")`;
      const statusPart = !saved
        ? c.previousState === "queued"
          ? "paused while queued - checkpoint file could not be saved"
          : c.hadSideEffects
            ? c.writeSummary
              ? `paused while running write turn - ${changedCount(c.writeSummary)} file(s) changed; checkpoint file could not be saved`
              : "paused while running write turn - checkpoint file could not be saved"
            : "paused - checkpoint file could not be saved"
        : c.previousState === "queued"
          ? "paused while queued - checkpoint saved"
          : c.hadSideEffects
            ? c.writeSummary
              ? `paused while running write turn - ${changedCount(c.writeSummary)} file(s) changed`
              : "paused while running write turn - checkpoint saved"
            : "paused cleanly - checkpoint saved";
      const note = `${statusPart}; ${resumeHint}`;
      lines.push(
        `  ${c.runId} (was ${c.previousState}${c.sessionId ? `, session=${c.sessionId}` : ""}${c.outputPath ? `, output-file=${safeField(c.outputPath, 180)}` : ""}): ${note}`,
      );
      if (c.writeSummary) {
        for (const wsLine of renderWriteSummaryLines(c.writeSummary, 15, false, redactOutput)) {
          lines.push(`    ${wsLine}`);
        }
      }
    }
  }
  if (res.cancelled.length) {
    lines.push(`cancelled (${res.cancelled.length}):`);
    for (const c of res.cancelled) {
      const note = c.fanoutNotPausable
        ? `cancelled fan-out parent (not resumably pausable as a group; pause or resume individual leg run_ids${c.fanoutLegs?.length ? `: ${c.fanoutLegs.join(", ")}` : ""})`
        : c.previousState === "queued"
          ? "dequeued before start - zero side effects"
          : c.hadSideEffects
            ? c.writeSummary
              ? `cancelled while running write turn - ${changedCount(c.writeSummary)} file(s) changed`
              : "cancelled while running write turn - inspect working tree / get_run for partial output & changed files"
            : "cancelled while running";
      lines.push(
        `  ${c.runId} (was ${c.previousState}${c.sessionId ? `, session=${c.sessionId}` : ""}${c.outputPath ? `, output-file=${safeField(c.outputPath, 180)}` : ""}): ${note}`,
      );
      if (c.writeSummary) {
        for (const wsLine of renderWriteSummaryLines(c.writeSummary, 15, false, redactOutput)) {
          lines.push(`    ${wsLine}`);
        }
      }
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
  if (lines.length === 0) {
    lines.push(
      `no matching active or queued runs${res.otherSessions ? " of this session" : ""} to cancel`,
    );
  }
  if (res.otherSessions) lines.push(otherSessionsLine(res.otherSessions, "cancel"));
  return `[${SERVER_NAME} ${nonce}] cancel_run\n${lines.join("\n")}`;
}

export function structuredBulkResumeResult(res: BulkResumeResult): Record<string, unknown> {
  return {
    dry_run: res.dryRun,
    mode: res.mode,
    total: res.total,
    resumed: res.resumed,
    ...(res.dryRun ? { would_resume: res.wouldResume } : {}),
    skipped: res.skipped,
    failed: res.failed,
    resumed_run_ids: res.resumedRunIds,
    items: res.items.map((it) => ({
      prior_run_id: it.priorRunId,
      ...(it.priorState ? { prior_state: it.priorState } : {}),
      ...(it.tool ? { tool: it.tool } : {}),
      ...(it.cwd ? { cwd: it.cwd } : {}),
      action: it.action,
      ...(it.newRunId ? { new_run_id: it.newRunId } : {}),
      ...(it.mode ? { mode: it.mode } : {}),
      ...(it.model ? { model: it.model } : {}),
      ...(it.reason ? { reason: it.reason } : {}),
    })),
  };
}

export function renderBulkResumeResult(
  res: BulkResumeResult,
  nonce: string,
  redactOutput = true,
): string {
  const summary = res.dryRun
    ? `${res.wouldResume} would resume, ${res.skipped} skipped (dry_run)`
    : `${res.resumed} resumed, ${res.skipped} skipped, ${res.failed} failed`;
  const lines = [
    `[${SERVER_NAME} ${nonce}] follow_up bulk recovery | mode: ${res.mode} | ${summary}`,
  ];
  if (res.total === 0) {
    lines.push(`[${SERVER_NAME} ${nonce}] no matching paused or interrupted runs found.`);
    return lines.join("\n");
  }
  for (const it of res.items) {
    const st = it.priorState ? ` [${it.priorState}]` : "";
    const detail =
      it.action === "resumed"
        ? `resumed -> ${safeField(it.newRunId ?? "unknown", 80, false)}${it.model ? ` (model=${safeField(it.model, 120, redactOutput)})` : ""}`
        : it.action === "would_resume"
          ? `would resume (${it.mode ?? res.mode})`
          : `${it.action}: ${safeField(it.reason ?? "unknown", 240, redactOutput)}`;
    lines.push(
      `[${SERVER_NAME} ${nonce}]   ${safeField(it.priorRunId, 80, false)}${st}: ${detail}`,
    );
  }
  if (res.resumedRunIds.length > 0) {
    const chunkSize = 32;
    if (res.resumedRunIds.length <= chunkSize) {
      lines.push(
        `[${SERVER_NAME} ${nonce}] Use get_run(run_ids=[${res.resumedRunIds.map((id) => `"${id}"`).join(", ")}], wait_sec=60) to wait for resumed runs.`,
      );
    } else {
      lines.push(
        `[${SERVER_NAME} ${nonce}] Poll resumed runs in batches of <=${chunkSize} (get_run accepts up to ${chunkSize} run_ids per call):`,
      );
      for (let i = 0; i < res.resumedRunIds.length; i += chunkSize) {
        const batch = res.resumedRunIds.slice(i, i + chunkSize);
        lines.push(
          `[${SERVER_NAME} ${nonce}]   get_run(run_ids=[${batch.map((id) => `"${id}"`).join(", ")}], wait_sec=60)`,
        );
      }
    }
  }
  return lines.join("\n");
}
