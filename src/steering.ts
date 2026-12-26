/**
 * Steering: messages the orchestrator sends to a run that is already queued or
 * working.
 *
 * A cold `agy --print` run reads its whole prompt up front and a resident
 * session takes one turn per message, so nothing can reach agy in the middle of
 * a turn. A steer is therefore delivered at the next turn boundary: when the
 * run's turn ends, the bridge continues the same conversation with every
 * pending steer, inside the same run (same slot, write lock and tracking), and
 * the caller gets the steered answer.
 *
 * Invariant: every accepted steer records confirmed delivery, a drop, or uncertainty,
 * and the run's record shows which. Accept-or-refuse and the turn-end check are
 * each one synchronous step, so a steer can never be accepted after the run
 * decided it had nothing more to deliver.
 */
import { redact } from "./egress.js";
import { applyBriefPrecedence, assertPromptIsSendable, truncate } from "./runner-args.js";
import type { AgyUsage, DeniedAction } from "./envelope.js";
import { isZeroTurnFailure, type Delegation } from "./delegation-types.js";
import { AbortError } from "./concurrency.js";
import { AgyFailure, InvalidRequestError, markNotStarted } from "./failure.js";
import type { RunManager } from "./run-manager.js";
import { isTerminalState, type RunRecord } from "./run-store.js";

/** Longest append steer accepted, in characters. */
export const MAX_STEER_CHARS = 4000;
/** Longest in-place queued prompt replacement accepted, in characters (`AG-26`). */
export const MAX_STEER_REPLACE_CHARS = 128_000;
/** A steer turn needs at least this much of the run's timeout left to start. */
export const MIN_STEER_TURN_SEC = 15;
/** Characters of a steer's text kept, scrubbed, in the run record. */
const RECORDED_STEER_CHARS = 500;

export type SteerStatus = "pending" | "sending" | "delivered" | "dropped" | "uncertain";
export type SteerMode = "append" | "replace" | "interrupt";

/** What a run record keeps about one steer. */
export interface SteerRecord {
  at: number;
  /** Scrubbed and clipped; the full text reaches agy only. */
  text: string;
  status: SteerStatus;
  /** Set when `"replace"` or `"interrupt"` was requested (`AG-26` / `AG-11`). */
  mode?: SteerMode;
  /** For a delivered steer: the turn after which it was sent (1 = the run's first turn). */
  afterTurn?: number;
  /** For a dropped steer: why it never reached agy. */
  reason?: string;
}

export type SteerOutcome =
  | { accepted: true; position: number; mode?: SteerMode; interrupted?: boolean }
  | { accepted: false; reason: string; mode?: SteerMode };

interface Entry {
  text: string;
  mode: SteerMode;
  record: SteerRecord;
}

interface Box {
  pending: Entry[];
  all: Entry[];
  /** True once turn 1 has begun; in-place prompt replacement is refused after this. */
  started: boolean;
  sealed: boolean;
  /** Active-turn interrupt trigger used by opt-in `mode: "interrupt"` (`AG-11`). */
  interruptTurn?: () => boolean;
}

