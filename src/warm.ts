import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { agyProcessOptions, signalAgyProcess } from "./agy-process.js";
import { resolve as resolvePath } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Capabilities } from "./capabilities.js";
import type { Confinement, ReadOnlyWrapOptions } from "./confine.js";
import type { Config } from "./config.js";
import { type RunMode, type RunTiming } from "./runner.js";
import {
  appendTail,
  clipPartialOutput,
  commandFor,
  makeLogPath,
  permissionArgs,
} from "./runner-args.js";
import {
  AgyFailure,
  INTERACTIVE_AUTH_PROMPT_RE,
  InvalidRequestError,
  MAX_RAW_OUTPUT_BYTES,
  OutputLimitError,
  parseAgyError,
  SIGN_IN_ADVICE,
} from "./failure.js";
import { detectQuota, QUOTA_RE, QuotaError, QuotaResetTimes } from "./quota.js";
import { LogTail } from "./logtail.js";
import {
  appendWarmLog,
  observeWarmStderr,
  waitForResident,
  WarmQuotaDrain,
  WarmTimeout,
} from "./warm-stop.js";
import { EMPTY_USAGE, parseStreamEvents, type AgyEnvelope, type AgyUsage } from "./envelope.js";

const MAX_WARM_STDERR_CHARS = 256 * 1024;

/**
 * A resident agy process that answers one turn per NDJSON line on its stdin.
 *
 * agy's own words for why this exists: stream-json "runs one turn per message in
 * a single conversation, so a driver can keep a session open". Every follow-up
 * otherwise repays a full process spawn and model warm-up.
 */

