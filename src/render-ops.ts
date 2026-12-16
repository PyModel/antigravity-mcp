import type { DrainState } from "./delegation-types.js";
import { redact } from "./egress.js";
import { SERVER_NAME } from "./identity.js";
import type { CancelResult } from "./run-manager.js";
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
  return `  ${code} ${headerSafe(f.path, 300)}${tag} (${hashes})`;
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
    : " | working tree clean";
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
  if (summary.totalChanged === 0) {
    lines.push(
      summary.reason
        ? `changed files: none observed (${safeField(summary.reason, 200, redactOutput)})`
        : "changed files: none",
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
    return (
      `${head}\n[${SERVER_NAME} ${nonce}] queued as steer #${res.position}: it is sent when the ` +
      `run's current turn ends, as the next turn of the same conversation.${deadline} ` +
      `get_run shows whether it was delivered.`
    );
  }
  const follow = rec.sessionId
    ? ` To continue the conversation, call follow_up with session_id="${rec.sessionId}".`
    : "";
  return `${head}\n[${SERVER_NAME} ${nonce}] not queued: ${res.reason}.${follow}`;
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
  if (res.total === 0) {
    lines.push(`[${SERVER_NAME} ${nonce}] no active runs owned by this bridge to steer.`);
    return lines.join("\n");
  }
  for (const r of res.results) {
    const state = r.state ? ` [${safeField(r.state, 30, false)}]` : "";
    const detail = r.accepted
      ? r.mode === "replace"
        ? "queued prompt replaced in place"
        : r.interrupted
          ? `interrupting active turn (steer #${r.position})`
          : `queued as steer #${r.position}`
      : `rejected: ${safeField(r.reason ?? "unknown", 240)}`;
    lines.push(`[${SERVER_NAME} ${nonce}]   ${safeField(r.runId, 80, false)}${state}: ${detail}`);
  }
  return lines.join("\n");
}

export function structuredCancelOutcomes(res: CancelResult) {
  return [
    ...res.cancelled.map((c) => ({ run_id: c.runId, status: "cancelled", state: "cancelled" })),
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

export function renderCancelResult(res: CancelResult, nonce: string, drain?: DrainState): string {
  const lines: string[] = [];
  if (drain) {
    lines.push(
      drain.draining
        ? drain.safeToUpdate
          ? "drain mode: ON - SAFE TO UPDATE (0 in-flight, 0 queued)"
          : `drain mode: ON - refusing new dispatches; waiting for ${drain.inFlight} in-flight, ${drain.queued} queued run(s) before safe_to_update`
        : `drain mode: OFF - accepting new dispatches (${drain.inFlight} in-flight, ${drain.queued} queued)`,
    );
  }
  for (const c of res.pending ?? [])
    lines.push(`stop pending: ${c.runId} is ${c.state}. Check get_run before retrying.`);
  for (const c of res.unconfirmed ?? [])
    lines.push(
      `stop unconfirmed: ${c.runId}. A child process may still be running. Inspect the workspace before retrying.`,
    );
  if (res.cancelled.length) {
    lines.push(`cancelled (${res.cancelled.length}):`);
    for (const c of res.cancelled) {
      const note =
        c.previousState === "queued"
          ? "dequeued before start - zero side effects"
          : c.hadSideEffects
            ? c.writeSummary
              ? `cancelled while running write turn - ${c.writeSummary.totalChanged} file(s) changed`
              : "cancelled while running write turn - inspect working tree / get_run for partial output & changed files"
            : "cancelled while running";
      lines.push(
        `  ${c.runId} (was ${c.previousState}${c.sessionId ? `, session=${c.sessionId}` : ""}${c.outputPath ? `, output-file=${safeField(c.outputPath, 180)}` : ""}): ${note}`,
      );
      if (c.writeSummary) {
        for (const wsLine of renderWriteSummaryLines(c.writeSummary, 15, false)) {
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
  if (lines.length === 0) lines.push("no matching active or queued runs to cancel");
  return `[${SERVER_NAME} ${nonce}] cancel_run\n${lines.join("\n")}`;
}