/** A reason fit for one header field: one line, no control characters, no `|`. */
export function headerSafe(text: string, max = 300): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\|/g, "/")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Per-run steer queues for the runs this process is executing. */
export class SteerBox {
  private readonly boxes = new Map<string, Box>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly redactText = true,
  ) {}

  /** True while this process is executing the run. */
  has(runId: string): boolean {
    return this.boxes.has(runId);
  }

  /** Opens a run's box. Called before anyone can learn the run id. */
  open(runId: string): void {
    this.boxes.set(runId, { pending: [], all: [], started: false, sealed: false });
  }

  /** Registers or clears the active-turn interrupt hook for `mode: "interrupt"` (`AG-11`). */
  setInterruptHook(runId: string, hook: (() => boolean) | undefined): void {
    const box = this.boxes.get(runId);
    if (!box) return;
    box.interruptTurn = hook;
  }

  /** Accepts a steer for a run still able to take one, or says why not. */
  submit(runId: string, text: string, mode: SteerMode = "append"): SteerOutcome {
    const modeTag = mode !== "append" ? ({ mode } as const) : {};
    const box = this.boxes.get(runId);
    if (!box || box.sealed) {
      return { accepted: false, ...modeTag, reason: "the run has finished its last turn" };
    }
    if (mode === "replace") {
      if (box.started) {
        return {
          accepted: false,
          mode,
          reason:
            'turn 1 has already started; prompt can only be replaced while queued (use mode="append" or "interrupt" to steer a running turn)',
        };
      }
      if (box.pending.length > 0) {
        this.drop(box.pending, "superseded by queued prompt replacement");
        box.pending = [];
      }
    }
    const shown = (this.redactText ? redact(text).text : text).slice(0, RECORDED_STEER_CHARS);
    const entry: Entry = {
      text,
      mode,
      record: {
        at: this.now(),
        text: shown,
        status: "pending",
        ...modeTag,
      },
    };
    box.pending.push(entry);
    box.all.push(entry);
    const interrupted =
      mode === "interrupt" && box.started ? Boolean(box.interruptTurn?.()) : false;
    return {
      accepted: true,
      ...modeTag,
      ...(interrupted ? { interrupted: true } : {}),
      position: box.pending.length,
    };
  }

  /**
   * Marks turn 1 as started and takes the longest sendable prefix of pending
   * steers before turn 1 spawns without sealing the box (`S8`). Any unsendable
   * `mode: "replace"` entry is dropped instead of leaking into turn-2 `steerPrompt`.
   */
  takeBeforeStart(
    runId: string,
    selectCount: (entries: readonly { text: string; mode: SteerMode }[]) => number,
  ): { taken: Entry[]; droppedUnfitReplace: boolean } {
    const box = this.boxes.get(runId);
    if (!box || box.sealed) return { taken: [], droppedUnfitReplace: false };
    box.started = true;
    if (box.pending.length === 0) return { taken: [], droppedUnfitReplace: false };
    const count = Math.max(0, Math.min(box.pending.length, selectCount(box.pending)));
    if (count === 0) {
      const unfitReplaces = box.pending.filter((e) => e.mode === "replace");
      if (unfitReplaces.length > 0) {
        this.drop(unfitReplaces, "queued prompt replacement exceeded sendable prompt limits");
        box.pending = box.pending.filter((e) => e.mode !== "replace");
        return { taken: [], droppedUnfitReplace: true };
      }
      return { taken: [], droppedUnfitReplace: false };
    }
    const taken = box.pending.slice(0, count);
    box.pending = box.pending.slice(count);
    return { taken, droppedUnfitReplace: false };
  }

  /**
   * At a turn boundary: takes every pending steer, or, when none is pending,
   * seals the box so later steers are refused. One synchronous step.
   */
  take(runId: string): Entry[] {
    const box = this.boxes.get(runId);
    if (!box) return [];
    if (box.pending.length === 0) {
      box.sealed = true;
      return [];
    }
    const batch = box.pending;
    box.pending = [];
    return batch;
  }

  sending(batch: Entry[]): void {
    for (const e of batch) e.record.status = "sending";
  }

  /** Only a confirmed turn can establish delivery. */
  delivered(batch: Entry[], turn: number): void {
    for (const e of batch) {
      e.record.status = "delivered";
      e.record.afterTurn = turn;
    }
  }

  /** Records whether a taken batch was unsent or its delivery could not be confirmed. */
  drop(batch: Entry[], reason: string, uncertain = false): void {
    const safe = headerSafe(reason);
    for (const e of batch) {
      e.record.status = uncertain ? "uncertain" : "dropped";
      e.record.reason = safe;
      delete e.record.afterTurn;
    }
  }

  /** Refuses further steers and drops whatever is still pending. */
  seal(runId: string, reason: string): void {
    const box = this.boxes.get(runId);
    if (!box) return;
    box.sealed = true;
    this.drop(box.pending, reason);
    box.pending = [];
  }

  /** Seals the box, drops what is pending and forgets the run. Returns its steer log. */
  close(runId: string, reason: string): SteerRecord[] | undefined {
    this.seal(runId, reason);
    const log = this.log(runId);
    this.boxes.delete(runId);
    return log;
  }

  /** The run's steer log so far, or undefined when nothing was ever sent. */
  log(runId: string): SteerRecord[] | undefined {
    const box = this.boxes.get(runId);
    return box && box.all.length > 0 ? box.all.map((e) => ({ ...e.record })) : undefined;
  }
}

