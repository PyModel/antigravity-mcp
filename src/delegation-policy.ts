import path from "node:path";
import type { Capabilities } from "./capabilities.js";
import {
  AbortError,
  pathsOverlap,
  type Admission,
  type Lane,
  type Priority,
  type QueueBlocker,
} from "./concurrency.js";
import type { Config } from "./config.js";
import {
  classifyWriteTargets,
  rootInsideState,
  writableDirCoversRoot,
  type Confinement,
  type ConfinementMode,
  type ReadOnlyWrapOptions,
  type WriteConfinementSpec,
} from "./confine.js";
import { assertWithinRoots, canonical, redact, redactDeep } from "./egress.js";
import {
  assertSafePathArg,
  freezeFileScope,
  loadPromptFile,
  validateOutputPath,
  type FrozenFileScope,
  type LoadedPromptFile,
} from "./file-io.js";
import { AgyFailure, InvalidRequestError, markNotStarted } from "./failure.js";
export { assertSafePathArg } from "./file-io.js";
import {
  isEffort,
  resolveEntry,
  type Effort,
  type ModelInfo,
  type ModelRegistry,
} from "./models.js";
import type { ModelPreference, PreferenceStore } from "./preferences.js";
import type { CooldownRegistry } from "./quota.js";
import {
  defaultEntryForEffort,
  resolveDefaultChoice,
  resolveRoute,
  resolveSelection,
} from "./routing.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import type { RunRequest } from "./runner.js";
import {
  applyBriefPrecedence,
  assertPromptIsSendable,
  schemaFilePath,
  truncate,
} from "./runner-args.js";
import { computeRunFingerprint, type RunManager } from "./run-manager.js";
import { PROCESS_BOOT_ID, type RunRecord, type WriteSummary } from "./run-store.js";
import { bridgeSpend } from "./bridge-spend.js";
import type { UpstreamState } from "./upstream-breaker.js";
import { modeFor, TOOLS, TOOLS_BY_NAME } from "./tools.js";
import type { UsageLedger } from "./usage.js";
import type { WarmSessions } from "./warm.js";
import {
  captureFileManifest,
  createPreRunBackup,
  diffFileManifests,
  finalizeBackup,
  type BackupHandle,
  type FileManifest,
} from "./write-tracker.js";
import {
  DelegationDepthError,
  type Delegation,
  type DelegationRequest,
  type ReadOnlyState,
} from "./delegation-types.js";

export interface SetPreferenceOptions {
  reviewerModel?: string;
  reviewerEffort?: Effort;
  toolEfforts?: Record<string, Effort>;
}

export function dirsForRequest(req: DelegationRequest): string[] {
  const cwd = path.resolve(req.cwd);
  // Reference dirs are workspace roots only on read-only runs: a write run reads
  // them but neither locks nor may write them (`AG-24`).
  const reference = modeFor(req.tool, req.write) === "plan" ? (req.referenceDirs ?? []) : [];
  const raw = [...(req.dirs ?? []), ...reference, ...req.tool.extraDirs(req.args, cwd)];
  return [...new Set(raw.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d))))];
}

export function normalizeDelegationRequest(req: DelegationRequest): DelegationRequest {
  assertSafePathArg("cwd", req.cwd);
  for (const dir of req.dirs ?? []) assertSafePathArg("dirs entry", dir);
  for (const dir of req.referenceDirs ?? []) assertSafePathArg("reference_dirs entry", dir);
  for (const dir of req.writableDirs ?? []) assertSafePathArg("writable_dirs entry", dir);
  for (const p of req.writePaths ?? []) assertSafePathArg("write_paths entry", p);
  if (req.agent) assertSafePathArg("agent", req.agent);
  if (req.project) assertSafePathArg("project", req.project);
  if (req.promptFile) assertSafePathArg("prompt_file", req.promptFile);
  if (req.outputPath) assertSafePathArg("output_path", req.outputPath);
  if (req.project && req.conversationId) {
    throw new InvalidRequestError(
      "Cannot combine `project` with `session_id`; a continued conversation already belongs to its project.",
    );
  }
  const cwd = path.resolve(req.cwd);
  const resolveRel = (list: string[] | undefined) =>
    list?.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d)));
  const resolveWritePaths = (list: string[] | undefined) =>
    list?.map((raw) => {
      const trailing = raw.endsWith("/") || raw.endsWith("\\");
      const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw);
      return trailing && !resolved.endsWith("/") && !resolved.endsWith("\\")
        ? `${resolved}${path.sep}`
        : resolved;
    });
  const dirs = resolveRel(req.dirs);
  const referenceDirs = resolveRel(req.referenceDirs);
  const writableDirs = resolveRel(req.writableDirs);
  const writePaths = resolveWritePaths(req.writePaths);
  return {
    ...req,
    cwd,
    ...(dirs ? { dirs } : {}),
    ...(referenceDirs ? { referenceDirs: [...new Set(referenceDirs)] } : {}),
    ...(writableDirs ? { writableDirs: [...new Set(writableDirs)] } : {}),
    ...(writePaths ? { writePaths: [...new Set(writePaths)] } : {}),
  };
}

