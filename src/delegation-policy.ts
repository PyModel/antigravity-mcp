import path from "node:path";
import type { Config } from "./config.js";
import {
  classifyWriteTargets,
  rootInsideState,
  type Confinement,
  type ConfinementMode,
  type ReadOnlyWrapOptions,
  type WriteConfinementSpec,
} from "./confine.js";
import { redact, redactDeep } from "./egress.js";
import { AgyFailure, InvalidRequestError } from "./failure.js";
import { isEffort, type Effort, type ModelInfo, type ModelRegistry } from "./models.js";
import type { ModelPreference } from "./preferences.js";
import { defaultEntryForEffort, resolveDefaultChoice, resolveSelection } from "./routing.js";
import { truncate } from "./runner.js";
import type { WriteSummary } from "./run-store.js";
import { modeFor, TOOLS_BY_NAME } from "./tools.js";
import {
  captureFileManifest,
  createPreRunBackup,
  diffFileManifests,
  finalizeBackup,
  type BackupHandle,
  type FileManifest,
} from "./write-tracker.js";
import type { Delegation, DelegationRequest, ReadOnlyState } from "./delegation-types.js";

export interface SetPreferenceOptions {
  reviewerModel?: string;
  reviewerEffort?: Effort;
  toolEfforts?: Record<string, Effort>;
}

export function assertSafePathArg(label: string, value: string): void {
  if (value.includes("\0")) throw new InvalidRequestError(`${label} must not contain NUL bytes.`);
  if (/^\s*-/.test(value)) {
    throw new InvalidRequestError(
      `${label} starts with '-', which agy's argument parser would read as a flag.`,
    );
  }
}

export function dirsForRequest(req: DelegationRequest): string[] {
  const cwd = path.resolve(req.cwd);
  const raw = [...(req.dirs ?? []), ...req.tool.extraDirs(req.args, cwd)];
  return [...new Set(raw.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d))))];
}

export function normalizeDelegationRequest(req: DelegationRequest): DelegationRequest {
  assertSafePathArg("cwd", req.cwd);
  for (const dir of req.dirs ?? []) assertSafePathArg("dirs entry", dir);
  for (const dir of req.writableDirs ?? []) assertSafePathArg("writable_dirs entry", dir);
  for (const p of req.writePaths ?? []) assertSafePathArg("write_paths entry", p);
  if (req.agent) assertSafePathArg("agent", req.agent);
  if (req.project) assertSafePathArg("project", req.project);
  if (req.project && req.conversationId) {
    throw new InvalidRequestError(
      "Cannot combine `project` with `session_id`; a continued conversation already belongs to its project.",
    );
  }
  const cwd = path.resolve(req.cwd);
  const resolveRel = (list: string[] | undefined) =>
    list?.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d)));
  const dirs = resolveRel(req.dirs);
  const writableDirs = resolveRel(req.writableDirs);
  const writePaths = resolveRel(req.writePaths);
  return {
    ...req,
    cwd,
    ...(dirs ? { dirs } : {}),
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

export function writeConfinementPlanFor(
  req: DelegationRequest,
  roots: string[],
  cfg: Config,
  confinement: Confinement | undefined,
): { spec?: WriteConfinementSpec; label?: string; allowedPaths?: string[] } {
  if (modeFor(req.tool, req.write) === "plan") return {};
  const scope = req.writePaths?.length
    ? "paths"
    : (req.writeScope ?? (cfg.writeConfinement === "off" ? "unrestricted" : "workspace"));
  if (scope === "unrestricted") return {};
  const extraWritable = req.writableDirs ?? [];
  const allowedPaths =
    scope === "paths"
      ? [...(req.writePaths ?? []), ...extraWritable]
      : [...roots, ...extraWritable];
  const canEnforce = Boolean(confinement?.available && confinement.wrapWrite);
  if (!canEnforce) {
    if (cfg.writeConfinement === "require") {
      throw new AgyFailure(
        "agy_error",
        `Refusing write run: AGY_WRITE_CONFINEMENT=require but write confinement is unavailable ` +
          `(${confinement?.reason ?? "not configured"}).`,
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

  if (!model && !effort && existing && (opts.reviewerModel || opts.toolEfforts)) {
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
): Delegation {
  const scrubbed = cfg.redact ? redact(partial.output) : { text: partial.output, count: 0 };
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
  backup: boolean;
  scopeLabel?: string;
  allowedPaths?: string[];
  onSummary: (summary: WriteSummary) => void;
}): Promise<() => Promise<WriteSummary | undefined>> {
  const beforeManifest: FileManifest = await captureFileManifest(opts.roots, {
    includePaths: opts.writePaths,
  });
  const backupHandle: BackupHandle | undefined = opts.backup
    ? await createPreRunBackup(opts.runId, beforeManifest)
    : undefined;
  return async () => {
    const afterManifest = await captureFileManifest(opts.roots, {
      includePaths: opts.writePaths,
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
