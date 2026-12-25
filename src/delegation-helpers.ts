import { BRIDGE_VERSION } from "./bridge-identity.js";
import {
  NotRepeatedError,
  treeMovedWarning,
  type DelegationDeps,
  type DelegationRequest,
  type ReadOnlyState,
} from "./delegation-types.js";
import { redact } from "./egress.js";
import { writeScrubbedOutputFile, type FrozenFileScope } from "./file-io.js";
import type { SeatbeltDenial } from "./run-store.js";
import {
  mergeSeatbeltDenials,
  pollSeatbeltDenials,
  querySeatbeltDenials,
  startSeatbeltLogStream,
  type SeatbeltLogStream,
} from "./sandbox-denials.js";
import { treeChanged, type TreeSnapshot } from "./worktree.js";
import type { CollectWrites } from "./write-tracker.js";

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

const VIDEO_FILE_RE = /\.(?:mp4|m4v|mov|webm|mkv|avi|mpe?g|3gp)$/i;

/**
 * The likely cause to name when a run given video files ran out of time or went
 * silent (issue #197); undefined for a run without video.
 */
export function videoStallAdvice(
  req: Pick<DelegationRequest, "tool" | "args" | "cwd">,
): string | undefined {
  if (!req.tool.touchedPaths(req.args, req.cwd).some((file) => VIDEO_FILE_RE.test(file))) {
    return undefined;
  }
  return (
    "The input includes video, which can stall inside agy or the model service. " +
    "Run one video at a time, or pass sampled frames (.jpg) plus the audio track (.mp3) instead."
  );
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
  paused?: boolean;
  unconfirmedKill?: boolean;
}): { text: string; reason: string; neverStarted: boolean } {
  const {
    err,
    acceptedTurns,
    pendingScrubbed,
    lastStreamedText,
    aborted,
    paused,
    unconfirmedKill,
  } = params;
  const cause = err instanceof NotRepeatedError ? err.cause : err;
  const causeObj = cause as { partialOutput?: unknown; finishedReason?: string } | undefined;
  const errObj = err as
    { steerTurnPartial?: string; partialOutput?: unknown; finishedReason?: string } | undefined;
  const finishedReason = causeObj?.finishedReason ?? errObj?.finishedReason;
  const neverStarted = acceptedTurns.length === 0 && finishedReason === "not_started";
  const currentPartial =
    pendingScrubbed ||
    lastStreamedText ||
    // The run record combines turns. The output file already has the accepted turns.
    (errObj?.steerTurnPartial ??
      ((typeof causeObj?.partialOutput === "string" ? causeObj.partialOutput : "") ||
        (typeof errObj?.partialOutput === "string" ? errObj.partialOutput : "")));
  const pieces = [...acceptedTurns, ...(currentPartial ? [currentPartial] : [])];
  const text = pieces.length > 1 ? joinSteerTurns(pieces) : (pieces[0] ?? "");
  const reason = unconfirmedKill
    ? "unconfirmed termination"
    : paused
      ? "paused"
      : aborted
        ? "cancelled"
        : (finishedReason ?? "failed");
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
  paused?: boolean;
  unconfirmedKill?: boolean;
  plan: boolean;
  readOnly: ReadOnlyState | undefined;
  beforeSnap: TreeSnapshot;
  fingerprint: () => Promise<TreeSnapshot>;
  rollbackSteers: (reason: string, uncertain?: boolean) => void;
  collectSeatbeltDenials: (settleMs?: number) => Promise<SeatbeltDenial[] | undefined>;
  /** Stops the run's live Seatbelt log stream when nothing will be collected. */
  releaseSeatbeltStream?: () => void;
  collectWriteSummary: CollectWrites | undefined;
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
    paused: params.paused,
    unconfirmedKill: params.unconfirmedKill,
  });
  const neverStarted = !turn1Completed && failed.neverStarted;
  if (!turn1Completed) {
    const uncertain = childSpawned && !neverStarted;
    params.rollbackSteers(
      uncertain
        ? "the first turn ended without confirming delivery"
        : params.unconfirmedKill
          ? "the run ended without confirming child process termination"
          : params.paused
            ? "the run was paused"
            : aborted
              ? "the run was cancelled"
              : "the run failed before starting",
      uncertain,
    );
  }
  if (
    !neverStarted &&
    plan &&
    err instanceof Error &&
    treeChanged(params.beforeSnap, await params.fingerprint())
  ) {
    err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
  }
  if (neverStarted) params.releaseSeatbeltStream?.();
  const seatbeltDenials = neverStarted
    ? undefined
    : await params.collectSeatbeltDenials(aborted ? 0 : FAILED_RUN_DENIAL_SETTLE_MS);
  if (params.collectWriteSummary) {
    // A process of an earlier attempt may have written, also when the last one never started.
    const neverRan = neverStarted && !childSpawned;
    const writeSummary = await params.collectWriteSummary({ neverRan });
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

/**
 * Retry budget for the Seatbelt log query after a failed, non-cancelled run. A clean
 * run queries once; a failed run may be failing because of a denial that Unified
 * Logging has not ingested yet, so it re-queries until a denial shows or this passes.
 * The run keeps its admission slot and write lock meanwhile, so keep this short; the
 * poll's last query starts after it, which covers a slow log without a longer wait.
 */
export const FAILED_RUN_DENIAL_SETTLE_MS = 2_000;

/**
 * Queries macOS Seatbelt denials for a confined run and records a privacy-safe fault entry (`AG-16`).
 * Reads the run's live `log stream` first and falls back to `log show`; `settleMs > 0`
 * re-queries until a denial appears or the budget passes, `0` queries once. Stops `stream`.
 * After a failed run, a log that no query could read is recorded as its own fault,
 * because the denial that explains the failure may be missing.
 */
export async function collectRunSeatbeltDenials(
  deps: Pick<DelegationDeps, "querySeatbeltDenials" | "spawn" | "faultLog">,
  denialTag: string | undefined,
  startedAtMs: number,
  settleMs = 0,
  stream?: SeatbeltLogStream,
): Promise<SeatbeltDenial[] | undefined> {
  if (!denialTag) {
    void stream?.stop();
    return undefined;
  }
  const logShow = deps.querySeatbeltDenials ?? (deps.spawn ? undefined : querySeatbeltDenials);
  if (!logShow && !stream) return undefined;
  const query = async (tag: string, startedAt: number) => {
    const live = stream?.denials() ?? [];
    if (live.length) return live;
    return logShow ? logShow(tag, startedAt) : [];
  };
  let logUnreadable = false;
  const polled = await pollSeatbeltDenials(query, denialTag, startedAtMs, {
    timeoutMs: settleMs,
  }).catch((): SeatbeltDenial[] => {
    logUnreadable = true;
    return [];
  });
  const denials = mergeSeatbeltDenials(polled, (await stream?.stop()) ?? []);
  if (!denials.length) {
    if (logUnreadable && settleMs > 0) {
      deps.faultLog?.record({
        // An existing category: an older bridge drops rows whose category it does not know.
        category: "degraded_probe",
        component: "confine",
        version: BRIDGE_VERSION,
        code: "seatbelt_log_unreadable",
        summary: "macOS log could not be read after a failed confined run; a denial may be missing",
      });
    }
    return undefined;
  }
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

/** One run's Seatbelt denial collection: a live stream from the first spawn, then `log show`. */
export interface SeatbeltCollector {
  /** Starts the live stream at the first child spawn; later calls do nothing. */
  start(): void;
  /** Collects denials and stops the stream; `settleMs > 0` re-queries a lagging log. */
  collect(settleMs?: number): Promise<SeatbeltDenial[] | undefined>;
  /** Stops the stream without collecting, for a run that never started. */
  release(): void;
}

export function seatbeltDenialCollector(
  deps: Pick<
    DelegationDeps,
    "querySeatbeltDenials" | "startSeatbeltLogStream" | "spawn" | "faultLog"
  >,
  denialTag: string | undefined,
  startedAtMs: number,
  maxLifetimeMs: number,
): SeatbeltCollector {
  const startStream =
    deps.startSeatbeltLogStream ?? (deps.spawn ? undefined : startSeatbeltLogStream);
  let stream: SeatbeltLogStream | undefined;
  let started = false;
  return {
    start() {
      if (started || !denialTag || !startStream) return;
      started = true;
      stream = startStream(denialTag, maxLifetimeMs);
    },
    collect: (settleMs = 0) =>
      collectRunSeatbeltDenials(deps, denialTag, startedAtMs, settleMs, stream),
    release() {
      void stream?.stop();
    },
  };
}