export function readOnlyModeFor(cfg: Config): ConfinementMode {
  return cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace";
}

export function readOnlyStateFor(
  req: DelegationRequest,
  cfg: Config,
  confinement: Confinement | undefined,
): ReadOnlyState | undefined {
  if (modeFor(req.tool, req.write) !== "plan") return undefined;
  if (req.remoteAgent ?? cfg.remoteAgent) {
    return {
      enforced: false,
      reason: "remote-agent runs in a cloud sandbox outside local macOS confinement",
    };
  }
  if (cfg.readOnlyEnforcement === "off") {
    return { enforced: false, reason: "AGY_READ_ONLY_ENFORCEMENT is off" };
  }
  if (!confinement?.available) {
    return { enforced: false, reason: confinement?.reason ?? "write confinement was not set up" };
  }
  if (rootInsideState([req.cwd, ...dirsForRequest(req)])) {
    return { enforced: false, reason: "a root is inside agy's own state directory" };
  }
  return { enforced: true, mode: confinement.mode ?? readOnlyModeFor(cfg) };
}

export function confineTargetsFor(
  req: DelegationRequest,
  cfg: Config,
  confinement: Confinement | undefined,
): { confineTo?: string[]; confineOpts?: ReadOnlyWrapOptions } {
  if (!readOnlyStateFor(req, cfg, confinement)?.enforced) return {};
  return {
    confineTo: [req.cwd, ...dirsForRequest(req)],
    confineOpts: {
      mode: readOnlyModeFor(cfg),
      ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
    },
  };
}

export interface WriteConfinementPlan {
  spec?: WriteConfinementSpec;
  label?: string;
  allowedPaths?: string[];
}

export function writeConfinementPlanFor(
  req: DelegationRequest,
  roots: string[],
  cfg: Config,
  confinement: Confinement | undefined,
): WriteConfinementPlan {
  if (modeFor(req.tool, req.write) === "plan") return {};
  const scope = req.writePaths?.length
    ? "paths"
    : (req.writeScope ?? (cfg.writeConfinement === "off" ? "unrestricted" : "workspace"));
  if (scope === "unrestricted") return {};
  if (scope === "paths" && !req.writePaths?.length) {
    throw new InvalidRequestError(
      'write_scope "paths" requires at least one entry in `write_paths`.',
    );
  }
  const extraWritable = req.writableDirs ?? [];
  const allowedPaths =
    scope === "paths"
      ? [...(req.writePaths ?? []), ...extraWritable]
      : [...roots, ...extraWritable];
  const canEnforce = Boolean(confinement?.available && confinement.wrapWrite);
  if (!canEnforce) {
    if (cfg.writeConfinement === "require") {
      throw markNotStarted(
        new AgyFailure(
          "agy_error",
          `Refusing write run: AGY_WRITE_CONFINEMENT=require but write confinement is unavailable ` +
            `(${confinement?.reason ?? "not configured"}).`,
        ),
      );
    }
    return {
      label:
        scope === "paths"
          ? `${req.writePaths!.length} path(s) (watched, not enforced)`
          : "workspace (watched, not enforced)",
      allowedPaths,
    };
  }
  if (scope === "paths") {
    const classified = classifyWriteTargets(req.writePaths!);
    return {
      spec: {
        scope: "paths",
        denyRoots: roots,
        allowedDirs: [...classified.dirs, ...extraWritable],
        allowedFiles: classified.files,
      },
      label: `enforced (${req.writePaths!.length} path(s))`,
      allowedPaths,
    };
  }
  return {
    spec: { scope: "workspace", allowedDirs: [...roots, ...extraWritable], allowedFiles: [] },
    label: "enforced (workspace)",
    allowedPaths,
  };
}

