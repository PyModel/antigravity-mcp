import { existsSync, statSync } from "node:fs";
import {
  buildCheckpointHandoffPrompt,
  type CheckpointStore,
  type ResumeSpec,
} from "./checkpoint.js";
import type { Priority } from "./concurrency.js";
import type { Config } from "./config.js";
import type { DispatchOutcome } from "./delegation-policy.js";
import type { DelegationRequest, WriteScope } from "./delegation-types.js";
import { InvalidRequestError } from "./failure.js";
import { captureGitAfter } from "./git-truth.js";
import type { Effort } from "./models.js";
import type { ProgressNotificationUpdate } from "./progress.js";
import type { CooldownRegistry } from "./quota.js";
import type { RunManager } from "./run-manager.js";
import { isTerminalState, type RunRecord, type RunState } from "./run-store.js";
import type { WriteProfile } from "./sandbox-profiles.js";
import { TOOLS_BY_NAME } from "./tools.js";

export type ResumeMode = "checkpoint" | "session";
export type BulkResumeStateFilter = "paused" | "interrupted" | "paused_or_interrupted";

export interface ResumeSingleRequest {
  runId: string;
  mode?: ResumeMode;
  question?: string;
  model?: string;
  effort?: Effort;
  excludeModelFamilies?: string[];
  write?: boolean;
  writeScope?: WriteScope;
  writePaths?: string[];
  writeProfiles?: WriteProfile[];
  backup?: boolean;
  briefPrecedence?: boolean;
  timeoutSec?: number;
  wrapUpSec?: number;
  maxTokens?: number;
  maxCacheReadTokens?: number;
  idleTimeoutSec?: number;
  priority?: Priority;
  background?: boolean;
  waitSec?: number;
  outputPath?: string;
  allowDuplicate?: boolean;
  clientRef?: string;
  title?: string;
  depthOverride?: number;
  keepAliveOnDisconnect?: () => boolean;
  /** Internal flag used by `resumeBulkRuns` when it already holds the per-prior claim. */
  _alreadyClaimed?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: ProgressNotificationUpdate) => void;
}

export interface BulkResumeRequest {
  runIds?: string[];
  state?: BulkResumeStateFilter;
  cwd?: string;
  maxAgeSec?: number;
  limit?: number;
  mode?: ResumeMode;
  question?: string;
  model?: string;
  effort?: Effort;
  excludeModelFamilies?: string[];
  write?: boolean;
  writeScope?: WriteScope;
  writePaths?: string[];
  writeProfiles?: WriteProfile[];
  backup?: boolean;
  briefPrecedence?: boolean;
  dryRun?: boolean;
  timeoutSec?: number;
  wrapUpSec?: number;
  maxTokens?: number;
  maxCacheReadTokens?: number;
  idleTimeoutSec?: number;
  priority?: Priority;
  allowDuplicate?: boolean;
  clientRef?: string;
  depthOverride?: number;
}

export interface BulkResumeItem {
  priorRunId: string;
  priorState?: RunState;
  tool?: string;
  cwd?: string;
  action: "resumed" | "would_resume" | "skipped" | "failed";
  newRunId?: string;
  mode?: ResumeMode;
  model?: string;
  reason?: string;
}

export interface BulkResumeResult {
  dryRun: boolean;
  mode: ResumeMode;
  total: number;
  resumed: number;
  wouldResume: number;
  skipped: number;
  failed: number;
  resumedRunIds: string[];
  items: BulkResumeItem[];
}

export interface ResumeHost {
  readonly cfg: Config;
  readonly runs: RunManager;
  readonly checkpoints: CheckpointStore;
  readonly cooldowns: CooldownRegistry;
  allowLeadingDash(): boolean;
  now(): number;
  tryClaimResume?: (priorRunId: string) => boolean;
  releaseResumeClaim?: (priorRunId: string) => void;
  dispatch(
    req: DelegationRequest,
    opts?: {
      background?: boolean;
      waitSec?: number;
      keepAliveOnDisconnect?: () => boolean;
      onDispatched?: (runId: string) => void;
    },
  ): Promise<DispatchOutcome>;
}

const DEFAULT_BULK_LIMIT = 20;
const MAX_BULK_LIMIT = 50;
const DEFAULT_BULK_MAX_AGE_SEC = 24 * 3600;