/** One header line about a run's steers, or undefined when it had none. */
export function steeringSummary(log: readonly SteerRecord[] | undefined): string | undefined {
  if (!log?.length) return undefined;
  const count = (s: SteerStatus) => log.filter((r) => r.status === s).length;
  const parts = [
    count("sending") ? `${count("sending")} sending (awaiting confirmation)` : "",
    count("uncertain") ? `${count("uncertain")} unconfirmed (inspect before resending)` : "",
    count("delivered") ? `${count("delivered")} delivered` : "",
    count("pending") ? `${count("pending")} pending (sent when the current turn ends)` : "",
    count("dropped") ? `${count("dropped")} dropped` : "",
  ].filter(Boolean);
  const reasons = [...new Set(log.flatMap((r) => (r.reason ? [headerSafe(r.reason)] : [])))].filter(
    Boolean,
  );
  return `steering: ${parts.join(", ")}${reasons.length ? ` (${reasons.join("; ")})` : ""}`;
}

/** Header-safe lines listing each dropped steer's scrubbed text and reason. */
export function droppedSteerLines(log: readonly SteerRecord[] | undefined): string[] {
  if (!log?.length) return [];
  return log
    .filter((r) => r.status === "dropped" || r.status === "uncertain")
    .map((r, i) => {
      const why = r.reason ? ` (${headerSafe(r.reason, 160)})` : "";
      return `${r.status === "uncertain" ? "unconfirmed" : "undelivered"} steer #${i + 1}${why}: ${headerSafe(r.text, 240)}`;
    });
}

/** Appends steers that arrived while queued into turn 1's prompt so turn 1 applies them directly. */
export function foldSteersIntoPrompt(basePrompt: string, texts: string[]): string {
  const body =
    texts.length === 1 ? texts[0]! : texts.map((t, i) => `Message ${i + 1}:\n${t}`).join("\n\n");
  return (
    `${basePrompt}\n\n` +
    "--- orchestrator steering received before this turn started ---\n" +
    "Apply the instructions below to the task above:\n\n" +
    body
  );
}

/** Composes the turn-1 prompt from the original prompt plus any queued replace/append edits. */
export function composeQueuedPrompt(
  basePrompt: string,
  entries: readonly { text: string; mode: SteerMode }[],
  transformReplacement?: (raw: string) => string,
): string {
  let replaceIdx = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.mode === "replace") {
      replaceIdx = i;
      break;
    }
  }
  if (replaceIdx >= 0) {
    const raw = entries[replaceIdx]!.text;
    const base = transformReplacement ? transformReplacement(raw) : raw;
    const trailing = entries.slice(replaceIdx + 1).map((e) => e.text);
    return trailing.length ? foldSteersIntoPrompt(base, trailing) : base;
  }
  return foldSteersIntoPrompt(
    basePrompt,
    entries.map((e) => e.text),
  );
}

/**
 * Drains queued steers right before turn 1 starts and folds them into the
 * prompt (or replaces the prompt when `mode: "replace"` was used) when the
 * resulting prompt fits argv limits. Returns a `rollback` hook to mark those
 * folded steers dropped if turn 1 aborts or never starts.
 */