/** Validates and constructs the next `ModelPreference` from `set_model` inputs. */
export async function buildUpdatedPreference(
  model: string | undefined,
  effort: Effort | undefined,
  opts: SetPreferenceOptions,
  existing: ModelPreference | null,
  cfg: Config,
  models: ModelRegistry,
  available: ModelInfo[],
): Promise<ModelPreference> {
  let baseModel: string;
  let baseEffort: Effort | undefined;

  if (
    !model &&
    !effort &&
    existing &&
    (opts.reviewerModel || opts.reviewerEffort !== undefined || opts.toolEfforts)
  ) {
    baseModel = existing.model;
    baseEffort = existing.effort;
  } else if (!model && !effort) {
    const fallback = await resolveDefaultChoice(cfg, models);
    if (!fallback) {
      throw new Error(
        "set_model needs a `model`: the default could not be resolved against agy's model list.",
      );
    }
    baseModel = fallback.model;
    baseEffort = fallback.effort;
  } else {
    const target = model ?? defaultEntryForEffort(cfg, available);
    if (!target) {
      throw new InvalidRequestError("set_model requires a listed model or configured default.");
    }
    const pick = await resolveSelection(target, effort, available, models);
    const tier = available.find((m) => m.id === pick.model)?.effort;
    baseModel = pick.model!;
    baseEffort = isEffort(tier) ? tier : undefined;
  }

  let reviewerModel = existing?.reviewerModel;
  let reviewerEffort = existing?.reviewerEffort;
  if (opts.reviewerModel !== undefined) {
    const rPick = await resolveSelection(
      opts.reviewerModel,
      opts.reviewerEffort,
      available,
      models,
    );
    const rTier = available.find((m) => m.id === rPick.model)?.effort;
    reviewerModel = rPick.model!;
    reviewerEffort = isEffort(rTier) ? rTier : opts.reviewerEffort;
  } else if (opts.reviewerEffort !== undefined) {
    const targetReviewer = existing?.reviewerModel ?? cfg.reviewerModel;
    if (!targetReviewer) {
      throw new InvalidRequestError(
        "set_model received `reviewer_effort` without a `reviewer_model` (and no reviewer model is configured). " +
          "Pass `reviewer_model` together with `reviewer_effort`.",
      );
    }
    const resolvedId = resolveEntry(targetReviewer, available);
    if (!resolvedId) {
      throw new InvalidRequestError(
        `Reviewer model "${targetReviewer}" is not available. Run agy models and select a listed model ID.`,
      );
    }
    const rPick = (await models.forEffort(resolvedId, opts.reviewerEffort)) ?? {
      model: resolvedId,
    };
    const rTier = available.find((m) => m.id === rPick.model)?.effort;
    reviewerModel = rPick.model;
    reviewerEffort = isEffort(rTier) ? rTier : opts.reviewerEffort;
  }

  let toolEfforts = existing?.toolEfforts ? { ...existing.toolEfforts } : undefined;
  if (opts.toolEfforts) {
    toolEfforts ??= {};
    for (const [toolName, eff] of Object.entries(opts.toolEfforts)) {
      if (!TOOLS_BY_NAME.has(toolName)) {
        throw new InvalidRequestError(
          `Unknown tool "${toolName}" in tool_efforts. Known tools: ${[...TOOLS_BY_NAME.keys()].join(", ")}.`,
        );
      }
      toolEfforts[toolName] = eff;
    }
  }

  return {
    model: baseModel,
    ...(baseEffort ? { effort: baseEffort } : {}),
    ...(reviewerModel ? { reviewerModel } : {}),
    ...(reviewerEffort ? { reviewerEffort } : {}),
    ...(toolEfforts && Object.keys(toolEfforts).length ? { toolEfforts } : {}),
    setAt: new Date().toISOString(),
  };
}