function extractDispatchedRunId(outcome: DispatchOutcome): string | undefined {
  if (outcome.kind === "detached" || outcome.kind === "saved") return outcome.record.runId;
  return outcome.delegation.runId;
}

/** Follows `resumedByRunId` links (cycle-safe) to the newest successor in the recovery chain. */
function resolveLatestInChain(
  runs: RunManager,
  start: RunRecord,
): { latest: RunRecord; danglingSuccessorId?: string } {
  const seen = new Set<string>([start.runId]);
  let cur = start;
  while (cur.resumedByRunId) {
    const nextId = cur.resumedByRunId;
    if (seen.has(nextId)) break;
    seen.add(nextId);
    const next = runs.get(nextId);
    if (!next) return { latest: cur, danglingSuccessorId: nextId };
    cur = next;
  }
  return { latest: cur };
}

function validatePriorForResume(
  prior: RunRecord,
  mode: ResumeMode,
  spec: ResumeSpec | null,
  opts: {
    write?: boolean;
    writeScope?: WriteScope;
    writePaths?: string[];
    question?: string;
  } = {},
): string | undefined {
  if (!isTerminalState(prior.state)) {
    return `Run "${prior.runId}" is still ${prior.state}; wait for it or pause it first.`;
  }
  if (prior.state === "completed") {
    return (
      `Run "${prior.runId}" already completed` +
      (prior.sessionId
        ? `; call follow_up with session_id="${prior.sessionId}" to continue its conversation.`
        : ".")
    );
  }
  if (prior.fanoutParent || prior.fanout) {
    return `Run "${prior.runId}" is a delegate_many parent; resume individual leg run_ids instead.`;
  }
  if (prior.treeKillUnconfirmed) {
    return `Refusing to resume "${prior.runId}": child process termination was unconfirmed. Confirm no process survives and inspect the workspace first.`;
  }
  if (opts.write === true && prior.lane !== "write") {
    return `Cannot escalate read-only run "${prior.runId}" to write mode on resume; start a new delegate call with write: true instead.`;
  }
  const effectiveWrite = opts.write !== undefined ? opts.write : prior.lane === "write";
  const hasExplicitWritePolicy = Boolean(opts.writeScope || opts.writePaths?.length);
  if (effectiveWrite && !spec && !hasExplicitWritePolicy) {
    return (
      `Refusing to resume write run "${prior.runId}": saved checkpoint policy is unavailable, ` +
      "so its original write_scope/write_paths cannot be verified. Pass explicit write_scope/write_paths " +
      "(or write: false for read-only recovery)."
    );
  }
  const promptFilePath = spec?.promptFile ?? prior.promptFile;
  const hasPromptFile = Boolean(promptFilePath && existsSync(promptFilePath));
  if (mode === "session") {
    if (!prior.sessionId || prior.failureKind === "session_not_found") {
      return `Run "${prior.runId}" has no resumable session_id; omit resume_mode (defaults to "checkpoint") for a cheap fresh-session checkpoint resume.`;
    }
  } else {
    const hasUsableContext = Boolean(
      hasPromptFile ||
      spec?.briefExcerpt ||
      prior.partialOutput ||
      prior.output ||
      (spec?.turns && spec.turns.length > 0) ||
      opts.question?.trim(),
    );
    if (!hasUsableContext) {
      return prior.promptFile && !hasPromptFile
        ? `Run "${prior.runId}" references brief file "${prior.promptFile}" which is unavailable on disk, and has no saved brief excerpt or output. Supply new guidance via \`question\` or start a fresh delegation.`
        : `Run "${prior.runId}" has no saved checkpoint brief, readable prompt_file, or partial output to resume from.`;
    }
  }
  return undefined;
}

/**
 * Resumes one paused, interrupted, timed-out, or failed run (`AG-22`).
 *
 * Defaults to cheap fresh-session `resume_mode: "checkpoint"` (zero L2
 * conversation-history replay), refreshing live git truth from `prior.gitBefore`
 * and routing around cooling quota models when `model` is omitted.
 */
