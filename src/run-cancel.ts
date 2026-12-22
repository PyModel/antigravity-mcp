import { PAUSE_ABORT_REASON, type RunCheckpoint } from "./checkpoint.js";
import type { ClientSession } from "./delegation-types.js";
import type { LiveRunHandle } from "./run-manager.js";
import { isTerminalState, type RunRecord, type RunState, type WriteSummary } from "./run-store.js";

export interface StoppedRunOutcome {
  runId: string;
  previousState: RunState;
  sessionId?: string;
  hadSideEffects: boolean;
  /** Collected diff/git summary when a running write turn settled before cancel/pause returned (`AG-23`). */
  writeSummary?: WriteSummary;
  outputPath?: string;
  checkpoint?: RunCheckpoint;
  /** True when paused run has usable checkpoint or fallback context for `follow_up(resume_run_id=...)`. */
  canResume?: boolean;
  /** Set when `pause: true` targeted a fan-out parent (cancelled instead of paused). */
  fanoutNotPausable?: boolean;
  /** Child leg run IDs when a fan-out parent was cancelled via `pause: true`. */
  fanoutLegs?: string[];
}

export interface CancelResult {
  cancelled: StoppedRunOutcome[];
  paused?: StoppedRunOutcome[];
  alreadyFinished: { runId: string; state: RunState }[];
  /** Queued or running in another bridge process: this one cannot stop it. */
  otherProcess: { runId: string; state: RunState; pid: number }[];
  pending?: { runId: string; state: RunState }[];
  unconfirmed?: { runId: string; state: RunState }[];
  notFound: string[];
  /** Matching runs that a bulk request left alone, because another host session started them. */
  otherSessions?: number;
}

export async function cancelRuns(
  liveRuns: ReadonlyMap<string, LiveRunHandle>,
  get: (id: string) => RunRecord | null,
  opts: {
    runId?: string;
    allQueued?: boolean;
    all?: boolean;
    pause?: boolean;
    client?: ClientSession;
  },
): Promise<CancelResult> {
  const result: CancelResult = {
    cancelled: [],
    alreadyFinished: [],
    otherProcess: [],
    notFound: [],
  };
  const targets: LiveRunHandle[] = [];

  if (opts.runId) {
    const live = liveRuns.get(opts.runId);
    if (live) {
      targets.push(live);
    } else {
      const saved = get(opts.runId);
      if (!saved) result.notFound.push(opts.runId);
      else if (saved.treeKillUnconfirmed)
        (result.unconfirmed ??= []).push({ runId: saved.runId, state: saved.state });
      else if (!isTerminalState(saved.state)) {
        // The store heals a dead owner's run to interrupted, so this one's owner is alive.
        result.otherProcess.push({ runId: saved.runId, state: saved.state, pid: saved.pid });
      } else result.alreadyFinished.push({ runId: saved.runId, state: saved.state });
    }
  } else if (opts.all || opts.allQueued) {
    for (const h of liveRuns.values()) {
      if (!opts.all && h.record.state !== "queued") continue;
      if (!opts.client || h.client === opts.client) targets.push(h);
      else if (!isTerminalState(h.record.state)) {
        result.otherSessions = (result.otherSessions ?? 0) + 1;
      }
    }
  }

  const activeTargets: { handle: LiveRunHandle; prev: RunState }[] = [];
  for (const handle of targets) {
    const prev = handle.record.state;
    if (isTerminalState(prev)) {
      const observed = { runId: handle.runId, state: prev };
      if (handle.record.treeKillUnconfirmed) (result.unconfirmed ??= []).push(observed);
      else result.alreadyFinished.push(observed);
      continue;
    }
    activeTargets.push({ handle, prev });
  }
  // Abort queued runs BEFORE running runs, synchronously before any await, so
  // releasing a running slot can never dequeue and spawn a queued target.
  activeTargets.sort((a, b) => (a.prev === "queued" ? 0 : 1) - (b.prev === "queued" ? 0 : 1));
  for (const { handle } of activeTargets) {
    handle.controller.abort(
      opts.pause ? PAUSE_ABORT_REASON : new Error(`Run ${handle.runId} cancelled via cancel_run.`),
    );
  }
  // Wait in parallel so dequeue / kill settles and persists final state & partial output.
  await Promise.all(
    activeTargets.map(({ handle }) => {
      let timer: NodeJS.Timeout | undefined;
      return Promise.race([
        handle.promise.then(
          () => {},
          () => {},
        ),
        new Promise<void>((r) => {
          timer = setTimeout(r, 3_000);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    }),
  );
  for (const { handle, prev } of activeTargets) {
    const latest = get(handle.runId) ?? handle.record;
    const observed = { runId: handle.runId, state: latest.state };
    if (latest.treeKillUnconfirmed) (result.unconfirmed ??= []).push(observed);
    else if (!isTerminalState(latest.state)) (result.pending ??= []).push(observed);
    else if (latest.state === "paused") {
      const saved = latest.checkpoint?.saved !== false;
      const canResume = Boolean(
        (saved && latest.checkpoint?.hasBrief) ||
        latest.promptFile ||
        latest.partialOutput ||
        latest.output ||
        latest.sessionId,
      );
      (result.paused ??= []).push({
        runId: handle.runId,
        previousState: prev,
        ...(latest.sessionId ? { sessionId: latest.sessionId } : {}),
        hadSideEffects: prev === "running" && handle.record.lane === "write",
        ...(latest.writeSummary ? { writeSummary: latest.writeSummary } : {}),
        ...(latest.outputPath ? { outputPath: latest.outputPath } : {}),
        ...(latest.checkpoint ? { checkpoint: latest.checkpoint } : {}),
        canResume,
      });
    } else if (latest.state !== "cancelled") result.alreadyFinished.push(observed);
    else {
      const isFanout = latest.fanoutParent === true || Boolean(latest.fanout);
      const fanoutLegs =
        opts.pause && isFanout
          ? (latest.fanout?.legs ?? []).flatMap((l) => (l.runId ? [l.runId] : []))
          : [];
      result.cancelled.push({
        runId: handle.runId,
        previousState: prev,
        ...(latest.sessionId ? { sessionId: latest.sessionId } : {}),
        hadSideEffects: prev === "running" && handle.record.lane === "write",
        ...(latest.writeSummary ? { writeSummary: latest.writeSummary } : {}),
        ...(latest.outputPath ? { outputPath: latest.outputPath } : {}),
        ...(opts.pause && isFanout ? { fanoutNotPausable: true } : {}),
        ...(fanoutLegs.length ? { fanoutLegs } : {}),
      });
    }
  }
  return result;
}