/** Scrubs secrets before truncating output so no secret fragment can survive cut boundaries. */
export function finishDelegation(
  cfg: Config,
  partial: Omit<Delegation, "redactions" | "truncatedFrom">,
  onScrubbedOutput?: (text: string) => void,
): Delegation {
  const scrubbed = cfg.redact ? redact(partial.output) : { text: partial.output, count: 0 };
  onScrubbedOutput?.(scrubbed.text);
  const structured =
    cfg.redact && partial.structuredOutput !== undefined
      ? redactDeep(partial.structuredOutput)
      : undefined;
  const cut = truncate(scrubbed.text, cfg.maxOutputChars);
  return {
    ...partial,
    ...(structured ? { structuredOutput: structured.value } : {}),
    output: cut.text,
    ...(cut.from !== undefined ? { truncatedFrom: cut.from } : {}),
    redactions: scrubbed.count + (structured?.count ?? 0),
  };
}

/** Captures a pre-run manifest (and optional backup) and returns a collector for post-run diffing. */
export async function startWriteTracking(opts: {
  runId: string;
  roots: string[];
  cwd: string;
  writePaths?: string[];
  writableDirs?: string[];
  backup: boolean;
  scopeLabel?: string;
  allowedPaths?: string[];
  /**
   * The sandbox confines this run to `allowedPaths`, and the write lock lets a
   * disjoint writer share its checkout: attribute and back up only that scope,
   * or the other writer's files show up as this run's changes (PR #102 review).
   */
  scopeOnly?: boolean;
  onSummary: (summary: WriteSummary) => void;
}): Promise<() => Promise<WriteSummary | undefined>> {
  const canonWritePaths = (opts.writePaths ?? []).map((p) => canonical(p, opts.cwd));
  const excludeScratch = (opts.writableDirs ?? [])
    .map((dir) => path.resolve(opts.cwd, dir))
    .filter((resolvedDir) => {
      const cDir = canonical(resolvedDir, opts.cwd);
      return !canonWritePaths.some((wp) => pathsOverlap(cDir, wp));
    });
  const scoped = opts.scopeOnly === true && (opts.allowedPaths?.length ?? 0) > 0;
  const manifestOpts = scoped
    ? {
        includePaths: opts.writePaths?.length ? opts.writePaths : opts.allowedPaths,
        includeOnly: true,
        ...(excludeScratch.length ? { excludeDirs: excludeScratch } : {}),
      }
    : {
        includePaths: opts.writePaths,
        ...(excludeScratch.length ? { excludeDirs: excludeScratch } : {}),
      };
  const beforeManifest: FileManifest = await captureFileManifest(opts.roots, manifestOpts);
  const backupHandle: BackupHandle | undefined = opts.backup
    ? await createPreRunBackup(opts.runId, beforeManifest)
    : undefined;
  return async () => {
    const afterManifest = await captureFileManifest(opts.roots, {
      ...manifestOpts,
      previous: beforeManifest,
    });
    const summary = await diffFileManifests(beforeManifest, afterManifest, {
      cwd: opts.cwd,
      scopeLabel: opts.scopeLabel,
      allowedWritePaths: opts.allowedPaths,
    });
    if (backupHandle) {
      const keptDir = await finalizeBackup(backupHandle, summary);
      if (keptDir) summary.backupDir = keptDir;
    }
    opts.onSummary(summary);
    return summary;
  };
}

/** Admission load when a run was handed back queued: waiting runs and the slot limits. */
export interface QueueLoad {
  waiting: number;
  limit: number;
  writeLimit: number;
}

export interface PreparedDispatch {
  plan: boolean;
  roots: string[];
  briefPrecedence: boolean;
  rawPrompt: string;
  prompt: string;
  loadedPrompt?: LoadedPromptFile;
  outputTarget?: string;
  outputScope?: FrozenFileScope;
  readOnly: ReadOnlyState | undefined;
  writePlan: WriteConfinementPlan;
  mode: ReturnType<typeof modeFor>;
  lane: Lane;
  priority: Priority;
  maxTokens: number | undefined;
  maxCacheReadTokens: number | undefined;
  queueWaitSec: number | undefined;
  fingerprint: string;
}