export function foldQueuedSteersForStart(opts: {
  runId: string;
  box: SteerBox;
  prompt: string;
  allowLeadingDash: boolean;
  transformReplacement?: (raw: string) => string;
  onSteering: (log: SteerRecord[]) => void;
}): {
  prompt: string;
  commit: () => void;
  rollback: (reason: string, uncertain?: boolean) => void;
} {
  const canSend = (entries: readonly { text: string; mode: SteerMode }[]): boolean => {
    try {
      assertPromptIsSendable(composeQueuedPrompt(opts.prompt, entries, opts.transformReplacement), {
        allowLeadingDash: opts.allowLeadingDash,
      });
      return true;
    } catch {
      return false;
    }
  };
  const { taken: batch, droppedUnfitReplace } = opts.box.takeBeforeStart(opts.runId, (entries) => {
    if (canSend(entries)) return entries.length;
    let replaceIdx = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]!.mode === "replace") {
        replaceIdx = i;
        break;
      }
    }
    const minCount = Math.max(1, replaceIdx + 1);
    if (!canSend(entries.slice(0, minCount))) return 0;
    let lo = minCount;
    let hi = entries.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (canSend(entries.slice(0, mid))) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  });
  if (droppedUnfitReplace) opts.onSteering(opts.box.log(opts.runId) ?? []);
  if (batch.length === 0) return { prompt: opts.prompt, commit: () => {}, rollback: () => {} };
  const merged = composeQueuedPrompt(opts.prompt, batch, opts.transformReplacement);
  opts.box.sending(batch);
  opts.onSteering(opts.box.log(opts.runId) ?? []);
  return {
    prompt: merged,
    commit: () => {
      opts.box.delivered(batch, 0);
      opts.onSteering(opts.box.log(opts.runId) ?? []);
    },
    rollback: (reason, uncertain) => {
      opts.box.drop(batch, reason, uncertain);
      opts.onSteering(opts.box.log(opts.runId) ?? []);
    },
  };
}

/** The prompt for a steer turn: the orchestrator's messages, framed as such. */
export function steerPrompt(texts: string[]): string {
  const body =
    texts.length === 1 ? texts[0]! : texts.map((t, i) => `Message ${i + 1}:\n${t}`).join("\n\n");
  return (
    "The orchestrator that gave you this task sent the message below while you were " +
    "working. Apply it to the same task: continue from where you are, and finish with " +
    "the report the task asked for.\n\n" +
    body
  );
}

export function addUsage(a: AgyUsage, b: AgyUsage): AgyUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    thinkingTokens: a.thinkingTokens + b.thinkingTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/**
 * One run's result from two turns: both answers kept, usage and actions summed.
 * The joined output is held to `maxOutputChars`, as each turn's was.
 */
