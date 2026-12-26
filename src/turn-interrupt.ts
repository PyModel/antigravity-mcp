import { STEER_INTERRUPT_REASON } from "./soft-deadline.js";
import type { SteerBox } from "./steering.js";

export interface InterruptibleTurn {
  signal: AbortSignal;
  /** agy named the session of the attempt that runs now. */
  sessionStarted(sessionId: string): void;
  /** The attempt ended. The next one of this turn opens a session of its own. */
  attemptEnded(): void;
  wasSteerInterrupted(): boolean;
  close(): void;
}

/**
 * Lets `steer_run({ mode: "interrupt" })` stop one turn of a run, for as long as there is a
 * session to continue: the one that the turn resumes, or the one that agy named since.
 * Without it, stopping the turn would lose the run.
 */
export function openInterruptibleTurn(opts: {
  steers: SteerBox;
  runId: string;
  signal: AbortSignal;
  resumes?: string;
}): InterruptibleTurn {
  const { steers, runId, signal, resumes } = opts;
  let sessionId = resumes;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onOuterAbort();
  else signal.addEventListener("abort", onOuterAbort, { once: true });
  steers.setInterruptHook(runId, () => {
    if (controller.signal.aborted || !sessionId) return false;
    controller.abort(STEER_INTERRUPT_REASON);
    return true;
  });
  return {
    signal: controller.signal,
    sessionStarted: (id) => void (sessionId = id),
    attemptEnded: () => void (sessionId = resumes),
    wasSteerInterrupted: () =>
      controller.signal.aborted &&
      controller.signal.reason === STEER_INTERRUPT_REASON &&
      !signal.aborted,
    close: () => {
      steers.setInterruptHook(runId, undefined);
      signal.removeEventListener("abort", onOuterAbort);
    },
  };
}
