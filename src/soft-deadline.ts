/**
 * Soft-deadline two-phase wrap-up (`AG-11` / `E3` / `OP10`) and mid-turn
 * interrupt steering helpers (`AG-11` / `E27`).
 */
import type { Delegation } from "./delegation-types.js";
import { EMPTY_USAGE, type AgyUsage, type DeniedAction } from "./envelope.js";
import { truncate } from "./runner-args.js";
import { addUsage, STEERED_INTERRUPT } from "./steering.js";
import type { ToolDef } from "./tools.js";

/** Minimum work budget (seconds) required before reserving a soft-deadline wrap-up window. */
export const MIN_WORK_BUDGET_SEC = 15;
/** Minimum wrap-up reserve (seconds) required to launch a read-only wrap-up turn. */
export const MIN_WRAP_UP_BUDGET_SEC = 15;

/** Sentinel abort reason distinguishing an opt-in mid-turn steer interrupt from `cancel_run`. */
export const STEER_INTERRUPT_REASON = Symbol("agy_steer_interrupt");

export const SOFT_DEADLINE_WRAP_UP_PROMPT =
  "Soft deadline reached. Do not edit files or run long checks. " +
  "Summarize cleanly: (1) completed work, (2) unfinished items, " +
  "(3) current git and test state, and (4) exact next steps in the requested format.";

export interface SoftDeadlinePlan {
  enabled: boolean;
  workSec: number;
  wrapUpSec: number;
}

/** Splits `timeoutSec` into a work phase + read-only wrap-up reserve when configured and safe. */
export function computeSoftDeadlinePlan(timeoutSec: number, wrapUpSec: number): SoftDeadlinePlan {
  if (
    !Number.isFinite(wrapUpSec) ||
    wrapUpSec < MIN_WRAP_UP_BUDGET_SEC ||
    timeoutSec < wrapUpSec + MIN_WORK_BUDGET_SEC
  ) {
    return { enabled: false, workSec: timeoutSec, wrapUpSec: 0 };
  }
  return {
    enabled: true,
    workSec: timeoutSec - wrapUpSec,
    wrapUpSec,
  };
}

/** Wraps a tool definition as strictly read-only for the Phase-2 soft-deadline summary turn. */
export function makeReadOnlyWrapUpTool(tool: ToolDef): ToolDef {
  return { ...tool, privilege: "read-only" };
}