export async function resumeSingleRun(
  host: ResumeHost,
  req: ResumeSingleRequest,
): Promise<DispatchOutcome> {
  const prior = host.runs.get(req.runId);
  if (!prior) {
    throw new InvalidRequestError(`Unknown run_id "${req.runId}".`);
  }
  const mode: ResumeMode = req.mode ?? "checkpoint";
  const spec = host.checkpoints.get(prior.runId);
  const invalidReason = validatePriorForResume(prior, mode, spec, {
    write: req.write,
    writeScope: req.writeScope,
    writePaths: req.writePaths,
    question: req.question,
  });
  if (invalidReason) throw new InvalidRequestError(invalidReason);

  const ownClaim = !req._alreadyClaimed && Boolean(host.tryClaimResume);
  if (ownClaim && !host.tryClaimResume!(prior.runId)) {
    throw new InvalidRequestError(`Recovery for run "${prior.runId}" is already in progress.`);
  }
  try {
    const latestPrior = host.runs.get(prior.runId) ?? prior;
    if (latestPrior.resumedByRunId) {
      const existing = host.runs.get(latestPrior.resumedByRunId);
      if (existing && !isTerminalState(existing.state)) {
        throw new InvalidRequestError(
          `Run "${prior.runId}" is already being resumed by "${existing.runId}" (${existing.state}).`,
        );
      }
    }

    const effectiveWrite = req.write !== undefined ? req.write : prior.lane === "write";
    const liveGit = prior.gitBefore ? await captureGitAfter(prior.gitBefore) : undefined;
    const promptFilePath = spec?.promptFile ?? prior.promptFile;
    const hasPromptFile = Boolean(promptFilePath && existsSync(promptFilePath));
    let promptFileBytes = 0;
    if (hasPromptFile && promptFilePath) {
      try {
        promptFileBytes = statSync(promptFilePath).size;
      } catch {
        promptFileBytes = 0;
      }
    }

    const excludeFamilies = [...(req.excludeModelFamilies ?? [])];
    // In checkpoint mode without an explicit model override, never re-pin a cooling
    // or quota-failed model; let Delegator.dispatch route automatically around cooldowns.
    const explicitModel = req.model;
    const explicitEffort = req.effort;

    const inheritSavedWritePaths = req.writeScope === undefined || req.writeScope === "paths";
    const baseWritePaths =
      req.writePaths ?? (inheritSavedWritePaths ? spec?.writePaths : undefined);
    const baseWriteScope =
      req.writeScope ?? spec?.writeScope ?? (baseWritePaths?.length ? "paths" : undefined);
    const pendingAfter =
      prior.startedAt === undefined && prior.after?.length ? prior.after : undefined;

    let nextReq: DelegationRequest;
    if (mode === "session") {
      const followTool = TOOLS_BY_NAME.get("follow_up")!;
      const noteParts: string[] = [];
      if (liveGit?.porcelain?.length || liveGit?.commits?.length) {
        noteParts.push(
          `Workspace git state refreshed after ${prior.state} (HEAD=${liveGit.afterHead?.slice(0, 12) ?? "unborn"}, ${liveGit.porcelain?.length ?? 0} dirty path(s)).`,
        );
      }
      noteParts.push(
        req.question?.trim() ||
          `Continue this task from where it stopped (${prior.state}); inspect current workspace state and do not redo finished work.`,
      );
      const question = noteParts.join("\n\n");
      nextReq = {
        tool: followTool,
        args: { session_id: prior.sessionId!, question },
        cwd: spec?.cwd ?? prior.cwd,
        ...(spec?.dirs?.length || prior.dirs?.length ? { dirs: spec?.dirs ?? prior.dirs } : {}),
        ...(spec?.referenceDirs?.length || prior.referenceDirs?.length
          ? { referenceDirs: spec?.referenceDirs ?? prior.referenceDirs }
          : {}),
        ...(spec?.writableDirs?.length || prior.writableDirs?.length
          ? { writableDirs: spec?.writableDirs ?? prior.writableDirs }
          : {}),
        conversationId: prior.sessionId!,
        ...(explicitModel ? { model: explicitModel } : {}),
        ...(explicitEffort ? { effort: explicitEffort } : {}),
        ...(excludeFamilies.length ? { excludeModelFamilies: excludeFamilies } : {}),
        write: effectiveWrite,
        ...(effectiveWrite && baseWriteScope ? { writeScope: baseWriteScope } : {}),
        ...(effectiveWrite && baseWritePaths?.length ? { writePaths: baseWritePaths } : {}),
        ...(effectiveWrite && (req.writeProfiles ?? spec?.writeProfiles)?.length
          ? { writeProfiles: req.writeProfiles ?? spec?.writeProfiles }
          : {}),
        ...(effectiveWrite && (req.backup ?? spec?.backup) !== undefined
          ? { backup: req.backup ?? spec?.backup }
          : {}),
        ...((req.briefPrecedence ?? spec?.briefPrecedence ?? prior.briefPrecedence) !== undefined
          ? {
              briefPrecedence:
                req.briefPrecedence ?? spec?.briefPrecedence ?? prior.briefPrecedence,
            }
          : {}),
        ...(spec?.sandbox !== undefined ? { sandbox: spec.sandbox } : {}),
        ...(spec?.slashCommands !== undefined ? { slashCommands: spec.slashCommands } : {}),
        ...(spec?.agent ? { agent: spec.agent } : {}),
        ...(spec?.remoteAgent !== undefined ? { remoteAgent: spec.remoteAgent } : {}),
        ...(spec?.jsonSchema ? { jsonSchema: spec.jsonSchema } : {}),
        ...((req.outputPath ?? spec?.outputPath ?? prior.outputPath)
          ? { outputPath: req.outputPath ?? spec?.outputPath ?? prior.outputPath }
          : {}),
        timeoutSec: req.timeoutSec ?? spec?.timeoutSec ?? prior.timeoutSec,
        ...((req.wrapUpSec ?? spec?.wrapUpSec) !== undefined
          ? { wrapUpSec: req.wrapUpSec ?? spec?.wrapUpSec }
          : {}),
        ...((req.maxTokens ?? spec?.maxTokens ?? prior.maxTokens) !== undefined
          ? { maxTokens: req.maxTokens ?? spec?.maxTokens ?? prior.maxTokens }
          : {}),
        ...((req.maxCacheReadTokens ?? spec?.maxCacheReadTokens ?? prior.maxCacheReadTokens) !==
        undefined
          ? {
              maxCacheReadTokens:
                req.maxCacheReadTokens ?? spec?.maxCacheReadTokens ?? prior.maxCacheReadTokens,
            }
          : {}),
        ...((req.idleTimeoutSec ?? spec?.idleTimeoutSec) !== undefined
          ? { idleTimeoutSec: req.idleTimeoutSec ?? spec?.idleTimeoutSec }
          : {}),
        priority: req.priority ?? spec?.priority ?? prior.priority,
        ...(pendingAfter ? { after: pendingAfter } : {}),
        ...(req.allowDuplicate !== undefined ? { allowDuplicate: req.allowDuplicate } : {}),
        ...(req.clientRef ? { clientRef: req.clientRef } : {}),
        ...((req.title ?? spec?.title ?? prior.title)
          ? { title: req.title ?? spec?.title ?? prior.title }
          : {}),
        resumedFromRunId: prior.runId,
        ...(req.depthOverride !== undefined ? { depthOverride: req.depthOverride } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
      };
    } else {
      const delegateTool = TOOLS_BY_NAME.get("delegate")!;
      const handoffPrompt = buildCheckpointHandoffPrompt({
        prior,
        spec,
        liveGit,
        hasPromptFile,
        promptFileBytes,
        question: req.question,
        redactOutput: host.cfg.redact,
        allowLeadingDash: host.allowLeadingDash(),
      });
      // If the prior model hit quota and is not yet marked cooling in this process,
      // still avoid re-pinning it (explicitModel is undefined so automatic routing runs).
      const modelForResume = explicitModel;
      // Keep prior.model out only if cooling; routing handles cooldowns automatically.
      void host.cooldowns;
      nextReq = {
        tool: delegateTool,
        args: {
          ...(handoffPrompt ? { prompt: handoffPrompt } : {}),
          ...(hasPromptFile ? { prompt_file: promptFilePath } : {}),
          write: effectiveWrite,
        },
        cwd: spec?.cwd ?? prior.cwd,
        ...(spec?.dirs?.length || prior.dirs?.length ? { dirs: spec?.dirs ?? prior.dirs } : {}),
        ...(spec?.referenceDirs?.length || prior.referenceDirs?.length
          ? { referenceDirs: spec?.referenceDirs ?? prior.referenceDirs }
          : {}),
        ...(spec?.writableDirs?.length || prior.writableDirs?.length
          ? { writableDirs: spec?.writableDirs ?? prior.writableDirs }
          : {}),
        ...(modelForResume ? { model: modelForResume } : {}),
        ...(explicitEffort ? { effort: explicitEffort } : {}),
        ...(excludeFamilies.length ? { excludeModelFamilies: excludeFamilies } : {}),
        write: effectiveWrite,
        ...(effectiveWrite && baseWriteScope ? { writeScope: baseWriteScope } : {}),
        ...(effectiveWrite && baseWritePaths?.length ? { writePaths: baseWritePaths } : {}),
        ...(effectiveWrite && (req.writeProfiles ?? spec?.writeProfiles)?.length
          ? { writeProfiles: req.writeProfiles ?? spec?.writeProfiles }
          : {}),
        ...(effectiveWrite && (req.backup ?? spec?.backup) !== undefined
          ? { backup: req.backup ?? spec?.backup }
          : {}),
        ...((req.briefPrecedence ?? spec?.briefPrecedence ?? prior.briefPrecedence) !== undefined
          ? {
              briefPrecedence:
                req.briefPrecedence ?? spec?.briefPrecedence ?? prior.briefPrecedence,
            }
          : {}),
        ...(spec?.sandbox !== undefined ? { sandbox: spec.sandbox } : {}),
        ...(spec?.slashCommands !== undefined ? { slashCommands: spec.slashCommands } : {}),
        ...(spec?.agent ? { agent: spec.agent } : {}),
        ...(spec?.project ? { project: spec.project } : {}),
        ...(spec?.remoteAgent !== undefined ? { remoteAgent: spec.remoteAgent } : {}),
        ...(spec?.jsonSchema ? { jsonSchema: spec.jsonSchema } : {}),
        ...(hasPromptFile ? { promptFile: promptFilePath } : {}),
        ...((req.outputPath ?? spec?.outputPath ?? prior.outputPath)
          ? { outputPath: req.outputPath ?? spec?.outputPath ?? prior.outputPath }
          : {}),
        timeoutSec: req.timeoutSec ?? spec?.timeoutSec ?? prior.timeoutSec,
        ...((req.wrapUpSec ?? spec?.wrapUpSec) !== undefined
          ? { wrapUpSec: req.wrapUpSec ?? spec?.wrapUpSec }
          : {}),
        ...((req.maxTokens ?? spec?.maxTokens ?? prior.maxTokens) !== undefined
          ? { maxTokens: req.maxTokens ?? spec?.maxTokens ?? prior.maxTokens }
          : {}),
        ...((req.maxCacheReadTokens ?? spec?.maxCacheReadTokens ?? prior.maxCacheReadTokens) !==
        undefined
          ? {
              maxCacheReadTokens:
                req.maxCacheReadTokens ?? spec?.maxCacheReadTokens ?? prior.maxCacheReadTokens,
            }
          : {}),
        ...((req.idleTimeoutSec ?? spec?.idleTimeoutSec) !== undefined
          ? { idleTimeoutSec: req.idleTimeoutSec ?? spec?.idleTimeoutSec }
          : {}),
        priority: req.priority ?? spec?.priority ?? prior.priority,
        ...(pendingAfter ? { after: pendingAfter } : {}),
        ...(req.allowDuplicate !== undefined ? { allowDuplicate: req.allowDuplicate } : {}),
        ...(req.clientRef ? { clientRef: req.clientRef } : {}),
        ...((req.title ?? spec?.title ?? prior.title)
          ? { title: req.title ?? spec?.title ?? prior.title }
          : {}),
        resumedFromRunId: prior.runId,
        // Preserve original brief across chained checkpoint resumes without wrapping handoff headers.
        originalBrief: spec?.briefExcerpt ?? "",
        ...(req.depthOverride !== undefined ? { depthOverride: req.depthOverride } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
      };
    }

    let linkedRunId: string | undefined;
    const outcome = await host.dispatch(nextReq, {
      background: req.background,
      waitSec: req.waitSec,
      keepAliveOnDisconnect: req.keepAliveOnDisconnect,
      onDispatched: (newRunId) => {
        linkedRunId = newRunId;
        host.runs.markResumed(prior.runId, newRunId);
      },
    });
    const newRunId = linkedRunId ?? extractDispatchedRunId(outcome);
    if (newRunId && !linkedRunId) host.runs.markResumed(prior.runId, newRunId);
    return outcome;
  } finally {
    if (ownClaim) host.releaseResumeClaim?.(prior.runId);
  }
}

/**
 * Bulk recovery across paused and/or interrupted runs (`AG-22`).
 *
 * Skips unconfirmed stops, fan-out parents, and runs already resumed by an
 * active or completed successor. Dispatches resumed runs in `background: true`
 * mode behind `Admission` concurrency/write-lock queues, or reports the exact
 * recovery plan when `dryRun: true`.
 */
export async function resumeBulkRuns(
  host: ResumeHost,
  req: BulkResumeRequest,
): Promise<BulkResumeResult> {
  const mode: ResumeMode = req.mode ?? "checkpoint";
  const dryRun = req.dryRun === true;
  const limit = Math.min(MAX_BULK_LIMIT, Math.max(1, req.limit ?? DEFAULT_BULK_LIMIT));
  const now = host.now();

  let candidates: Array<{ runId: string; record: RunRecord | null }> = [];
  if (req.runIds?.length) {
    const unique = [...new Set(req.runIds)].slice(0, limit);
    candidates = unique.map((runId) => ({ runId, record: host.runs.get(runId) }));
  } else {
    const filter: BulkResumeStateFilter = req.state ?? "paused_or_interrupted";
    const maxAgeMs = (req.maxAgeSec ?? DEFAULT_BULK_MAX_AGE_SEC) * 1000;
    const all = host.runs.list({
      limit: Number.MAX_SAFE_INTEGER,
      ...(req.cwd ? { cwd: req.cwd } : {}),
    });
    const matching = all
      .filter((r) => {
        if (filter === "paused" && r.state !== "paused") return false;
        if (filter === "interrupted" && r.state !== "interrupted") return false;
        if (
          filter === "paused_or_interrupted" &&
          r.state !== "paused" &&
          r.state !== "interrupted"
        ) {
          return false;
        }
        const stamp = r.finishedAt ?? r.enqueuedAt;
        return now - stamp <= maxAgeMs;
      })
      .slice(0, limit);
    candidates = matching.map((record) => ({ runId: record.runId, record }));
  }

  const candidateIds = new Set(candidates.map((c) => c.runId));
  const handledTargets = new Set<string>();
  const items: BulkResumeItem[] = [];
  const resumedRunIds: string[] = [];
  let resumed = 0;
  let wouldResume = 0;
  let skipped = 0;
  let failed = 0;

  for (const { runId, record } of candidates) {
    if (!record) {
      skipped++;
      items.push({ priorRunId: runId, action: "skipped", reason: "run_id not found" });
      continue;
    }
    const chain = resolveLatestInChain(host.runs, record);
    if (chain.danglingSuccessorId) {
      skipped++;
      items.push({
        priorRunId: record.runId,
        priorState: record.state,
        tool: record.tool,
        cwd: record.cwd,
        action: "skipped",
        reason: `already resumed by ${chain.danglingSuccessorId}`,
      });
      continue;
    }
    let target = chain.latest;
    if (target.runId !== record.runId) {
      if (!isTerminalState(target.state) || target.state === "completed") {
        skipped++;
        items.push({
          priorRunId: record.runId,
          priorState: record.state,
          tool: record.tool,
          cwd: record.cwd,
          action: "skipped",
          reason: `already resumed by ${target.runId} (${target.state})`,
        });
        continue;
      }
      if (candidateIds.has(target.runId) || handledTargets.has(target.runId)) {
        skipped++;
        items.push({
          priorRunId: record.runId,
          priorState: record.state,
          tool: record.tool,
          cwd: record.cwd,
          action: "skipped",
          reason: `superseded by newer attempt ${target.runId} in this batch`,
        });
        continue;
      }
    }
    handledTargets.add(target.runId);
    const spec = host.checkpoints.get(target.runId);
    const invalid = validatePriorForResume(target, mode, spec, {
      write: req.write,
      writeScope: req.writeScope,
      writePaths: req.writePaths,
      question: req.question,
    });
    if (invalid) {
      skipped++;
      items.push({
        priorRunId: target.runId,
        priorState: target.state,
        tool: target.tool,
        cwd: target.cwd,
        action: "skipped",
        reason: invalid,
      });
      continue;
    }
    if (dryRun) {
      wouldResume++;
      items.push({
        priorRunId: target.runId,
        priorState: target.state,
        tool: target.tool,
        cwd: target.cwd,
        action: "would_resume",
        mode,
        ...(req.model ? { model: req.model } : {}),
      });
      continue;
    }
    if (host.tryClaimResume && !host.tryClaimResume(target.runId)) {
      skipped++;
      items.push({
        priorRunId: target.runId,
        priorState: target.state,
        tool: target.tool,
        cwd: target.cwd,
        action: "skipped",
        reason: `recovery for ${target.runId} is already in progress`,
      });
      continue;
    }
    try {
      // Re-check chain under the claim in case another concurrent recovery just linked a successor.
      const freshTarget = host.runs.get(target.runId) ?? target;
      const freshChain = resolveLatestInChain(host.runs, freshTarget);
      if (
        freshChain.danglingSuccessorId ||
        (freshChain.latest.runId !== freshTarget.runId &&
          (!isTerminalState(freshChain.latest.state) || freshChain.latest.state === "completed"))
      ) {
        const refId = freshChain.danglingSuccessorId ?? freshChain.latest.runId;
        const refState = freshChain.danglingSuccessorId ? "" : ` (${freshChain.latest.state})`;
        skipped++;
        items.push({
          priorRunId: freshTarget.runId,
          priorState: freshTarget.state,
          tool: freshTarget.tool,
          cwd: freshTarget.cwd,
          action: "skipped",
          reason: `already resumed by ${refId}${refState}`,
        });
        continue;
      }
      target = freshTarget;
      const outcome = await resumeSingleRun(host, {
        runId: target.runId,
        mode,
        question: req.question,
        model: req.model,
        effort: req.effort,
        excludeModelFamilies: req.excludeModelFamilies,
        ...(req.write !== undefined ? { write: req.write } : {}),
        ...(req.writeScope ? { writeScope: req.writeScope } : {}),
        ...(req.writePaths?.length ? { writePaths: req.writePaths } : {}),
        ...(req.writeProfiles?.length ? { writeProfiles: req.writeProfiles } : {}),
        ...(req.backup !== undefined ? { backup: req.backup } : {}),
        ...(req.briefPrecedence !== undefined ? { briefPrecedence: req.briefPrecedence } : {}),
        timeoutSec: req.timeoutSec,
        ...(req.wrapUpSec !== undefined ? { wrapUpSec: req.wrapUpSec } : {}),
        ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        ...(req.maxCacheReadTokens !== undefined
          ? { maxCacheReadTokens: req.maxCacheReadTokens }
          : {}),
        ...(req.idleTimeoutSec !== undefined ? { idleTimeoutSec: req.idleTimeoutSec } : {}),
        priority: req.priority,
        ...(req.allowDuplicate !== undefined ? { allowDuplicate: req.allowDuplicate } : {}),
        background: true,
        clientRef: req.clientRef,
        ...(req.depthOverride !== undefined ? { depthOverride: req.depthOverride } : {}),
        _alreadyClaimed: true,
      });
      const newRunId = extractDispatchedRunId(outcome);
      resumed++;
      if (newRunId) resumedRunIds.push(newRunId);
      items.push({
        priorRunId: target.runId,
        priorState: target.state,
        tool: target.tool,
        cwd: target.cwd,
        action: "resumed",
        ...(newRunId ? { newRunId } : {}),
        mode,
        ...(outcome.kind === "detached" && outcome.record.model
          ? { model: outcome.record.model }
          : {}),
      });
    } catch (err) {
      failed++;
      items.push({
        priorRunId: target.runId,
        priorState: target.state,
        tool: target.tool,
        cwd: target.cwd,
        action: "failed",
        mode,
        reason: err instanceof Error ? err.message : String(err),
      });
    } finally {
      host.releaseResumeClaim?.(target.runId);
    }
  }

  return {
    dryRun,
    mode,
    total: candidates.length,
    resumed,
    wouldResume,
    skipped,
    failed,
    resumedRunIds,
    items,
  };
}
