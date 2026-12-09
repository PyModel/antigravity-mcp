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
 * Invariant: every accepted steer ends `delivered` or `dropped` with a reason,
 * and the run's record shows which. Accept-or-refuse and the turn-end check are
 * each one synchronous step, so a steer can never be accepted after the run
 * decided it had nothing more to deliver.
 */
import { redact } from "./egress.js";
import { assertPromptIsSendable, truncate } from "./runner-args.js";
import type { AgyUsage } from "./envelope.js";
import type { Delegation } from "./delegation-types.js";
import { InvalidRequestError } from "./failure.js";
import type { RunManager } from "./run-manager.js";
import { isTerminalState, type RunRecord } from "./run-store.js";

/** Longest steer accepted, in characters. */
export const MAX_STEER_CHARS = 4000;
/** A steer turn needs at least this much of the run's timeout left to start. */
export const MIN_STEER_TURN_SEC = 15;
/** Characters of a steer's text kept, scrubbed, in the run record. */
const RECORDED_STEER_CHARS = 500;

export type SteerStatus = "pending" | "delivered" | "dropped";

/** What a run record keeps about one steer. */
export interface SteerRecord {
  at: number;
  /** Scrubbed and clipped; the full text reaches agy only. */
  text: string;
  status: SteerStatus;
  /** For a delivered steer: the turn after which it was sent (1 = the run's first turn). */
  afterTurn?: number;
  /** For a dropped steer: why it never reached agy. */
  reason?: string;
}

export type SteerOutcome =
  { accepted: true; position: number } | { accepted: false; reason: string };

interface Entry {
  text: string;
  record: SteerRecord;
}