/** The exact line agy accepts as a turn. Anything else is rejected on stderr. */
export function turnMessage(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

export interface SessionExitInfo {
  spawnError?: NodeJS.ErrnoException;
  writeError?: Error;
  exitCode?: number | null;
}

export interface SessionProcess {
  write(line: string, onSettled?: (err?: Error | null) => void): void;
  /** True when `write()` delivers asynchronously and reports completion via `onSettled`. */
  readonly asyncWrite?: boolean;
  onData(cb: (chunk: string) => void): void;
  /** Fires once the process is gone and its stdout is fully delivered. */
  onExit(cb: (info?: SessionExitInfo) => void): void;
  kill(signal: NodeJS.Signals): boolean | void;
  /** Bounded stderr tail captured since the last `clearStderr()` call. */
  stderr?(): string;
  stderrDropped?(): number;
  clearStderr?(): void;
  /** Actual process/pipe termination, when supplied by the native adapter. */
  wait?(): Promise<void>;
}

export interface WarmTurnEnvelope extends AgyEnvelope {
  /** Bounded stderr captured during this warm turn, when available. */
  stderr?: string;
  /** Bounded run-log tail captured during this warm turn, when available. */
  quotaLog?: string;
  /** Streamed step text accumulated during this turn (fallback when timed-out response is empty). */
  streamedText?: string;
  /** Number of model steps streamed during this turn. */
  streamedSteps?: number;
}

export interface SessionSpawnOptions {
  cwd: string;
  /** Added to the inherited environment. */
  env?: Record<string, string>;
  /** Inherited in place of this process's environment. */
  baseEnv?: Readonly<Record<string, string>>;
}

export type SpawnSession = (
  file: string,
  args: string[],
  opts: SessionSpawnOptions,
) => SessionProcess;

export const spawnSessionProcess: SpawnSession = (file, args, opts) => {
  const child = spawn(file, args, {
    cwd: opts.cwd,
    ...agyProcessOptions,
    env: { ...(opts.baseEnv ?? process.env), ...opts.env },
  });
  const decoder = new StringDecoder("utf8");
  const errDecoder = new StringDecoder("utf8");
  let errBuf = "";
  let errDropped = 0;
  const appendStderr = (chunk: string) => {
    const { text, dropped } = appendTail(errBuf, chunk, MAX_WARM_STDERR_CHARS);
    errBuf = text;
    errDropped += dropped;
  };
  let exitInfo: SessionExitInfo = {};
  let onStdout: ((chunk: string) => void) | undefined;
  let writeErr: Error | undefined;
  let activeWriteSettler: ((err?: Error | null) => void) | undefined;
  const flushStdout = () => {
    const tail = decoder.end();
    if (tail) onStdout?.(tail);
  };
  const done = new Promise<void>((resolve) => {
    let fallback: NodeJS.Timeout | undefined;
    const finish = () => {
      flushStdout();
      appendStderr(errDecoder.end());
      if (writeErr) exitInfo = { ...exitInfo, writeError: writeErr };
      resolve();
    };
    child.once("exit", (code) => {
      exitInfo = { ...exitInfo, exitCode: code };
      // On POSIX, a helper can outlive the resident and hold its pipes open;
      // keep group teardown separate from merely noticing the leader's exit. On
      // Windows, signalAgyProcess is a no-op once exitCode is set.
      signalAgyProcess(child, "SIGKILL");
      fallback = setTimeout(finish, 2000);
      fallback.unref();
    });
    child.once("close", (code) => {
      if (fallback) clearTimeout(fallback);
      exitInfo = { ...exitInfo, exitCode: code ?? exitInfo.exitCode ?? null };
      finish();
    });
    child.once("error", (err) => {
      if (fallback) clearTimeout(fallback);
      exitInfo = { ...exitInfo, spawnError: err as NodeJS.ErrnoException };
      finish();
    });
  });
  // A dead resident process is an expected condition, not a crash. Without a
  // listener, EPIPE on this stream is an unhandled 'error' event and Node exits
  // the whole bridge; the write path below reports it as a normal turn failure
  // so the caller falls back to a cold run.
  child.stdin?.on("error", (err) => {
    writeErr = err;
    activeWriteSettler?.(err);
  });
  child.stdout?.on("error", () => {});
  child.stderr?.on("error", () => {});
  // Drain stderr into a bounded tail so an unread pipe never stalls agy while
  // still retaining AGY_ERROR / diagnostic text when a warm turn fails.
  child.stderr?.on("data", (d: Buffer) => appendStderr(errDecoder.write(d)));
  return {
    asyncWrite: true,
    write: (line, onSettled) => {
      const stdin = child.stdin;
      if (!stdin || stdin.destroyed || stdin.writableEnded) {
        throw new WarmUnavailable("resident session stdin is closed");
      }
      let settled = false;
      const settle = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        if (activeWriteSettler === settle) activeWriteSettler = undefined;
        if (err) {
          writeErr = err;
          onSettled?.(err);
          signalAgyProcess(child, "SIGTERM");
        } else {
          onSettled?.(null);
        }
      };
      writeErr = undefined;
      activeWriteSettler = settle;
      stdin.write(line, settle);
    },
    onData: (cb) => {
      onStdout = cb;
      child.stdout?.on("data", (d: Buffer) => cb(decoder.write(d)));
      child.stdout?.once("end", flushStdout);
    },
    onExit: (cb) => {
      // "close", not "exit": the result line can still be in the pipe when the
      // process has already exited, and it must reach onData before this fires.
      void done.then(() => cb(exitInfo));
    },
    stderr: () => errBuf,
    stderrDropped: () => errDropped,
    clearStderr: () => {
      errBuf = "";
      errDropped = 0;
    },
    wait: () => done,
    kill: (signal) => signalAgyProcess(child, signal),
  };
};

/** Order and spelling of roots/writable dirs do not change what a sandbox confines. */
function confinementKey(roots: string[] | undefined, opts?: ReadOnlyWrapOptions): string {
  return JSON.stringify({
    roots: [...new Set((roots ?? []).map((r) => resolvePath(r)))].sort(),
    writableDirs: [...new Set((opts?.writableDirs ?? []).map((r) => resolvePath(r)))].sort(),
    mode: opts?.mode ?? null,
  });
}

export { WarmTimeout };

/** The driver could not answer this turn; the caller should run cold instead. */
export class WarmUnavailable extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "WarmUnavailable";
  }
}

/**
 * The turn was already sent to agy and then interrupted, so nobody knows whether
 * it ran.
 *
 * This is deliberately *not* a `WarmUnavailable`: that means "nothing happened,
 * run cold instead", and the caller acts on it by re-sending the prompt. Re-sending
 * a turn agy may already have processed runs it twice, which for a write follow-up
 * means applying an edit twice. An ambiguous outcome has to be reported, not retried.
 */
export class WarmTurnUncertain extends AgyFailure {
  constructor(reason: string) {
    super(
      "agy_error",
      `The resident agy session was dropped (${reason}) after the turn had already been sent, ` +
        `so it may or may not have run. Not retrying automatically: inspect the working tree and ` +
        `the conversation before re-sending.`,
    );
    this.name = "WarmTurnUncertain";
  }
}