/** Validates prompt/confinement constraints and derives scheduling metadata for a dispatch. */
export function prepareDispatchPlan(
  req: DelegationRequest,
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement | undefined,
): PreparedDispatch {
  const plan = modeFor(req.tool, req.write) === "plan";
  if (req.retryFailed && !req.idempotencyKey) {
    throw new InvalidRequestError("retry_failed requires idempotency_key.");
  }
  const roots = [req.cwd, ...dirsForRequest(req)];
  const readRoots = [...new Set([...roots, ...(req.writableDirs ?? [])])];
  if (plan && req.writableDirs?.length && writableDirCoversRoot(req.writableDirs, roots)) {
    throw new InvalidRequestError(
      "A writable scratch directory cannot equal or enclose a read-only workspace root. " +
        "Place scratch_dir strictly inside the repo (e.g. .scratch) or outside the repo (e.g. /tmp/scratch).",
    );
  }

  const readOnly = readOnlyStateFor(req, cfg, confinement);
  if (
    readOnly &&
    !readOnly.enforced &&
    (cfg.readOnlyEnforcement === "require" || cfg.readOnlyEnforcement === "strict")
  ) {
    throw markNotStarted(
      new AgyFailure(
        "agy_error",
        `Refusing a read-only run that cannot be confined (${readOnly.reason}). ` +
          `AGY_READ_ONLY_ENFORCEMENT=${cfg.readOnlyEnforcement} forbids falling back to watching the tree.`,
      ),
    );
  }
  const writePlan = writeConfinementPlanFor(req, roots, cfg, confinement);

  const promptScope = freezeFileScope({
    cwd: req.cwd,
    workspaceRoots: readRoots,
    allowedRoots: cfg.allowedRoots,
  });
  const loadedPrompt = req.promptFile ? loadPromptFile(req.promptFile, promptScope) : undefined;

  let outputScope: FrozenFileScope | undefined;
  let outputTarget: string | undefined;
  if (req.outputPath) {
    let allowedOutputRoots: string[];
    if (plan) {
      if (!req.writableDirs?.length) {
        throw new InvalidRequestError(
          "output_path on a read-only run requires an explicit `scratch_dir` or `writable_dirs` " +
            "(or set `write: true`) so read-only workspace roots remain immutable.",
        );
      }
      allowedOutputRoots = req.writableDirs;
    } else if (writePlan.spec?.scope === "paths" || req.writePaths?.length) {
      allowedOutputRoots = writePlan.allowedPaths ?? [
        ...(req.writePaths ?? []),
        ...(req.writableDirs ?? []),
      ];
    } else {
      allowedOutputRoots = readRoots;
    }
    outputScope = freezeFileScope({
      cwd: req.cwd,
      workspaceRoots: allowedOutputRoots,
      allowedRoots: cfg.allowedRoots,
    });
    outputTarget = validateOutputPath(req.outputPath, outputScope);
  }

  const briefPrecedence = req.briefPrecedence ?? cfg.briefPrecedence;
  const toolPrompt = req.tool.buildPrompt(req.args, req.cwd);
  const rawPrompt = loadedPrompt
    ? toolPrompt.trim()
      ? `${loadedPrompt.text}\n\n${toolPrompt}`
      : loadedPrompt.text
    : toolPrompt;
  const prompt = briefPrecedence ? applyBriefPrecedence(rawPrompt) : rawPrompt;
  assertPromptIsSendable(prompt, { allowLeadingDash: caps.has("--print") });

  const mode = modeFor(req.tool, req.write);
  const lane: Lane = plan ? "read" : "write";
  const priority: Priority = req.priority ?? (plan ? "high" : "normal");
  const maxTokens = req.maxTokens ?? cfg.maxTokensPerRun;
  const maxCacheReadTokens = req.maxCacheReadTokens ?? cfg.maxCacheReadTokensPerRun;
  const queueWaitSec = req.maxQueueWaitSec ?? cfg.maxQueueWaitSec;
  const fingerprint = computeRunFingerprint({
    tool: req.tool.name,
    cwd: req.cwd,
    lane,
    prompt: rawPrompt,
    conversationId: req.conversationId,
    writePaths: req.writePaths,
    outputPath: outputTarget,
  });
  return {
    plan,
    roots,
    briefPrecedence,
    rawPrompt,
    prompt,
    ...(loadedPrompt ? { loadedPrompt } : {}),
    ...(outputTarget && outputScope ? { outputTarget, outputScope } : {}),
    readOnly,
    writePlan,
    mode,
    lane,
    priority,
    maxTokens,
    maxCacheReadTokens,
    queueWaitSec,
    fingerprint,
  };
}