interface Box {
  pending: Entry[];
  all: Entry[];
  sealed: boolean;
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
    this.boxes.set(runId, { pending: [], all: [], sealed: false });
  }

  /** Accepts a steer for a run still able to take one, or says why not. */
  submit(runId: string, text: string): SteerOutcome {
    const box = this.boxes.get(runId);
    if (!box || box.sealed) {
      return { accepted: false, reason: "the run has finished its last turn" };
    }
    const shown = (this.redactText ? redact(text).text : text).slice(0, RECORDED_STEER_CHARS);
    const entry: Entry = { text, record: { at: this.now(), text: shown, status: "pending" } };
    box.pending.push(entry);
    box.all.push(entry);
    return { accepted: true, position: box.pending.length };
  }

  /**
   * Takes pending steers before turn 1 starts without sealing the box, only if
   * `accept(texts)` returns true (e.g. combined prompt stays within argv limits).
   */
  takeBeforeStart(runId: string, accept: (texts: string[]) => boolean): Entry[] {
    const box = this.boxes.get(runId);
    if (!box || box.sealed || box.pending.length === 0) return [];
    if (!accept(box.pending.map((e) => e.text))) return [];
    const batch = box.pending;
    box.pending = [];
    return batch;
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

  /** Marks a taken batch as sent to agy after `turn`. */
  delivered(batch: Entry[], turn: number): void {
    for (const e of batch) {
      e.record.status = "delivered";
      e.record.afterTurn = turn;
    }
  }

  /** Marks a taken batch as never sent, with the reason. */
  drop(batch: Entry[], reason: string): void {
    const safe = headerSafe(reason);
    for (const e of batch) {
      e.record.status = "dropped";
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
    .filter((r) => r.status === "dropped")
    .map((r, i) => {
      const why = r.reason ? ` (${headerSafe(r.reason, 160)})` : "";
      return `undelivered steer #${i + 1}${why}: ${headerSafe(r.text, 240)}`;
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

/**
 * Drains queued steers right before turn 1 starts and folds them into the
 * prompt when the combined prompt still fits argv limits. Returns a `rollback`
 * hook to mark those folded steers dropped if turn 1 aborts or never starts.
 */
export function foldQueuedSteersForStart(opts: {
  runId: string;
  box: SteerBox;
  prompt: string;
  allowLeadingDash: boolean;
  onSteering: (log: SteerRecord[]) => void;
}): { prompt: string; rollback: (reason: string) => void } {
  const batch = opts.box.takeBeforeStart(opts.runId, (texts) => {
    try {
      assertPromptIsSendable(foldSteersIntoPrompt(opts.prompt, texts), {
        allowLeadingDash: opts.allowLeadingDash,
      });
      return true;
    } catch {
      return false;
    }
  });
  if (batch.length === 0) return { prompt: opts.prompt, rollback: () => {} };
  const merged = foldSteersIntoPrompt(
    opts.prompt,
    batch.map((e) => e.text),
  );
  opts.box.delivered(batch, 0);
  opts.onSteering(opts.box.log(opts.runId) ?? []);
  return {
    prompt: merged,
    rollback: (reason) => {
      opts.box.drop(batch, reason);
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
  ) => Promise<Delegation>;
}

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

/**
 * After a run's turn: sends pending steers as further turns of the same
 * conversation until none is pending, then seals the box. A steer that cannot
 * be sent is dropped with its reason; a failed steer turn keeps the answer the
 * run already had and says why the steer was lost. A cancel still propagates,
 * after the in-flight steer is recorded as dropped.
 */
export async function continueWithSteers(o: SteerLoopOptions): Promise<Delegation> {
  let acc = o.first;
  let turn = 1;
  const persist = () => o.onSteering(o.box.log(o.runId) ?? []);
  const lose = (batch: Entry[], reason: string) => {
    o.box.drop(batch, reason);
    o.box.seal(o.runId, reason);
    persist();
  };
  const noted = (reason: string) =>
    [acc.note, `Steering was not applied: ${headerSafe(reason)}.`].filter(Boolean).join(" ");
  for (;;) {
    const batch = o.box.take(o.runId);
    if (batch.length === 0) break;
    const why = blocker(o, acc);
    if (why) {
      lose(batch, why);
      break;
    }
    o.box.delivered(batch, turn);
    persist();
    let next: Delegation;
    try {
      next = await o.runTurn(steerPrompt(batch.map((e) => e.text)), acc.sessionId!, {
        ...(o.maxTokens !== undefined ? { maxTokens: o.maxTokens - acc.usage.totalTokens } : {}),
        ...(o.maxCacheReadTokens !== undefined
          ? { maxCacheReadTokens: o.maxCacheReadTokens - acc.usage.cacheReadTokens }
          : {}),
        timeoutSec: Math.floor(o.secondsLeft()),
        spent: acc.usage,
      });
    } catch (err) {
      if (o.signal.aborted) {
        lose(batch, "the run was cancelled during the steering turn");
        throw err;
      }
      const message = redact(err instanceof Error ? err.message : String(err)).text;
      const reason = `the steering turn failed: ${message}`;
      lose(batch, reason);
      acc = { ...acc, note: noted(reason) };
      break;
    }
    const lost = notContinued(acc, next);
    if (lost) {
      // The turn still ran and spent tokens: count them, keep the first answer.
      lose(batch, lost);
      acc = {
        ...acc,
        usage: addUsage(acc.usage, next.usage),
        usageKnown: acc.usageKnown !== false && next.usageKnown !== false,
        note: noted(lost),
      };
      break;
    }
    acc = mergeTurns(acc, next, turn, o.maxOutputChars);
    o.onTurnMerged?.(turn, next);
    turn += 1;
  }
  const log = o.box.log(o.runId);
  return log ? { ...acc, steering: log } : acc;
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
): SteerOutcome & { record: RunRecord } {
  const record = runs.get(runId);
  if (!record) throw new InvalidRequestError(`Unknown run_id "${runId}".`);
  if (record.fanoutParent || record.fanout) {
    const legs = (record.fanout?.legs ?? []).flatMap((l) => (l.runId ? [l.runId] : []));
    return {
      accepted: false,
      reason:
        "a delegate_many parent has no conversation of its own; steer one of its legs" +
        (legs.length ? `: ${legs.join(", ")}` : " once they start"),
      record,
    };
  }
  if (!isTerminalState(record.state) && !box.has(runId)) {
    return {
      accepted: false,
      reason:
        `this server process does not run it (it belongs to process ${record.pid}, or to ` +
        "one that has since stopped); steer it from the session that started it",
      record,
    };
  }
  const outcome = box.submit(runId, message);
  const log = box.log(runId);
  if (outcome.accepted && log) runs.noteSteering(runId, log);
  return { ...outcome, record: runs.get(runId) ?? record };
}