export interface WarmProgressMeta {
  stepIndex: number;
  stepType: string;
  tokens: number;
  usage?: AgyUsage;
  modelSteps?: number;
}

interface Session {
  key: string;
  /** The directory this process was started in; a turn elsewhere must not reuse it. */
  cwd: string;
  /** The roots it is confined against, as one comparable string; empty when unconfined. */
  confinedTo: string;
  policyKey: string;
  proc: SessionProcess;
  logPath?: string;
  logTail?: LogTail;
  buffer: string;
  /** Raw UTF-8 bytes received this turn, including complete events already consumed. */
  outputBytes: number;
  alive: boolean;
  exited: boolean;
  busy: boolean;
  lastUsed: number;
  /** agy reports usage cumulatively per conversation; this is the previous turn's total. */
  usageSoFar: AgyUsage;
  idleTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  quotaDrain?: WarmQuotaDrain;
  /** Set while a turn is in flight. */
  pending?: {
    /** True once the prompt reached agy's stdin, so a replay would be a second run. */
    sent?: boolean;
    resolve(envelope: AgyEnvelope): void;
    reject(err: Error): void;
    onProgress?: (text: string, meta?: WarmProgressMeta) => void;
    text: string;
    /** This turn only, shared by live progress and every failure path. */
    usage?: AgyUsage;
    steps: number;
  };
}

function removeResidentLog(session: Session): void {
  if (session.logPath && !session.quotaDrain)
    void rm(session.logPath, { force: true }).catch(() => {});
}

export interface WarmDeps {
  /** Named apart from the runner's `spawn`: a session process is a different seam. */
  spawnSession?: SpawnSession;
  /** Extra environment for every resident process, e.g. the delegation-depth counter. */
  env?: Record<string, string>;
  now?: () => number;
  /** Carries out `TurnOptions.confineTo`. */
  confinement?: Confinement;
  timing?: RunTiming;
}

export interface WarmStats {
  resident: number;
  keys: string[];
}

export interface TurnOptions {
  onBeforeSettlement?: () => void;
  resetTimes?: QuotaResetTimes;
  /** How long the turn may take; the session is dropped when it elapses. */
  timeoutMs: number;
  remainingMs?: () => number;
  signal?: AbortSignal;
  onProgress?: (text: string, meta?: WarmProgressMeta) => void;
  /** Roots the resident process must be denied writes beneath, fixed for its whole life. */
  confineTo?: string[];
  confineOpts?: ReadOnlyWrapOptions;
  dirs?: string[];
  sandbox?: boolean;
  slashCommands?: boolean;
  agent?: string;
  remoteAgent?: boolean;
  mode?: RunMode;
  maxTokens?: number;
  /** Per-request environment overrides (e.g. per-client AGY_DELEGATION_DEPTH in daemon mode). */
  env?: Record<string, string>;
  /** Inherited in place of this process's environment, fixed for the resident's whole life. */
  baseEnv?: Readonly<Record<string, string>>;
}