export function mergeTurns(
  a: Delegation,
  b: Delegation,
  turn: number,
  maxOutputChars: number = Number.POSITIVE_INFINITY,
): Delegation {
  // The run's own continuation stands: a steer turn's is bookkeeping, not the caller's ask.
  const { continuation: _steerContinuation, ...rest } = b;
  const joined = `${a.output}\n\n--- turn ${turn + 1}, after the orchestrator's steering ---\n\n${b.output}`;
  const cut = truncate(joined, maxOutputChars);
  const truncatedFrom = Math.max(cut.from ?? 0, a.truncatedFrom ?? 0, b.truncatedFrom ?? 0);
  const structuredOutput = b.structuredOutput ?? a.structuredOutput;
  return {
    ...rest,
    ...(a.continuation ? { continuation: a.continuation } : {}),
    output: cut.text,
    ...(truncatedFrom > 0 ? { truncatedFrom } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    model: b.model ?? a.model,
    // A steer turn continues the run's own conversation (checked by the caller).
    sessionId: a.sessionId,
    attempts: [...a.attempts, ...b.attempts],
    deniedActions: [...a.deniedActions, ...b.deniedActions],
    usage: addUsage(a.usage, b.usage),
    usageKnown: a.usageKnown !== false && b.usageKnown !== false,
    numTurns: a.numTurns + b.numTurns,
    redactions: a.redactions + b.redactions,
    ...(a.note || b.note ? { note: [a.note, b.note].filter(Boolean).join(" ") } : {}),
  };
}

export interface SteerLoopOptions {
  runId: string;
  box: SteerBox;
  first: Delegation;
  signal: AbortSignal;
  maxTokens?: number;
  /** The run's cached-read ceiling, shared across its turns like `maxTokens`. */
  maxCacheReadTokens?: number;
  /** The bridge's answer limit (AGY_MAX_OUTPUT_CHARS); the joined turns stay within it. */
  maxOutputChars?: number;
  /** Seconds of the run's timeout still unspent, read when a steer turn would start. */
  secondsLeft: () => number;
  /** Persists the steer log as it changes. */
  onSteering: (log: SteerRecord[]) => void;
  /** Called right after a steer turn is accepted and merged (never on dropped/wrong-session turns). */
  onTurnMerged?: (turn: number, next: Delegation) => void;
  /** The answer of a turn was not taken into the run. */
  onTurnRejected?: () => void;
  /** Runs one more turn of the same conversation. */
  runTurn: (
    prompt: string,
    sessionId: string,
    budget: {
      maxTokens?: number;
      maxCacheReadTokens?: number;
      timeoutSec: number;
      /** What the run's earlier turns spent, so live usage can count from it. */
      spent: AgyUsage;
    },
  ) => Promise<SteerTurn>;
}

/** `unheard`: the turn was interrupted before anything showed that agy had the message. */
export type SteerTurn = Delegation & { unheard?: boolean };

/** Why a pending steer cannot be sent after this turn, or undefined when it can. */
function blocker(o: SteerLoopOptions, acc: Delegation): string | undefined {
  if (o.signal.aborted) return "the run was cancelled";
  if (!acc.sessionId) return "the turn returned no session id to continue";
  if (acc.timedOut) return "the turn timed out";
  if (o.maxTokens !== undefined && acc.usageKnown === false) {
    return "the run's token use is unknown, so its token budget cannot be shared with another turn";
  }
  if (o.maxTokens !== undefined && acc.usage.totalTokens >= o.maxTokens) {
    return "the run's token budget is spent";
  }
  if (o.maxCacheReadTokens !== undefined && acc.usageKnown === false) {
    return "the run's token use is unknown, so its cached-read budget cannot be shared with another turn";
  }
  if (o.maxCacheReadTokens !== undefined && acc.usage.cacheReadTokens >= o.maxCacheReadTokens) {
    return "the run's cached-read budget is spent";
  }
  if (o.secondsLeft() < MIN_STEER_TURN_SEC) return "too little of the run's timeout is left";
  return undefined;
}

/** Why a finished steer turn cannot be merged into the run, or undefined when it can. */
function notContinued(acc: Delegation, next: Delegation): string | undefined {
  if (!next.sessionId) {
    return "agy reported no session id for the steer turn, so it may not have continued this run";
  }
  if (next.sessionId !== acc.sessionId) {
    return (
      `agy answered the steer from a different conversation (${next.sessionId}), ` +
      "without this run's context"
    );
  }
  return undefined;
}

interface SteerFailure {
  usage?: AgyUsage;
  usageKnown?: boolean;
  numTurns?: number;
  attempts?: string[];
  deniedActions?: DeniedAction[];
  finishedReason?: string;
  treeKillUnconfirmed?: boolean;
  partialOutput?: string;
  conversationId?: string;
}

/** `finishedReason` of a turn that a steer message stopped, until a later turn continues it. */
export const STEERED_INTERRUPT = "steered_interrupt";

/** A turn was stopped for a message, and no later turn took the work up again. */
function cutOff(acc: Delegation): Error {
  const message = "The turn was interrupted for a steering message, and no turn continued it.";
  const text = [message, acc.note].filter(Boolean).join(" ");
  return Object.assign(new AgyFailure("agy_error", text, acc.model), {
    conversationId: acc.sessionId,
    partialOutput: acc.output,
    // Every turn so far is already accepted; there is no text of a further one.
    steerTurnPartial: "",
    usage: acc.usage,
    usageKnown: acc.usageKnown,
    numTurns: acc.numTurns,
    attempts: acc.attempts,
    deniedActions: acc.deniedActions,
    finishedReason: acc.finishedReason,
  });
}

/**
 * After a run's turn: sends pending steers as further turns of the same
 * conversation until none is pending, then seals the box. A steer that cannot
 * be sent is dropped. Once sent, delivery stays uncertain without an acknowledgement
 * or proof that execution never started. Cancellation and unconfirmed stops propagate, and
 * so does any failure to continue an interrupted turn: its answer is only a part.
 */
export async function continueWithSteers(o: SteerLoopOptions): Promise<Delegation> {
  let acc = o.first;
  let turn = 1;
  const persist = () => o.onSteering(o.box.log(o.runId) ?? []);
  const lose = (batch: Entry[], reason: string, uncertain = false) => {
    o.box.drop(batch, reason, uncertain);
    o.box.seal(o.runId, reason);
    persist();
  };
  const noted = (reason: string, uncertain = false) => {
    const status = uncertain ? "Steering delivery unconfirmed" : "Steering was not applied";
    return [acc.note, `${status}: ${headerSafe(reason)}.`].filter(Boolean).join(" ");
  };
  for (;;) {
    const batch = o.box.take(o.runId);
    if (batch.length === 0) break;
    const why = blocker(o, acc);
    if (why) {
      lose(batch, why);
      break;
    }
    o.box.sending(batch);
    persist();
    let next: Delegation;
    let unheard: boolean | undefined;
    try {
      if (o.signal.aborted) throw markNotStarted(new AbortError());
      ({ unheard, ...next } = await o.runTurn(
        steerPrompt(batch.map((e) => e.text)),
        acc.sessionId!,
        {
          ...(o.maxTokens !== undefined ? { maxTokens: o.maxTokens - acc.usage.totalTokens } : {}),
          ...(o.maxCacheReadTokens !== undefined
            ? { maxCacheReadTokens: o.maxCacheReadTokens - acc.usage.cacheReadTokens }
            : {}),
          timeoutSec: Math.floor(o.secondsLeft()),
          spent: acc.usage,
        },
      ));
    } catch (err) {
      const failure = err as (SteerFailure & { cause?: SteerFailure }) | undefined;
      const cause = failure?.cause;
      const unconfirmed = !!(failure?.treeKillUnconfirmed || cause?.treeKillUnconfirmed);
      const attempt = { ...cause, ...failure };
      const unsent = !unconfirmed && isZeroTurnFailure(attempt);
      const totals = {
        usage: attempt.usage ? addUsage(acc.usage, attempt.usage) : acc.usage,
        usageKnown:
          acc.usageKnown !== false && (unsent || (attempt.usageKnown === true && !!attempt.usage)),
        numTurns: acc.numTurns + (attempt.numTurns ?? 0),
        attempts: [...acc.attempts, ...(attempt.attempts ?? [])],
        deniedActions: [...acc.deniedActions, ...(attempt.deniedActions ?? [])],
      };
      const reason = o.signal.aborted
        ? "the run was cancelled during the steering turn"
        : `the steering turn failed: ${redact(err instanceof Error ? err.message : String(err)).text}`;
      lose(batch, reason, !unsent);
      if (o.signal.aborted || unconfirmed || acc.finishedReason === STEERED_INTERRUPT) {
        const partial = attempt.partialOutput ?? "";
        const joined = partial
          ? `${acc.output}\n\n--- partial steering turn ${turn + 1} ---\n\n${partial}`
          : acc.output;
        const metadata = {
          ...totals,
          // The run's own: a failed turn can name another conversation, without this work.
          conversationId: acc.sessionId,
          partialOutput: truncate(joined, o.maxOutputChars ?? Infinity).text,
          ...(unconfirmed ? { treeKillUnconfirmed: true } : {}),
          ...(unsent ? { finishedReason: "interrupted" } : {}),
        };
        if (cause instanceof Error) Object.assign(cause, metadata);
        throw Object.assign(err instanceof Error ? err : new Error(reason), metadata, {
          steerTurnPartial: partial,
        });
      }
      acc = { ...acc, ...totals, note: noted(reason, !unsent) };
      break;
    }
    const lost = notContinued(acc, next);
    if (lost) {
      // The turn still ran and spent tokens: count them, keep the first answer.
      lose(batch, lost);
      o.onTurnRejected?.();
      acc = {
        ...acc,
        usage: addUsage(acc.usage, next.usage),
        usageKnown: acc.usageKnown !== false && next.usageKnown !== false,
        deniedActions: [...acc.deniedActions, ...next.deniedActions],
        note: noted(lost),
      };
      break;
    }
    if (unheard) o.box.drop(batch, "interrupted before agy confirmed the message", true);
    else o.box.delivered(batch, turn);
    persist();
    acc = mergeTurns(acc, next, turn, o.maxOutputChars);
    o.onTurnMerged?.(turn, next);
    turn += 1;
  }
  if (acc.finishedReason === STEERED_INTERRUPT) throw cutOff(acc);
  const log = o.box.log(o.runId);
  return log ? { ...acc, steering: log } : acc;
}

/** Per-run receipt in a multi-run `steer_run` broadcast (`AG-26`). */
export interface SteerReceipt {
  runId: string;
  accepted: boolean;
  mode: SteerMode;
  interrupted?: boolean;
  state?: RunRecord["state"];
  position?: number;
  reason?: string;
}

export interface SteerBroadcastResult {
  mode: SteerMode;
  total: number;
  accepted: number;
  rejected: number;
  results: SteerReceipt[];
  /** Active runs that `all_active` left alone, because another host session started them. */
  otherSessions?: number;
}

/**
 * Hands `message` to the run's steer box, or says why it cannot reach the run:
 * a fan-out parent has no conversation, and another process's run is not ours.
 */
export function steerRecord(
  box: SteerBox,
  runs: RunManager,
  runId: string,
  message: string,
  opts: { mode?: SteerMode; allowLeadingDash?: boolean } = {},
): SteerOutcome & { record: RunRecord } {
  const mode: SteerMode = opts.mode ?? "append";
  const modeTag = mode !== "append" ? ({ mode } as const) : {};
  const record = runs.get(runId);
  if (!record) throw new InvalidRequestError(`Unknown run_id "${runId}".`);
  if (record.fanoutParent || record.fanout) {
    const legs = (record.fanout?.legs ?? []).flatMap((l) => (l.runId ? [l.runId] : []));
    return {
      accepted: false,
      ...modeTag,
      reason:
        "a delegate_many parent has no conversation of its own; steer one of its legs" +
        (legs.length ? `: ${legs.join(", ")}` : " once they start"),
      record,
    };
  }
  if (!isTerminalState(record.state) && !box.has(runId)) {
    return {
      accepted: false,
      ...modeTag,
      reason:
        `this server process does not run it (it belongs to process ${record.pid}, or to ` +
        "one that has since stopped); steer it from the session that started it",
      record,
    };
  }
  if (mode === "replace" || mode === "interrupt") {
    const effective =
      mode === "replace"
        ? record.briefPrecedence
          ? applyBriefPrecedence(message)
          : message
        : steerPrompt([message]);
    try {
      assertPromptIsSendable(effective, { allowLeadingDash: opts.allowLeadingDash ?? true });
    } catch (err) {
      return {
        accepted: false,
        mode,
        reason: err instanceof Error ? err.message : String(err),
        record,
      };
    }
  }
  const outcome = box.submit(runId, message, mode);
  const log = box.log(runId);
  if (outcome.accepted && log) runs.noteSteering(runId, log);
  return { ...outcome, record: runs.get(runId) ?? record };
}

/** Broadcasts a steering message to multiple runs, collecting a per-run receipt for each (`AG-26`). */
export function steerRecords(
  box: SteerBox,
  runs: RunManager,
  runIds: readonly string[],
  message: string,
  opts: { mode?: SteerMode; allowLeadingDash?: boolean } = {},
): SteerBroadcastResult {
  const mode: SteerMode = opts.mode ?? "append";
  const unique = [...new Set(runIds)];
  const results: SteerReceipt[] = [];
  let accepted = 0;
  for (const id of unique) {
    try {
      const r = steerRecord(box, runs, id, message, opts);
      if (r.accepted) {
        accepted++;
        results.push({
          runId: id,
          accepted: true,
          mode,
          ...(r.interrupted ? { interrupted: true } : {}),
          state: r.record.state,
          position: r.position,
        });
      } else {
        results.push({
          runId: id,
          accepted: false,
          mode,
          state: r.record.state,
          reason: r.reason,
        });
      }
    } catch (err) {
      results.push({
        runId: id,
        accepted: false,
        mode,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return {
    mode,
    total: results.length,
    accepted,
    rejected: results.length - accepted,
    results,
  };
}
