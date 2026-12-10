import { BRIDGE_VERSION } from "./bridge-identity.js";
import {
  NotRepeatedError,
  treeMovedWarning,
  type DelegationDeps,
  type ReadOnlyState,
} from "./delegation-types.js";
import { redact } from "./egress.js";
import { writeScrubbedOutputFile, type FrozenFileScope } from "./file-io.js";
import type { SeatbeltDenial, WriteSummary } from "./run-store.js";
import { querySeatbeltDenials } from "./sandbox-denials.js";
import { treeChanged, type TreeSnapshot } from "./worktree.js";

export interface OutputFileMeta {
  outputPath?: string;
  outputBytes?: number;
  outputError?: string;
}

/**
 * Writes the scrubbed answer to `output_path`. A run that ended early
 * says so in the file's first line, so a partial report is never
 * mistaken for a finished one (`AG-23`).
 */
export function writeDelegationOutputFile(
  outputTarget: string | undefined,
  outputScope: FrozenFileScope | undefined,
  redactOutput: boolean,
  text: string,
  endedEarly?: string,
): OutputFileMeta {
  if (!outputTarget || !outputScope) return {};
  const banner = endedEarly
    ? `[antigravity-mcp] partial output: the run ended early (${endedEarly}); the text below may be incomplete.\n\n`
    : "";
  try {
    const written = writeScrubbedOutputFile(outputTarget, {
      scope: outputScope,
      text: `${banner}${text}`,
      redact: redactOutput,
    });
    return { outputPath: written.path, outputBytes: written.bytes };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    return { outputError: redactOutput ? redact(rawMsg).text : rawMsg };
  }
}

/** Joins turn outputs with the standard steering boundary separator. */
export function joinSteerTurns(turns: readonly string[]): string {
  return turns
    .map((t, i) =>
      i === 0 ? t : `--- turn ${i + 1}, after the orchestrator's steering ---\n\n${t}`,
    )
    .join("\n\n");
}

/**
 * Extracts combined partial text (across already-accepted turns plus the failed
 * turn, unwrapping `NotRepeatedError.cause`) and the failure reason for `output_path` (`S4`).
 */
export function extractFailureOutput(params: {
  err: unknown;
  acceptedTurns: readonly string[];
  pendingScrubbed: string;
  lastStreamedText: string;
  aborted: boolean;
}): { text: string; reason: string; neverStarted: boolean } {
  const { err, acceptedTurns, pendingScrubbed, lastStreamedText, aborted } = params;
  const cause = err instanceof NotRepeatedError ? err.cause : err;
  const causeObj = cause as { partialOutput?: unknown; finishedReason?: string } | undefined;
  const errObj = err as { partialOutput?: unknown; finishedReason?: string } | undefined;
  const finishedReason = causeObj?.finishedReason ?? errObj?.finishedReason;
  const neverStarted = acceptedTurns.length === 0 && finishedReason === "not_started";
  const currentPartial =
    pendingScrubbed ||
    lastStreamedText ||
    (typeof causeObj?.partialOutput === "string" ? causeObj.partialOutput : "") ||
    (typeof errObj?.partialOutput === "string" ? errObj.partialOutput : "");
  const pieces = [...acceptedTurns, ...(currentPartial ? [currentPartial] : [])];
  const text = pieces.length > 1 ? joinSteerTurns(pieces) : (pieces[0] ?? "");
  const reason = aborted ? "cancelled" : (finishedReason ?? "failed");
  return { text, reason, neverStarted };
}

/**
 * Runs post-failure cleanup for single-turn and steered-turn delegations (`S4`):
 * rolls back undelivered folded steers, appends read-only tree warnings, collects
 * Seatbelt denials and write/git summaries, and writes any partial output to `output_path`.
 */
export async function finalizeFailedDelegation(params: {
  err: unknown;
  turn1Completed: boolean;
  childSpawned: boolean;
  aborted: boolean;
  plan: boolean;
  readOnly: ReadOnlyState | undefined;
  beforeSnap: TreeSnapshot;
  fingerprint: () => Promise<TreeSnapshot>;
  rollbackSteers: (reason: string) => void;
  collectSeatbeltDenials: () => Promise<SeatbeltDenial[] | undefined>;
  collectWriteSummary: (() => Promise<WriteSummary | undefined>) | undefined;
  outputTarget: string | undefined;
  writeOutputFile: (text: string, endedEarly?: string) => OutputFileMeta;
  acceptedTurns: readonly string[];
  pendingScrubbed: string;
  lastStreamedText: string;
}): Promise<void> {
  const { err, turn1Completed, childSpawned, aborted, plan, readOnly } = params;
  const failed = extractFailureOutput({
    err,
    acceptedTurns: params.acceptedTurns,
    pendingScrubbed: params.pendingScrubbed,
    lastStreamedText: params.lastStreamedText,
    aborted,
  });
  const neverStarted = !turn1Completed && failed.neverStarted;
  if (!turn1Completed && (neverStarted || !childSpawned || aborted)) {
    params.rollbackSteers(aborted ? "the run was cancelled" : "the run failed before starting");
  }
  if (
    !neverStarted &&
    plan &&
    err instanceof Error &&
    treeChanged(params.beforeSnap, await params.fingerprint())
  ) {
    err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
  }
  const seatbeltDenials = neverStarted ? undefined : await params.collectSeatbeltDenials();
  if (params.collectWriteSummary && !neverStarted) {
    const writeSummary = await params.collectWriteSummary();
    if (writeSummary) {
      if (seatbeltDenials?.length) writeSummary.seatbeltDenials = seatbeltDenials;
      if (err instanceof Error) Object.assign(err, { writeSummary });
    }
  }
  if (seatbeltDenials?.length && err instanceof Error) {
    Object.assign(err, { seatbeltDenials });
  }
  if (params.outputTarget && !neverStarted && failed.text && err instanceof Error) {
    Object.assign(err, params.writeOutputFile(failed.text, failed.reason));
  }
}

/** Queries macOS Seatbelt denials for a confined run and records a privacy-safe fault entry (`AG-16`). */
export async function collectRunSeatbeltDenials(
  deps: Pick<DelegationDeps, "querySeatbeltDenials" | "spawn" | "faultLog">,
  denialTag: string | undefined,
  startedAtMs: number,
): Promise<SeatbeltDenial[] | undefined> {
  if (!denialTag) return undefined;
  const query = deps.querySeatbeltDenials ?? (deps.spawn ? undefined : querySeatbeltDenials);
  if (!query) return undefined;
  const denials = await query(denialTag, startedAtMs).catch(() => []);
  if (!denials.length) return undefined;
  const procs = [...new Set(denials.map((d) => d.process))].slice(0, 4).join(",");
  const ops = [...new Set(denials.map((d) => d.operation))].slice(0, 4).join(",");
  deps.faultLog?.record({
    category: "sandbox_denied",
    component: "confine",
    version: BRIDGE_VERSION,
    code: "seatbelt_denied",
    summary: `macOS Seatbelt denied ${denials.length} path(s) (proc=${procs}; op=${ops})`,
  });
  return denials;
}