/** Tells two environments apart without keeping their values in a comparison key. */
function envDigest(env: Readonly<Record<string, string>>): string {
  const entries = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

function usageDelta(now: AgyUsage, before: AgyUsage): AgyUsage {
  const d = (a: number, b: number) => Math.max(0, a - b);
  return {
    inputTokens: d(now.inputTokens, before.inputTokens),
    outputTokens: d(now.outputTokens, before.outputTokens),
    thinkingTokens: d(now.thinkingTokens, before.thinkingTokens),
    cacheReadTokens: d(now.cacheReadTokens, before.cacheReadTokens),
    totalTokens: d(now.totalTokens, before.totalTokens),
  };
}

export class WarmSessions {
  private readonly sessions = new Map<string, Session>();
  /** Outstanding SIGKILL escalations, cleared on shutdown so nothing is left armed. */
  private readonly pendingKills = new Set<ReturnType<typeof setTimeout>>();
  /** A dropped session is still owned until it has been killed/reaped. */
  private readonly terminating = new Set<Session>();
  private readonly killGraceMs = 2_000;

  constructor(
    private readonly cfg: Config,
    private caps: Capabilities,
    private readonly deps: WarmDeps = {},
  ) {}

  updateCapabilities(caps: Capabilities): void {
    this.caps = caps;
  }

  get enabled(): boolean {
    return (
      this.cfg.warmSessions && this.caps.has("--input-format") && this.caps.has("--output-format")
    );
  }

  stats(): WarmStats {
    return { resident: this.sessions.size, keys: [...this.sessions.keys()] };
  }

  /** Stop stale residents before another process resumes the same conversation. */
  async invalidate(conversationId: string): Promise<void> {
    if (this.sessions.get(conversationId)?.busy)
      throw new InvalidRequestError(
        "The resident session is already running a turn. Wait for it to finish before continuing.",
      );
    const all = new Set([
      ...[...this.sessions.values()].filter((s) => s.key === conversationId),
      ...[...this.terminating].filter((s) => s.key === conversationId),
    ]);
    for (const s of all) this.drop(s, "cold continuation", true);
    for (const s of all) {
      if (!(await waitForResident(s.proc, this.killGraceMs + 1000)))
        throw new WarmTurnUncertain("previous resident did not exit");
    }
  }

  private policyKey(opts: TurnOptions): string {
    const mode = opts.mode ?? "plan";
    const sandbox =
      opts.sandbox === true ||
      (opts.sandbox === undefined &&
        (this.cfg.sandbox || (mode === "plan" && this.cfg.readOnlySandbox)));
    return JSON.stringify({
      dirs: [...new Set((opts.dirs ?? []).map((d) => resolvePath(d)))].sort(),
      sandbox,
      slashCommands: opts.slashCommands === true,
      agent: opts.agent ?? this.cfg.defaultAgent ?? null,
      remoteAgent: opts.remoteAgent ?? this.cfg.remoteAgent,
      settings: this.cfg.settings ?? null,
      mode,
      depth: opts.env?.AGY_DELEGATION_DEPTH ?? this.deps.env?.AGY_DELEGATION_DEPTH ?? null,
      baseEnv: opts.baseEnv ? envDigest(opts.baseEnv) : null,
    });
  }

  /**
   * Runs one turn against the session for `conversationId`, starting it if
   * needed. Throws `WarmUnavailable` whenever a cold run would be safer — the
   * caller treats that as "fall back", never as a failed delegation — and
   * `WarmTimeout` when the turn itself ran out of time.
   *
   * The envelope's `usage` is this turn's alone: agy reports the conversation's
   * running total on every result, verified on agy 1.2.1.
   */
  async turn(
    conversationId: string,
    cwd: string,
    prompt: string,
    opts: TurnOptions,
  ): Promise<WarmTurnEnvelope> {
    if (!this.enabled) throw new WarmUnavailable("warm sessions are disabled");
    if (opts.signal?.aborted) throw new Error("agy run cancelled by client.");

    const existing = this.sessions.get(conversationId);
    if (existing?.busy)
      throw new InvalidRequestError(
        "The resident session is already running a turn. Wait for it to finish before continuing.",
      );
    // Native adapters supply `wait()`; keep synchronous fake adapters compatible
    // with `invalidate()` and late-exit tests.
    if ([...this.terminating].some((s) => s.key === conversationId && Boolean(s.proc.wait))) {
      throw new WarmUnavailable("previous resident session is still exiting");
    }
    // SEC-M6. A resident process keeps the cwd and --add-dir it was started with.
    // Reusing it for a turn whose cwd is different runs that turn somewhere the
    // caller did not ask for and did not have containment-checked for this call.
    // A process keeps its sandbox for life, so a turn needing different
    // confinement must not borrow one started under another. Either mismatch
    // sends this turn cold, which leaves the resident's history behind, so an
    // idle resident is dropped rather than reused by a later turn.
    const confinedTo = confinementKey(opts.confineTo, opts.confineOpts);
    const policyKey = this.policyKey(opts);
    const mismatch = !existing
      ? undefined
      : resolvePath(existing.cwd) !== resolvePath(cwd)
        ? "resident session belongs to a different working directory"
        : existing.confinedTo !== confinedTo
          ? "resident session was started with different write confinement"
          : existing.policyKey !== policyKey
            ? "resident session was started with different execution options"
            : undefined;
    if (existing && mismatch) {
      if (!existing.busy) this.drop(existing, mismatch);
      throw new WarmUnavailable(mismatch);
    }
    const session = existing ?? this.start(conversationId, cwd, opts);
    if (!session.alive) {
      this.drop(session, "process is gone");
      throw new WarmUnavailable("resident agy session had exited");
    }
    session.busy = true;
    session.outputBytes = Buffer.byteLength(session.buffer);
    session.lastUsed = this.now();
    session.proc.clearStderr?.();
    this.arm(session);

    let deadline: NodeJS.Timeout | undefined;
    let poller: NodeJS.Timeout | undefined;
    let turnLog = "";
    const resetTimes = opts.resetTimes ?? new QuotaResetTimes();
    let capturedText = "";
    let capturedSteps = 0;
    const clearWait = () => {
      if (deadline) {
        clearTimeout(deadline);
        deadline = undefined;
      }
      if (poller) {
        clearInterval(poller);
        poller = undefined;
      }
      opts.signal?.removeEventListener("abort", onAbort);
      delete session.pending;
    };
    const onAbort = () => {
      const pending = session.pending;
      const err =
        pending && (pending.sent || pending.usage || pending.text)
          ? Object.assign(new AgyFailure("agy_error", "agy run cancelled by client."), {
              ...(pending.usage ? { usage: pending.usage } : {}),
              usageKnown: false,
              conversationId: session.key,
              finishedReason: "interrupted",
              ...(pending.text
                ? { partialOutput: clipPartialOutput(pending.text, this.cfg.redact) }
                : {}),
            })
          : new Error("agy run cancelled by client.");
      this.drop(session, "cancelled", false, err);
    };
    try {
      const envelope = await new Promise<AgyEnvelope>((rawResolve, rawReject) => {
        const resolve = (env: AgyEnvelope) => {
          opts.onBeforeSettlement?.();
          resetTimes.observeTerminal();
          capturedText = session.pending?.text ?? "";
          capturedSteps = session.pending?.steps ?? 0;
          clearWait();
          rawResolve(env);
        };
        const reject = (err: Error) => {
          clearWait();
          rawReject(err);
        };
        const pending: NonNullable<Session["pending"]> = {
          resolve,
          reject,
          text: "",
          steps: 0,
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
        };
        session.pending = pending;
        const remainingMs = opts.remainingMs?.() ?? opts.timeoutMs;
        if (remainingMs <= 0) {
          return reject(new WarmUnavailable("Execution deadline reached before the warm turn."));
        }
        const turnDeadline = Date.now() + remainingMs;
        const pollMs = this.deps.timing?.pollMs ?? 1000;
        const quotaStallMs = this.deps.timing?.quotaStallMs ?? this.cfg.quotaStallSec * 1000;
        let quotaStall: { at: number; steps: number } | undefined;
        let polling = false;
        poller = setInterval(async () => {
          if (polling || session.pending !== pending) return;
          polling = true;
          try {
            const stderrNow = observeWarmStderr(session.proc, resetTimes);
            if (!pending.text && INTERACTIVE_AUTH_PROMPT_RE.test(stderrNow)) {
              this.drop(
                session,
                "unauthenticated",
                false,
                Object.assign(
                  new AgyFailure(
                    "unauthenticated",
                    `agy prompted for interactive sign-in (stdin is closed in headless MCP mode). ${SIGN_IN_ADVICE}`,
                  ),
                  { conversationId: session.key, usageKnown: false },
                ),
              );
              return;
            }
            if (session.logTail) {
              const appended = await session.logTail.read();
              if (appended) {
                resetTimes.observeLog(appended);
                turnLog = appendWarmLog(turnLog, appended);
                if (!quotaStall && appended.split(/\r?\n/).some((l) => QUOTA_RE.test(l))) {
                  quotaStall = { at: Date.now(), steps: pending.steps };
                }
              }
              if (session.pending !== pending) return;
              if (quotaStall && pending.steps > quotaStall.steps) quotaStall = undefined;
              const resetPastDeadline = resetTimes.logResetPast(turnDeadline);
              const stalled =
                quotaStall !== undefined && Date.now() - quotaStall.at >= quotaStallMs;
              if (quotaStall && (resetPastDeadline || stalled)) {
                const info = detectQuota(turnLog, "", "", resetTimes) ?? {};
                opts.onBeforeSettlement?.();
                observeWarmStderr(session.proc, resetTimes);
                session.quotaDrain = new WarmQuotaDrain(
                  session.buffer,
                  MAX_RAW_OUTPUT_BYTES - session.outputBytes,
                  resetTimes,
                );
                this.drop(
                  session,
                  "quota stall",
                  false,
                  Object.assign(new QuotaError(undefined, info), {
                    finishedReason: resetPastDeadline
                      ? "quota_reset_after_deadline"
                      : "quota_stall",
                    conversationId: session.key,
                    ...(pending.usage ? { usage: pending.usage } : {}),
                    usageKnown: false,
                    ...(pending.text
                      ? { partialOutput: clipPartialOutput(pending.text, this.cfg.redact) }
                      : {}),
                  }),
                );
                return;
              }
            }
          } catch (err) {
            if (err instanceof OutputLimitError) {
              this.drop(session, "run log limit exceeded", false, err);
            }
          } finally {
            polling = false;
          }
        }, pollMs);
        poller.unref?.();
        deadline = setTimeout(
          () => {
            opts.onBeforeSettlement?.();
            const stderr = observeWarmStderr(session.proc, resetTimes);
            this.drop(
              session,
              "turn timed out",
              false,
              Object.assign(
                new WarmTimeout(pending.text, pending.usage, stderr, turnLog, pending.steps),
                { conversationId: session.key },
              ),
            );
          },
          Math.max(0, turnDeadline - Date.now()),
        );
        deadline.unref?.();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
        try {
          session.proc.write(turnMessage(prompt), (err) => {
            if (session.pending !== pending) return;
            if (err) {
              pending.sent = false;
              this.drop(
                session,
                "stdin write failed",
                false,
                new WarmUnavailable(`could not write to resident session: ${err.message}`),
              );
            } else {
              pending.sent = true;
            }
          });
          if (!session.proc.asyncWrite && session.pending === pending) pending.sent = true;
        } catch (err) {
          // Nothing was accepted by the pipe, so a cold retry is safe.
          this.drop(
            session,
            "write failed",
            false,
            new WarmUnavailable(`could not write to resident session: ${String(err)}`),
          );
        }
      });
      const turnStderr = observeWarmStderr(session.proc, resetTimes);
      if (session.logTail) {
        try {
          const appended = await session.logTail.read();
          resetTimes.observeLog(appended);
          turnLog = appendWarmLog(turnLog, appended);
        } catch (err) {
          if (err instanceof OutputLimitError) {
            this.drop(session, "run log limit exceeded");
          }
        }
      }
      // The busy flag prevents reuse while the final read drains behind a pending poll.
      // Only now can drop safely remove the fork's log.
      if (session.alive && envelope.conversationId && envelope.conversationId !== session.key) {
        this.drop(session, "agy returned a different conversation");
      }
      if (envelope.usageKnown) {
        const usage = usageDelta(envelope.usage, session.usageSoFar);
        session.usageSoFar = {
          inputTokens: Math.max(session.usageSoFar.inputTokens, envelope.usage.inputTokens),
          outputTokens: Math.max(session.usageSoFar.outputTokens, envelope.usage.outputTokens),
          thinkingTokens: Math.max(
            session.usageSoFar.thinkingTokens,
            envelope.usage.thinkingTokens,
          ),
          cacheReadTokens: Math.max(
            session.usageSoFar.cacheReadTokens,
            envelope.usage.cacheReadTokens,
          ),
          totalTokens: Math.max(session.usageSoFar.totalTokens, envelope.usage.totalTokens),
        };
        return {
          ...envelope,
          usage,
          ...(turnStderr ? { stderr: turnStderr } : {}),
          ...(turnLog ? { quotaLog: turnLog } : {}),
          ...(capturedText ? { streamedText: capturedText } : {}),
          ...(capturedSteps ? { streamedSteps: capturedSteps } : {}),
        };
      }
      return {
        ...envelope,
        ...(turnStderr ? { stderr: turnStderr } : {}),
        ...(turnLog ? { quotaLog: turnLog } : {}),
        ...(capturedText ? { streamedText: capturedText } : {}),
        ...(capturedSteps ? { streamedSteps: capturedSteps } : {}),
      };
    } catch (error) {
      if (error instanceof QuotaError && session.quotaDrain)
        throw await session.quotaDrain.finish(error, session, turnLog, this.killGraceMs + 1000);
      throw error;
    } finally {
      if (session.quotaDrain) {
        delete session.quotaDrain;
        removeResidentLog(session);
      }
      clearWait();
      session.busy = false;
      session.lastUsed = this.now();
      if (session.alive) this.arm(session);
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private start(conversationId: string, cwd: string, opts: TurnOptions): Session {
    if (!this.evictIfFull()) {
      throw new WarmUnavailable(`all ${this.cfg.warmMax} resident sessions are busy`);
    }
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--conversation",
      conversationId,
      "--add-dir",
      cwd,
    ];
    for (const dir of opts.dirs ?? []) if (dir !== cwd) args.push("--add-dir", dir);
    const logPath = this.caps.has("--log-file") ? makeLogPath() : undefined;
    if (logPath) args.push("--log-file", logPath);
    args.push(
      ...permissionArgs(
        {
          mode: opts.mode ?? "plan",
          sandbox: opts.sandbox,
          slashCommands: opts.slashCommands,
          agent: opts.agent,
          remoteAgent: opts.remoteAgent,
        },
        this.cfg,
        this.caps,
      ),
    );

    const spawnFn = this.deps.spawnSession ?? spawnSessionProcess;
    let proc: SessionProcess;
    try {
      const command = commandFor(
        opts.confineTo,
        this.cfg.agyPath,
        args,
        this.deps.confinement,
        opts.confineOpts ? { readOnlyOpts: opts.confineOpts } : undefined,
      );
      const effectiveEnv = opts.env ?? this.deps.env;
      proc = spawnFn(command.file, command.args, {
        cwd,
        ...(effectiveEnv ? { env: effectiveEnv } : {}),
        ...(opts.baseEnv ? { baseEnv: opts.baseEnv } : {}),
      });
    } catch (err) {
      if (logPath) void rm(logPath, { force: true }).catch(() => {});
      // Nothing started, so nothing ran: a cold run is the right fallback.
      throw new WarmUnavailable(`could not start a resident session: ${(err as Error).message}`);
    }
    const session: Session = {
      key: conversationId,
      cwd,
      confinedTo: confinementKey(opts.confineTo, opts.confineOpts),
      policyKey: this.policyKey(opts),
      proc,
      ...(logPath ? { logPath, logTail: new LogTail(logPath) } : {}),
      buffer: "",
      outputBytes: 0,
      alive: true,
      exited: false,
      busy: false,
      lastUsed: this.now(),
      usageSoFar: { ...EMPTY_USAGE },
    };
    session.proc.onData((chunk) => this.consume(session, chunk));
    session.proc.onExit((info) => {
      session.alive = false;
      session.exited = true;
      if (session.killTimer) {
        clearTimeout(session.killTimer);
        this.pendingKills.delete(session.killTimer);
        delete session.killTimer;
      }
      this.terminating.delete(session);
      removeResidentLog(session);
      // An async spawn error (e.g. ENOENT/EACCES) means the child never started,
      // even if stdin.write buffered the turn line before the error fired.
      if (info?.spawnError) {
        session.pending?.reject(
          new WarmUnavailable(`resident agy failed to start: ${info.spawnError.message}`),
        );
      } else if (info?.writeError) {
        session.pending?.reject(
          new WarmUnavailable(`could not write to resident session: ${info.writeError.message}`),
        );
      } else {
        // Sent means agy may have run it: that is uncertain, never "run it cold".
        session.pending?.reject(
          session.pending.sent
            ? this.uncertain(session, "process exited mid-turn")
            : new WarmUnavailable("resident agy session exited mid-turn"),
        );
      }
      this.forget(session);
    });
    this.sessions.set(conversationId, session);
    this.arm(session);
    return session;
  }

  private consume(session: Session, chunk: string): void {
    if (!session.alive) return session.quotaDrain?.append(chunk);
    const bytes = Buffer.byteLength(chunk);
    // Count complete events too: clearing the NDJSON carry never bounds the
    // accumulated text of a long stream with otherwise well-formed lines.
    if (bytes > MAX_RAW_OUTPUT_BYTES - session.outputBytes) {
      session.pending?.reject(
        Object.assign(new OutputLimitError("resident stdout", MAX_RAW_OUTPUT_BYTES), {
          ...(session.pending.usage ? { usage: session.pending.usage } : {}),
          conversationId: session.key,
          ...(session.pending.text
            ? { partialOutput: clipPartialOutput(session.pending.text, this.cfg.redact) }
            : {}),
        }),
      );
      session.buffer = "";
      this.drop(session, "raw output limit exceeded", true);
      return;
    }
    session.outputBytes += bytes;
    session.buffer += chunk;
    const { events, rest } = parseStreamEvents(session.buffer);
    session.buffer = rest;
    for (const ev of events) {
      if (ev.kind === "step" && session.pending) {
        if (ev.stepType !== "user_input" && (ev.textDelta || ev.usage)) session.pending.steps++;
        session.pending.text += ev.textDelta;
        if (ev.usage) session.pending.usage = usageDelta(ev.usage, session.usageSoFar);
        const liveUsage = session.pending.usage;
        try {
          session.pending.onProgress?.(session.pending.text, {
            stepIndex: ev.stepIndex,
            stepType: ev.stepType,
            tokens: liveUsage?.totalTokens ?? 0,
            ...(liveUsage ? { usage: liveUsage } : {}),
            modelSteps: session.pending.steps,
          });
        } catch {
          // This runs in a stream 'data' handler, where a throw crashes the bridge.
        }
      }
      if (ev.kind === "result") session.pending?.resolve(ev.envelope);
    }
  }

  private arm(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (!session.busy) this.drop(session, "idle");
    }, this.cfg.warmIdleSec * 1000);
    session.idleTimer.unref?.();
  }

  /** Makes room for one more session; false when every resident one is mid-turn. */
  private evictIfFull(): boolean {
    while (this.sessions.size >= this.cfg.warmMax) {
      let oldest: Session | undefined;
      for (const s of this.sessions.values()) {
        if (!s.busy && (!oldest || s.lastUsed < oldest.lastUsed)) oldest = s;
      }
      if (!oldest) return false;
      this.drop(oldest, "evicted");
    }
    return true;
  }

  /**
   * Removes `session` from the map only if it is still the one registered. A
   * dropped process closes late; deleting by key then removed its replacement,
   * which shutdown could no longer find and so never killed.
   */
  private forget(session: Session): void {
    if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
  }

  private uncertain(
    session: Session,
    why: string,
    treeKillUnconfirmed = false,
    pending = session.pending,
  ): WarmTurnUncertain {
    const stderr = session.proc.stderr?.().trim() ?? "";
    const details = stderr ? parseAgyError(stderr) : undefined;
    const excerpt = stderr ? stderr.split("\n").slice(-5).join("\n").slice(-500) : "";
    const reason = excerpt ? `${why}; stderr: ${excerpt}` : why;
    return Object.assign(new WarmTurnUncertain(reason), {
      ...(pending?.usage ? { usage: pending.usage } : {}),
      usageKnown: false,
      conversationId: session.key,
      finishedReason: "interrupted",
      ...(treeKillUnconfirmed ? { treeKillUnconfirmed: true } : {}),
      ...(details ? { details } : {}),
      ...(pending?.text ? { partialOutput: clipPartialOutput(pending.text, this.cfg.redact) } : {}),
    });
  }

  private drop(session: Session, why: string, hard = false, rejectionError?: Error): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (session.killTimer) {
      clearTimeout(session.killTimer);
      this.pendingKills.delete(session.killTimer);
      delete session.killTimer;
    }
    session.alive = false;
    this.forget(session);
    removeResidentLog(session);
    if (!session.exited) this.terminating.add(session);
    const pending = session.pending;
    // Detach pending before signaling so a synchronous onExit inside proc.kill()
    // cannot preempt rejectionError or strip treeKillUnconfirmed.
    delete session.pending;
    let treeKillUnconfirmed = false;
    const signal = (sig: NodeJS.Signals): boolean | void => {
      try {
        return session.proc.kill(sig);
      } catch {
        // already gone
        return true;
      }
    };
    if (!session.exited) {
      if (hard) {
        const s1 = signal("SIGTERM");
        const s2 = signal("SIGKILL");
        if (s1 === false && s2 === false) treeKillUnconfirmed = true;
        if (!session.proc.wait) this.terminating.delete(session);
      } else {
        if (signal("SIGTERM") === false) treeKillUnconfirmed = true;
        const escalate = setTimeout(() => {
          this.pendingKills.delete(escalate);
          delete session.killTimer;
          if (!session.exited) signal("SIGKILL");
          if (!session.proc.wait) this.terminating.delete(session);
        }, this.killGraceMs);
        escalate.unref?.();
        session.killTimer = escalate;
        this.pendingKills.add(escalate);
      }
    }
    if (pending) {
      if (rejectionError) {
        if (treeKillUnconfirmed) Object.assign(rejectionError, { treeKillUnconfirmed: true });
        pending.reject(rejectionError);
      } else {
        pending.reject(
          pending.sent
            ? this.uncertain(session, why, treeKillUnconfirmed, pending)
            : Object.assign(
                new WarmUnavailable(`resident session dropped: ${why}`),
                treeKillUnconfirmed ? { treeKillUnconfirmed: true } : {},
              ),
        );
      }
    }
  }

  /** Stops every resident session. Safe to call more than once. */
  shutdown(): void {
    const owned = new Set([...this.sessions.values(), ...this.terminating]);
    for (const t of this.pendingKills) clearTimeout(t);
    this.pendingKills.clear();
    for (const s of owned) this.drop(s, "shutdown", true);
  }
}