export type DispatchOutcome =
  | { kind: "completed"; delegation: Delegation; deduplicated?: boolean }
  | {
      kind: "detached";
      record: RunRecord;
      queuePosition?: number;
      queueLoad?: QueueLoad;
      queueBlocker?: QueueBlocker;
      deduplicated?: boolean;
    }
  | { kind: "saved"; record: RunRecord; deduplicated: true };

/** Builds the complete `agy_status` snapshot from the delegator's live subsystems. */
export function buildDelegatorStatus(parts: {
  cfg: Config;
  caps: Capabilities;
  confinement?: Confinement;
  prefs: PreferenceStore;
  ledger: UsageLedger;
  cooldowns: CooldownRegistry;
  admission: Admission;
  runs: RunManager;
  warm: WarmSessions;
  depth: number;
  /** The upstream breaker's state, when it is holding or probing. */
  upstream?: UpstreamState | undefined;
  /** false skips the run-store read; the live status view reports in-memory runs instead. */
  includeRecent?: boolean;
}) {
  const { cfg, caps, confinement, prefs, ledger, cooldowns, admission, runs, warm, depth } = parts;
  const enforced = cfg.readOnlyEnforcement !== "off" && confinement?.available === true;
  const mode = enforced
    ? (confinement?.mode ?? (cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace"))
    : undefined;
  const active = runs.active();
  const queuedWithPos = active.queued
    .map((r) => {
      const queueBlocker = admission.queueBlocker(r.runId);
      return {
        ...r,
        queuePosition: admission.queuePosition(r.runId),
        ...(queueBlocker ? { queueBlocker } : {}),
      };
    })
    .sort(
      (a, b) =>
        (a.queuePosition ?? 9999) - (b.queuePosition ?? 9999) || a.enqueuedAt - b.enqueuedAt,
    );
  const storeHealth = runs.storeHealth();
  return {
    preference: prefs.load(),
    askModel: cfg.askModel,
    agyVersion: caps.version,
    missingFlags: caps.missing,
    ...(caps.notInstalled ? { notInstalled: true } : {}),
    ...(storeHealth && storeHealth.failedWrites > 0 ? { runStore: storeHealth } : {}),
    spent: ledger.spent,
    ...(ledger.budget !== undefined ? { budget: ledger.budget } : {}),
    usage: ledger.rows(),
    cooldowns: cooldowns.active(),
    inFlight: admission.inFlight,
    inFlightRead: admission.inFlightRead,
    inFlightWrite: admission.inFlightWrite,
    queued: admission.queued,
    concurrency: {
      max: admission.maxConcurrency,
      maxWrite: admission.maxWriteConcurrency,
      ...(admission.maxQueueDepth !== undefined ? { maxQueueDepth: admission.maxQueueDepth } : {}),
      ...(cfg.maxQueueWaitSec !== undefined ? { maxQueueWaitSec: cfg.maxQueueWaitSec } : {}),
    },
    activeRuns: { running: active.running, queued: queuedWithPos },
    recentRuns:
      parts.includeRecent === false
        ? []
        : runs.list({ limit: 8 }).filter((r) => r.state !== "queued" && r.state !== "running"),
    bridgeSpend:
      parts.includeRecent === false
        ? []
        : bridgeSpend(
            runs.list({ limit: Number.MAX_SAFE_INTEGER }),
            { pid: process.pid, bootId: PROCESS_BOOT_ID },
            Date.now(),
          ),
    warm: warm.stats(),
    upstream: parts.upstream,
    depth,
    perToolEfforts: cfg.perToolEfforts,
    perToolModels: cfg.perToolModels,
    reviewerModel: cfg.reviewerModel,
    maxTokensPerRun: cfg.maxTokensPerRun,
    maxCacheReadTokensPerRun: cfg.maxCacheReadTokensPerRun,
    briefPrecedence: cfg.briefPrecedence,
    writeConfinement: cfg.writeConfinement,
    readOnly: {
      policy: cfg.readOnlyEnforcement,
      enforced,
      ...(mode ? { mode } : {}),
      ...(enforced
        ? {}
        : {
            reason:
              cfg.readOnlyEnforcement === "off"
                ? "AGY_READ_ONLY_ENFORCEMENT is off"
                : (confinement?.reason ?? "write confinement was not set up"),
          }),
    },
  };
}

/** Resolves a live run handle according to `background`, `waitSec`, and client abort policy. */
/**
 * Settles with `promise`, or rejects with AbortError once `signal` aborts. The run
 * behind `promise` keeps going: only this caller's wait ends.
 */
export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new AbortError();
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new AbortError());
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function awaitDispatchHandle(params: {
  handle: {
    runId: string;
    record: RunRecord;
    promise: Promise<Delegation>;
    controller: AbortController;
  };
  runs: RunManager;
  admission: Admission;
  signal?: AbortSignal;
  opts: { background?: boolean; waitSec?: number };
  deduplicated?: boolean;
  abortHandleOnSignal: boolean;
}): Promise<DispatchOutcome> {
  const { handle, runs, admission, signal, opts, deduplicated, abortHandleOnSignal } = params;
  const dupTag = deduplicated ? { deduplicated: true as const } : {};
  const queueLoad = (): QueueLoad => ({
    waiting: admission.queued,
    limit: admission.maxConcurrency,
    writeLimit: admission.maxWriteConcurrency,
  });
  if (opts.background || opts.waitSec === 0) {
    const queueBlocker =
      handle.record.state === "queued" ? admission.queueBlocker(handle.runId) : undefined;
    return {
      kind: "detached",
      record: { ...handle.record },
      queuePosition: admission.queuePosition(handle.runId),
      queueLoad: queueLoad(),
      ...(queueBlocker ? { queueBlocker } : {}),
      ...dupTag,
    };
  }
  if (opts.waitSec !== undefined && opts.waitSec > 0) {
    const waited = await runs.waitFor(handle.runId, opts.waitSec, signal);
    if (!waited.done) {
      const queueBlocker =
        waited.record.state === "queued" ? admission.queueBlocker(handle.runId) : undefined;
      return {
        kind: "detached",
        record: waited.record,
        queuePosition: admission.queuePosition(handle.runId),
        queueLoad: queueLoad(),
        ...(queueBlocker ? { queueBlocker } : {}),
        ...dupTag,
      };
    }
    return { kind: "completed", delegation: await handle.promise, ...dupTag };
  }
  if (!abortHandleOnSignal) {
    const delegation = signal ? await raceWithAbort(handle.promise, signal) : await handle.promise;
    return { kind: "completed", delegation, ...dupTag };
  }
  const onClientAbort = () => handle.controller.abort(signal?.reason);
  if (signal?.aborted) onClientAbort();
  else signal?.addEventListener("abort", onClientAbort, { once: true });
  try {
    return { kind: "completed", delegation: await handle.promise, ...dupTag };
  } finally {
    signal?.removeEventListener("abort", onClientAbort);
  }
}

/** Records partial/unknown spend from a failed attempt into the session usage ledger. */
export function recordFailedAttemptSpend(
  ledger: UsageLedger,
  model: string | undefined,
  err: unknown,
  runId?: string,
  tool?: string,
): void {
  const failure = err as
    | { usage?: AgyUsage; usageKnown?: boolean; finishedReason?: string; message?: string }
    | undefined;
  if (failure?.usage || failure?.usageKnown === false) {
    ledger.record(model, failure.usage ?? EMPTY_USAGE, failure.usageKnown !== false, {
      runId,
      tool,
      reason: failure.finishedReason ?? failure.message?.slice(0, 120) ?? "run failed mid-turn",
    });
  }
}

export function assertDepthAllowed(depth: number, max: number): void {
  if (depth >= max) throw new DelegationDepthError(depth, max);
}

/** Validates delegation depth, session token budget, and allowed workspace roots. */
export function assertDelegationAllowed(
  req: DelegationRequest,
  cfg: Config,
  depth: number,
  ledger: UsageLedger,
): void {
  assertDepthAllowed(depth, cfg.maxDelegationDepth);
  ledger.assertWithinBudget();
  const schemaPath = schemaFilePath(req.jsonSchema, req.cwd);
  assertWithinRoots(
    [
      req.cwd,
      ...dirsForRequest(req),
      ...(req.referenceDirs ?? []),
      ...(req.writableDirs ?? []),
      ...(req.writePaths ?? []),
      ...req.tool.touchedPaths(req.args, req.cwd),
      ...(schemaPath ? [schemaPath] : []),
    ],
    cfg.allowedRoots,
    req.cwd,
  );
}

/** Bounded LRU-like map of conversation ID -> model ID. */
export function rememberSessionModel(
  map: Map<string, string>,
  conversationId: string | undefined,
  model: string | undefined,
): void {
  if (!conversationId || !model) return;
  if (map.size >= 500 && !map.has(conversationId)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(conversationId, model);
}

/** Re-probes capabilities when degraded or notInstalled, respecting a bounded cooldown. */
export async function tryReprobeCapabilities(
  caps: Capabilities,
  reprobe: (() => Promise<Capabilities>) | undefined,
  lastAt: number,
  now: number,
  force: boolean,
  cooldownMs = 30_000,
): Promise<{ next?: Capabilities; improved: boolean; probedAt: number }> {
  if (!reprobe || (!caps.notInstalled && !caps.version.startsWith("unknown"))) {
    return { improved: false, probedAt: lastAt };
  }
  if (!force && now - lastAt < cooldownMs) return { improved: false, probedAt: lastAt };
  try {
    const next = await reprobe();
    return {
      next,
      improved: !next.notInstalled && !next.version.startsWith("unknown"),
      probedAt: now,
    };
  } catch {
    return { improved: false, probedAt: now };
  }
}

/** Builds the low-level `runAgy` request from a normalized delegation request and attempt bindings. */
export function buildRunAgyRequest(params: {
  req: DelegationRequest;
  prompt: string;
  model: string | undefined;
  effort: Effort | undefined;
  cfg: Config;
  confinement: Confinement | undefined;
  env: Record<string, string>;
  onSessionId: (id: string) => void;
  writeConfinement?: WriteConfinementSpec;
  onUpstreamAlive?: () => void;
  onChildSpawn?: (info: { pid: number; pgid?: number; logPath: string }) => void;
}): RunRequest {
  const { req, prompt, model, effort, cfg, confinement, env, onSessionId } = params;
  const dirs = [
    ...new Set([...dirsForRequest(req), ...(req.referenceDirs ?? []), ...(req.writableDirs ?? [])]),
  ];
  const { confineTo, confineOpts } = confineTargetsFor(req, cfg, confinement);
  return {
    prompt,
    cwd: req.cwd,
    ...(dirs.length ? { dirs } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    mode: modeFor(req.tool, req.write),
    ...(req.sandbox !== undefined ? { sandbox: req.sandbox } : {}),
    ...(req.slashCommands !== undefined ? { slashCommands: req.slashCommands } : {}),
    ...(req.agent ? { agent: req.agent } : {}),
    ...(req.project ? { project: req.project } : {}),
    ...(req.remoteAgent !== undefined ? { remoteAgent: req.remoteAgent } : {}),
    ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
    ...(req.conversationId ? { conversationId: req.conversationId } : {}),
    timeoutSec: req.timeoutSec,
    ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
    ...(req.maxCacheReadTokens !== undefined ? { maxCacheReadTokens: req.maxCacheReadTokens } : {}),
    ...(req.signal ? { signal: req.signal } : {}),
    env,
    onSessionId,
    ...(params.onChildSpawn ? { onSpawn: params.onChildSpawn } : {}),
    ...(params.onUpstreamAlive ? { onUpstreamAlive: params.onUpstreamAlive } : {}),
    ...(req.onProgress
      ? {
          onProgress: (p) =>
            req.onProgress?.({
              ...p,
              ...(model ? { model } : {}),
            }),
        }
      : {}),
    ...(confineTo ? { confineTo } : {}),
    ...(confineOpts ? { confineOpts } : {}),
    ...(params.writeConfinement ? { writeConfinement: params.writeConfinement } : {}),
  };
}

/** Computes the effective single-call model route for every tool with a routing chain. */
export async function computeEffectiveRoutes(
  cfg: Config,
  models: ModelRegistry,
  preference: ModelPreference | null,
): Promise<{ tool: string; models: string[]; error?: string }[]> {
  const rows: { tool: string; models: string[]; error?: string }[] = [];
  for (const tool of TOOLS) {
    if (!tool.chain) continue;
    try {
      const route = await resolveRoute(
        { toolName: tool.name, chain: tool.chain },
        preference,
        cfg,
        models,
      );
      rows.push({
        tool: tool.name,
        models: route.candidates.map((c) => c.model ?? "agy default (unverified)"),
      });
    } catch (error) {
      rows.push({ tool: tool.name, models: [], error: (error as Error).message });
    }
  }
  return rows;
}
