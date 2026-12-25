import path from "node:path";
import type { Config } from "./config.js";
import {
  rootInsideState,
  type Confinement,
  type ConfinementMode,
  type ReadOnlyWrapOptions,
} from "./confine.js";
import type { DelegationRequest, ReadOnlyState } from "./delegation-types.js";
import { AgyFailure, markNotStarted } from "./failure.js";
import { modeFor } from "./tools.js";

export function dirsForRequest(req: DelegationRequest): string[] {
  const cwd = path.resolve(req.cwd);
  // Reference dirs are workspace roots only on read-only runs: a write run reads
  // them but neither locks nor may write them (`AG-24`).
  const reference = modeFor(req.tool, req.write) === "plan" ? (req.referenceDirs ?? []) : [];
  const raw = [...(req.dirs ?? []), ...reference, ...req.tool.extraDirs(req.args, cwd)];
  return [...new Set(raw.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d))))];
}

function readOnlyModeFor(req: DelegationRequest, cfg: Config): ConfinementMode {
  return req.afterConfinedWrite || cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace";
}

function readOnlyStateFor(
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
  if (cfg.readOnlyEnforcement === "off" && !req.afterConfinedWrite) {
    return { enforced: false, reason: "AGY_READ_ONLY_ENFORCEMENT is off" };
  }
  if (!confinement?.available) {
    return { enforced: false, reason: confinement?.reason ?? "write confinement was not set up" };
  }
  if (rootInsideState([req.cwd, ...dirsForRequest(req)])) {
    return { enforced: false, reason: "a root is inside agy's own state directory" };
  }
  return {
    enforced: true,
    mode: readOnlyModeFor(req, cfg),
  };
}

/**
 * The read-only state of a run about to start. Throws when the policy demands
 * confinement and this run cannot have it, so no turn starts unconfined.
 */
export function admitReadOnly(
  req: DelegationRequest,
  cfg: Config,
  confinement: Confinement | undefined,
): ReadOnlyState | undefined {
  const readOnly = readOnlyStateFor(req, cfg, confinement);
  const policy = cfg.readOnlyEnforcement;
  const required = req.afterConfinedWrite
    ? "It follows a confined write turn, so it must be confined too."
    : policy === "require" || policy === "strict"
      ? `AGY_READ_ONLY_ENFORCEMENT=${policy} forbids falling back to watching the tree.`
      : undefined;
  if (readOnly && !readOnly.enforced && required) {
    throw markNotStarted(
      new AgyFailure(
        "agy_error",
        `Refusing a read-only run that cannot be confined (${readOnly.reason}). ${required}`,
      ),
    );
  }
  return readOnly;
}

export function confineTargetsFor(
  req: DelegationRequest,
  cfg: Config,
  confinement: Confinement | undefined,
): { confineTo?: string[]; confineOpts?: ReadOnlyWrapOptions } {
  if (!readOnlyStateFor(req, cfg, confinement)?.enforced) return {};
  return {
    confineTo: [req.cwd, ...dirsForRequest(req), ...(req.afterConfinedWrite?.readonlyDirs ?? [])],
    confineOpts: {
      mode: readOnlyModeFor(req, cfg),
      ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
      ...(req.denialTag ? { denialTag: req.denialTag } : {}),
    },
  };
}