/** Merges Phase-1 timed-out work with Phase-2 read-only wrap-up while keeping `timedOut: true`. */
export function mergeSoftDeadlineWrapUp(
  first: Delegation,
  wrap: Delegation,
  maxOutputChars: number = Number.POSITIVE_INFINITY,
): Delegation {
  const { continuation: _wrapCont, ...rest } = wrap;
  const parts = [
    first.output.trim() ? first.output : "(no inline text before soft deadline)",
    "--- soft-deadline wrap-up (read-only) ---",
    wrap.output,
  ];
  const joined = parts.join("\n\n");
  const cut = truncate(joined, maxOutputChars);
  const truncatedFrom = Math.max(cut.from ?? 0, first.truncatedFrom ?? 0, wrap.truncatedFrom ?? 0);
  const structuredOutput = wrap.structuredOutput ?? first.structuredOutput;
  return {
    ...rest,
    ...(first.continuation ? { continuation: first.continuation } : {}),
    output: cut.text,
    ...(truncatedFrom > 0 ? { truncatedFrom } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    model: wrap.model ?? first.model,
    sessionId: first.sessionId,
    timedOut: true,
    wrappedUp: true,
    finishedReason: "soft_deadline_wrap_up",
    attempts: [...first.attempts, ...wrap.attempts],
    deniedActions: [...first.deniedActions, ...wrap.deniedActions],
    usage: addUsage(first.usage, wrap.usage),
    usageKnown: first.usageKnown !== false && wrap.usageKnown !== false,
    numTurns: first.numTurns + wrap.numTurns,
    redactions: first.redactions + wrap.redactions,
    ...(first.note || wrap.note ? { note: [first.note, wrap.note].filter(Boolean).join(" ") } : {}),
  };
}

/**
 * Keeps the timed-out work when its wrap-up turn failed or was refused, adding what
 * that turn still spent. `reason` is caller-scrubbed: it is shown clipped.
 */
export function mergeFailedWrapUp(first: Delegation, err: unknown, reason: string): Delegation {
  const top = err as InterruptedTurnError | undefined;
  const inner = top?.cause;
  const usage = top?.usage ?? inner?.usage;
  const usageKnown = top?.usageKnown ?? inner?.usageKnown;
  const numTurns = top?.numTurns ?? inner?.numTurns ?? 0;
  const attempts = top?.attempts ?? inner?.attempts ?? [];
  const deniedActions = top?.deniedActions ?? inner?.deniedActions ?? [];
  return {
    ...first,
    deniedActions: [...first.deniedActions, ...deniedActions],
    ...(usage ? { usage: addUsage(first.usage, usage) } : {}),
    usageKnown:
      first.usageKnown !== false && usageKnown !== false && (usage !== undefined || numTurns === 0),
    numTurns: first.numTurns + numTurns,
    ...(attempts.length ? { attempts: [...first.attempts, ...attempts] } : {}),
    note: [first.note, `Soft-deadline wrap-up failed: ${reason.slice(0, 160)}.`]
      .filter(Boolean)
      .join(" "),
  };
}

export interface InterruptedTurnError {
  partialOutput?: string;
  conversationId?: string;
  usage?: AgyUsage;
  usageKnown?: boolean;
  numTurns?: number;
  attempts?: string[];
  deniedActions?: DeniedAction[];
  treeKillUnconfirmed?: boolean;
  model?: string;
  cause?: InterruptedTurnError;
}

/**
 * Extracts a partial `Delegation` from a turn aborted by `steer_run({ mode: "interrupt" })`,
 * or returns a failure reason when continuation is unsafe (unconfirmed tree kill or no session).
 */
export function extractInterruptedTurn(
  err: unknown,
  fallback: { sessionId?: string; model?: string; effort?: string; partialText?: string },
): { ok: true; delegation: Delegation } | { ok: false; unconfirmed: boolean; reason: string } {
  const top = err as InterruptedTurnError | undefined;
  const inner = top?.cause;
  const unconfirmed = Boolean(top?.treeKillUnconfirmed || inner?.treeKillUnconfirmed);
  if (unconfirmed) {
    return {
      ok: false,
      unconfirmed: true,
      reason: "could not confirm termination of the interrupted turn's process tree",
    };
  }
  const sessionId = top?.conversationId ?? inner?.conversationId ?? fallback.sessionId;
  if (!sessionId) {
    return {
      ok: false,
      unconfirmed: false,
      reason: "the interrupted turn had not emitted a session id yet",
    };
  }
  const usage = top?.usage ?? inner?.usage ?? EMPTY_USAGE;
  const usageKnown = top?.usageKnown ?? inner?.usageKnown ?? false;
  const numTurns = top?.numTurns ?? inner?.numTurns ?? 0;
  const attempts = top?.attempts ?? inner?.attempts ?? [];
  const partial = top?.partialOutput ?? inner?.partialOutput ?? fallback.partialText ?? "";
  return {
    ok: true,
    delegation: {
      output: partial || "(turn interrupted for mid-turn steering)",
      ...((top?.model ?? inner?.model ?? fallback.model)
        ? { model: top?.model ?? inner?.model ?? fallback.model }
        : {}),
      ...(fallback.effort ? { effort: fallback.effort } : {}),
      attempts,
      sessionId,
      timedOut: false,
      finishedReason: STEERED_INTERRUPT,
      deniedActions: top?.deniedActions ?? inner?.deniedActions ?? [],
      usage,
      usageKnown,
      numTurns,
      warm: false,
      redactions: 0,
    },
  };
}
