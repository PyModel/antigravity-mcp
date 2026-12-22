import { spawn, type ChildProcess } from "node:child_process";
import { agyProcessOptions, signalAgyProcess } from "./agy-process.js";
import type { Confinement, ReadOnlyWrapOptions, WriteConfinementSpec } from "./confine.js";
import { rm, stat } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import type { Config } from "./config.js";
import type { Effort } from "./models.js";
import type { Capabilities } from "./capabilities.js";
import {
  parseEnvelope,
  parseStreamEvents,
  type AgyEnvelope,
  type AgyUsage,
  type DeniedAction,
} from "./envelope.js";
import {
  AgyFailure,
  INTERACTIVE_AUTH_PROMPT_RE,
  loginSignalOf,
  InvalidRequestError,
  markNotStarted,
  MAX_RAW_OUTPUT_BYTES,
  OutputLimitError,
  SIGN_IN_ADVICE,
} from "./failure.js";
import { LogTail } from "./logtail.js";
import { detectQuota, QUOTA_RE, QuotaError } from "./quota.js";
import { redact } from "./egress.js";
import {
  appendTail,
  assertCommandLineIsSendable,
  assertPromptIsSendable,
  buildArgs,
  clipPartialOutput,
  commandFor,
  makeLogPath,
} from "./runner-args.js";
import { settleRunResult } from "./runner-settle.js";

/** How much authority a single run is granted. */
export type RunMode = "plan" | "accept-edits";

export interface RunRequest {
  prompt: string;
  cwd: string;
  /** Extra workspace roots, each passed as its own --add-dir. */
  dirs?: string[];
  model?: string;
  /** Reasoning tier, separate from the model. */
  effort?: Effort;
  mode?: RunMode;
  sandbox?: boolean;
  /** Let agy expand the user's slash commands and skills. Off unless asked for. */
  slashCommands?: boolean;
  /** Antigravity agent name (`--agent`). */
  agent?: string;
  /** Antigravity project ID or name (`--project`), for new sessions only. */
  project?: string;
  /** Run using Antigravity remote cloud agents (`--remote-agent`). */
  remoteAgent?: boolean;
  /** JSON schema string constraining the answer; fills `structuredOutput`. */
  jsonSchema?: string;
  conversationId?: string;
  /** How long this run may take, already resolved by `timeoutFor`. */
  timeoutSec: number;
  /** MCP cancellation signal — kills the agy process when aborted. */
  signal?: AbortSignal;
  /** Extra environment for the child, e.g. the delegation-depth counter. */
  env?: Record<string, string>;
  /** What the child inherits in place of this process's environment. */
  baseEnv?: Readonly<Record<string, string>>;
  /** Deny agy and its children every write beneath these roots. Needs `RunnerDeps.confinement`. */
  confineTo?: string[];
  /** Optional read-only confinement options (e.g. writable scratch carve-outs, mode). */
  confineOpts?: ReadOnlyWrapOptions;
  /** Restrict write runs to workspace or named paths on macOS. Needs `RunnerDeps.confinement`. */
  writeConfinement?: WriteConfinementSpec;
  /** Per-run token ceiling; kills the run cleanly if streamed usage reaches it. */
  maxTokens?: number;
  /**
   * Per-run cached-read ceiling. agy reports cache reads apart from `totalTokens`,
   * so `maxTokens` never sees them; this kills the run the same way (`AG-19`).
   */
  maxCacheReadTokens?: number;
  /** Optional mid-run idle/stall watchdog in seconds (zero stdout/stderr/log activity). */
  idleStallSec?: number;
  /** Request stream-json even without progress callbacks so init/partial output survive timeout. */
  streamEvents?: boolean;
  /** Called immediately when stream-json emits an `init` conversation_id. */
  onSessionId?: (conversationId: string) => void;
  /** Called right after spawning the child process so crash recovery can verify its identity. */
  onSpawn?: (info: { pid: number; pgid?: number; logPath: string }) => void;
  /**
   * Called once, at the first conversation step: the model answered. A session id
   * is not this signal, since agy assigns one before it reaches the server.
   */
  onUpstreamAlive?: () => void;
  /** Called as agy streams; enables --output-format stream-json when supported. */
  onProgress?: (p: RunProgress) => void;
}

export interface RunProgress {
  /** Text agy has produced so far. */
  text: string;
  stepIndex: number;
  stepType: string;
  tokens: number;
  /** The last full usage block agy streamed for this turn (cache reads included), when any. */
  usage?: AgyUsage;
  /** Model steps streamed so far in this turn. */
  modelSteps?: number;
}

export interface RunResult {
  output: string;
  conversationId?: string;
  /** Tool actions agy wanted and was refused — the proof of what it could not do. */
  deniedActions: DeniedAction[];
  usage: AgyUsage;
  usageKnown: boolean;
  structuredOutput?: unknown;
  numTurns: number;
  timedOut: boolean;
  finishedReason?: string;
}

interface OutputLimit {
  source: string;
  limitBytes: number;
  treeSignalSent?: boolean;
}

export interface AgyProcess {
  pid?: number;
  stdout(): string;
  stdoutDropped?(): number;
  stderr(): string;
  outputLimit?(): OutputLimit | undefined;
  wait(): Promise<{ code: number | null; error?: NodeJS.ErrnoException }>;
  kill(signal: NodeJS.Signals): void | boolean;
}

export interface SpawnOptions {
  cwd: string;
  /** Added to the inherited environment. */
  env?: Record<string, string>;
  /** Inherited in place of this process's environment. */
  baseEnv?: Readonly<Record<string, string>>;
}

export type SpawnAgy = (file: string, args: string[], opts: SpawnOptions) => AgyProcess;

export interface RunTiming {
  pollMs?: number;
  graceMs?: number;
  killGraceMs?: number;
  /** Backoff before a single safe retry after a transient network error. */
  retryDelayMs?: number;
  /** Overrides cfg.authStallSec, for tests. */
  authStallMs?: number;
  /** Overrides cfg.quotaStallSec, for tests. */
  quotaStallMs?: number;
  /** Overrides idleStallSec, for tests. */
  idleStallMs?: number;
  /** First upstream-breaker hold after a network failure, for tests. */
  upstreamHoldMs?: number;
}

export interface RunnerDeps {
  /** Time left on the enclosing run, including earlier attempts. */
  remainingMs?: () => number;
  spawn?: SpawnAgy;
  timing?: RunTiming;
  track?: (proc: AgyProcess) => () => void;
  confinement?: Confinement;
  platform?: NodeJS.Platform;
}

export const MAX_STDOUT_CHARS = MAX_RAW_OUTPUT_BYTES;
const MAX_STDERR_BYTES = 1024 * 1024;
const MAX_TRAILING_LOG_CHARS = 1024 * 1024;

const spawnDetached: SpawnAgy = (file, args, opts) => {
  let child: ChildProcess;
  try {
    child = spawn(file, args, {
      cwd: opts.cwd,
      ...agyProcessOptions,
      env: { ...(opts.baseEnv ?? process.env), ...opts.env },
    });
  } catch (err) {
    // Node throws, and emits no "error", when `cwd` is a file.
    const error = err as NodeJS.ErrnoException;
    return {
      stdout: () => "",
      stderr: () => "",
      wait: async () => ({ code: null, error }),
      kill: () => true,
    };
  }
  child.stdin?.on("error", () => {});
  child.stdin?.end();

  let out = "";
  let err = "";
  let outBytes = 0;
  let errBytes = 0;
  let outputLimit: OutputLimit | undefined;
  const stopAtLimit = (source: string, limitBytes: number) => {
    // Remember the first signal. The group may already be gone when the poller runs.
    outputLimit ??= { source, limitBytes, treeSignalSent: signalAgyProcess(child, "SIGTERM") };
  };
  const outDecoder = new StringDecoder("utf8");
  const errDecoder = new StringDecoder("utf8");
  child.stdout?.on("data", (d: Buffer) => {
    if (outputLimit) return;
    const room = MAX_RAW_OUTPUT_BYTES - outBytes;
    out += outDecoder.write(d.subarray(0, room));
    outBytes += Math.min(d.length, room);
    if (d.length > room) stopAtLimit("stdout", MAX_RAW_OUTPUT_BYTES);
  });
  child.stderr?.on("data", (d: Buffer) => {
    if (outputLimit) return;
    const room = MAX_STDERR_BYTES - errBytes;
    err += errDecoder.write(d.subarray(0, room));
    errBytes += Math.min(d.length, room);
    if (d.length > room) stopAtLimit("stderr", MAX_STDERR_BYTES);
  });
  const flush = () => {
    out += outDecoder.end();
    err += errDecoder.end();
  };

  const done = new Promise<{ code: number | null; error?: NodeJS.ErrnoException }>((resolve) => {
    let exitCode: number | null = null;
    let closeFallback: NodeJS.Timeout | undefined;
    child.on("exit", (code) => {
      exitCode = code;
      // On POSIX, the process group can still contain helpers after its leader
      // exits; reaping only the leader (or resolving after a pipe-drain timeout)
      // must not cancel the only escalation capable of stopping them. On
      // Windows, signalAgyProcess is a no-op once exitCode is set to avoid
      // hitting a recycled PID.
      signalAgyProcess(child, "SIGKILL");
      if (closeFallback) clearTimeout(closeFallback);
      closeFallback = setTimeout(() => {
        flush();
        resolve({ code: exitCode });
      }, 2000);
      closeFallback.unref();
    });
    child.on("close", (code) => {
      if (closeFallback) clearTimeout(closeFallback);
      flush();
      resolve({ code: code ?? exitCode });
    });
    child.on("error", (e) => {
      if (closeFallback) clearTimeout(closeFallback);
      flush();
      resolve({ code: null, error: e as NodeJS.ErrnoException });
    });
  });

  return {
    ...(child.pid !== undefined ? { pid: child.pid } : {}),
    stdout: () => out,
    stderr: () => err,
    outputLimit: () => outputLimit,
    wait: () => done,
    kill: (signal) =>
      signal === "SIGTERM" && outputLimit
        ? outputLimit.treeSignalSent
        : signalAgyProcess(child, signal),
  };
};

/**
 * Why spawn failed with ENOENT or ENOTDIR. Node reports a missing working
 * directory with the same code as a missing binary, and blaming the install
 * sent people to reinstall agy over a typo in `cwd`.
 */
async function spawnFailure(
  error: NodeJS.ErrnoException,
  cwd: string,
  agyPath: string,
): Promise<Error> {
  if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
    return new AgyFailure("agy_error", `agy failed: ${error.message}`);
  }
  const dir = await stat(cwd).catch(() => undefined);
  if (!dir) return new InvalidRequestError(`Working directory "${cwd}" does not exist.`);
  if (!dir.isDirectory())
    return new InvalidRequestError(`Working directory "${cwd}" is not a directory.`);
  return new AgyFailure(
    "not_installed",
    `agy CLI not found at "${agyPath}". Install the Antigravity CLI ` +
      `(https://antigravity.google/docs/cli-getting-started) or set AGY_PATH.`,
  );
}

/** The ceiling a streamed usage block reached, if any. */
export function budgetReached(
  req: Pick<RunRequest, "maxTokens" | "maxCacheReadTokens">,
  usage: AgyUsage,
): "tokens" | "cache_read" | undefined {
  if (req.maxTokens !== undefined && usage.totalTokens >= req.maxTokens) return "tokens";
  if (req.maxCacheReadTokens !== undefined && usage.cacheReadTokens >= req.maxCacheReadTokens) {
    return "cache_read";
  }
  return undefined;
}

function report(onProgress: ((p: RunProgress) => void) | undefined, p: RunProgress): void {
  try {
    onProgress?.(p);
  } catch {
    // Progress is advisory.
  }
}

function outputLimitOf(proc: AgyProcess): OutputLimit | undefined {
  if (proc.outputLimit) return proc.outputLimit();
  if ((proc.stdoutDropped?.() ?? 0) > 0 || Buffer.byteLength(proc.stdout()) > MAX_RAW_OUTPUT_BYTES)
    return { source: "stdout", limitBytes: MAX_RAW_OUTPUT_BYTES };
  if (Buffer.byteLength(proc.stderr()) > MAX_STDERR_BYTES)
    return { source: "stderr", limitBytes: MAX_STDERR_BYTES };
  return undefined;
}

function answerOf(
  envelope: AgyEnvelope | null,
  stdout: string,
  format: "json" | "stream-json" | undefined,
  streamed: string,
): string {
  if (envelope) {
    const body = envelope.response.trim();
    if (body) return body;
    // A timed-out or interrupted stream-json envelope can carry response: ""
    // even though earlier steps already streamed useful partial text (I2).
    if (format === "stream-json" && streamed.trim()) return streamed.trim();
    return "";
  }
  if (format === "stream-json") {
    if (streamed || stdout.trimStart().startsWith('{"event":')) return streamed.trim();
  }
  return stdout.trim();
}

function waitWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function outputFormatFor(req: RunRequest, caps: Capabilities): "json" | "stream-json" | undefined {
  if (!caps.has("--output-format")) return undefined;
  return req.onProgress ||
    req.onSessionId ||
    req.onUpstreamAlive ||
    req.maxTokens ||
    req.maxCacheReadTokens ||
    req.idleStallSec ||
    req.streamEvents
    ? "stream-json"
    : "json";
}

/**
 * The envelope's usage when it reported one; otherwise the last streamed step's
 * counters. A result without a usage block parses as all zeros, which must not
 * replace what the steps already measured (PR #102 review).
 */
function spentUsage(
  envelope: { usage: AgyUsage; usageKnown: boolean } | null,
  streamed: AgyUsage | undefined,
): AgyUsage | undefined {
  if (envelope?.usageKnown) return envelope.usage;
  return streamed ?? envelope?.usage;
}

export async function runAgy(
  req: RunRequest,
  cfg: Config,
  caps: Capabilities,
  deps: RunnerDeps = {},
): Promise<RunResult> {
  assertPromptIsSendable(req.prompt, {
    allowLeadingDash: caps.has("--print"),
    ...(deps.platform ? { platform: deps.platform } : {}),
  });
  if (req.signal?.aborted) throw new Error("agy run cancelled by client.");
  if (caps.notInstalled) {
    throw markNotStarted(
      new AgyFailure(
        "not_installed",
        `agy CLI not found at "${cfg.agyPath}" when this server started. Install the Antigravity ` +
          `CLI (https://antigravity.google/docs/cli-getting-started) or set AGY_PATH, then restart ` +
          `the MCP server.`,
      ),
    );
  }

  const spawnAgy = deps.spawn ?? spawnDetached;
  const pollMs = deps.timing?.pollMs ?? 1000;
  const graceMs = deps.timing?.graceMs ?? 15_000;
  const killGraceMs = deps.timing?.killGraceMs ?? 5_000;
  const logPath = makeLogPath();
  const outputFormat = outputFormatFor(req, caps);
  const tail = new LogTail(logPath);
  const reapMs = killGraceMs + graceMs;
  let timedOut = false;
  let tokenBudgetExceeded = false;
  let idleStalled = false;
  /** Which ceiling stopped the run, for the failure message. */
  let budgetHit: "tokens" | "cache_read" | undefined;
  let streamedUsage: AgyUsage | undefined;
  let trailingLog = "";
  let child: AgyProcess | undefined;
  let untrack: (() => void) | undefined;
  let exited = false;
  let reapWaited = false;
  let killStartedAt: number | undefined;
  let treeKillUnconfirmed = false;
  let streamedText = "";
  let modelStreamedText = false;
  let streamedConversationId: string | undefined;
  let outputFailure: OutputLimitError | undefined;
  /** An auth failure agy logged before its conversation started; agy may sit on it for minutes. */
  let earlyAuthFailure: AgyFailure | undefined;
  let authLineSeen: string | undefined;
  let authLineAt: number | undefined;
  let authWatchDisarmed = false;
  const authStallMs = deps.timing?.authStallMs ?? cfg.authStallSec * 1000;
  /** A 429 agy logged and then sat on; on 2026-12-08 one run waited out its whole hour. */
  let earlyQuotaFailure: QuotaError | undefined;
  let quotaStall: { at: number; steps: number } | undefined;
  /** Model steps streamed: agy's own init and prompt echo do not show a retry worked. */
  let modelSteps = 0;
  /** Any non-user step (including silent tool calls with no text/usage) rules out zero-turn replay. */
  let anyNonUserStep = false;
  let upstreamAlive = false;
  const quotaStallMs = deps.timing?.quotaStallMs ?? cfg.quotaStallSec * 1000;
  const idleStallMs =
    deps.timing?.idleStallMs ??
    (req.idleStallSec !== undefined ? req.idleStallSec * 1000 : undefined);

  const command = commandFor(
    req.confineTo,
    cfg.agyPath,
    buildArgs(req, cfg, { logPath, caps, outputFormat }),
    deps.confinement,
    {
      ...(req.confineOpts ? { readOnlyOpts: req.confineOpts } : {}),
      ...(req.writeConfinement ? { writeConfinement: req.writeConfinement } : {}),
    },
  );
  assertCommandLineIsSendable(command.file, command.args, {
    ...(deps.platform ? { platform: deps.platform } : {}),
  });
  const remainingMs = () => deps.remainingMs?.() ?? req.timeoutSec * 1000;
  if (remainingMs() <= 0)
    throw markNotStarted(new Error("Execution deadline reached before launch."));
  const finished = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
    (resolve, reject) => {
      child = spawnAgy(command.file, command.args, {
        cwd: req.cwd,
        ...(req.env ? { env: req.env } : {}),
        ...(req.baseEnv ? { baseEnv: req.baseEnv } : {}),
      });
      const proc = child;
      if (typeof proc.pid === "number" && Number.isInteger(proc.pid) && proc.pid > 0) {
        try {
          req.onSpawn?.({
            pid: proc.pid,
            ...((deps.platform ?? process.platform) !== "win32" ? { pgid: proc.pid } : {}),
            logPath,
          });
        } catch {
          // Advisory callback.
        }
      }
      untrack = deps.track?.(proc);
      const runDeadline = Date.now() + remainingMs();

      let settled = false;
      let polling = false;
      let streamCursor = 0;
      let streamRest = "";
      let escalate: NodeJS.Timeout | undefined;
      const timers: NodeJS.Timeout[] = [];

      const hasUpstreamProgress = () =>
        upstreamAlive || anyNonUserStep || modelSteps > 0 || modelStreamedText;
      const disarmAuthWatch = () => {
        if (!authWatchDisarmed && hasUpstreamProgress()) {
          authWatchDisarmed = true;
          authLineSeen = undefined;
          authLineAt = undefined;
        }
      };

      const killChild = () => {
        if (exited) return true;
        killStartedAt ??= Date.now();
        const stopped = proc.kill("SIGTERM");
        if (stopped === false) treeKillUnconfirmed = true;
        escalate ??= setTimeout(() => {
          if (!exited) proc.kill("SIGKILL");
        }, killGraceMs);
        escalate.unref?.();
        return stopped;
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearInterval(poller);
        for (const t of timers) clearTimeout(t);
        req.signal?.removeEventListener("abort", onAbort);
        fn();
      };

      const drainProgress = (eof = false) => {
        if (outputFormat !== "stream-json") return;
        const all = proc.stdout();
        const dropped = proc.stdoutDropped?.() ?? 0;
        let chunk = "";
        if (dropped + all.length > streamCursor) {
          const from = streamCursor - dropped;
          if (from < 0) streamRest = "";
          chunk = streamRest + all.slice(Math.max(0, from));
          streamCursor = dropped + all.length;
        } else if (eof && streamRest) {
          chunk = streamRest;
        } else {
          return;
        }
        const toParse = eof && chunk && !chunk.endsWith("\n") ? `${chunk}\n` : chunk;
        const { events, rest } = parseStreamEvents(toParse);
        streamRest = rest;
        for (const ev of events) {
          if (ev.kind === "init") {
            if (ev.conversationId && ev.conversationId !== streamedConversationId) {
              streamedConversationId = ev.conversationId;
              try {
                req.onSessionId?.(ev.conversationId);
              } catch {
                // Advisory callback.
              }
            }
            continue;
          }
          if (ev.kind !== "step") continue;
          // Any non-user step (including a silent tool call without text/usage)
          // means the model may already have taken effect; only a step with
          // text or usage proves the upstream answered meaningfully.
          if (ev.stepType && ev.stepType !== "user_input") anyNonUserStep = true;
          const modelStep = ev.stepType !== "user_input" && Boolean(ev.textDelta || ev.usage);
          if (modelStep) modelSteps++;
          if (!upstreamAlive && modelStep) {
            upstreamAlive = true;
            try {
              req.onUpstreamAlive?.();
            } catch {
              // Advisory callback.
            }
          }
          if (ev.stepType !== "user_input" && ev.textDelta) modelStreamedText = true;
          streamedText += ev.textDelta;
          disarmAuthWatch();
          if (ev.usage) streamedUsage = ev.usage;
          report(req.onProgress, {
            text: streamedText,
            stepIndex: ev.stepIndex,
            stepType: ev.stepType,
            // A step without usage keeps the last count; most steps carry none.
            tokens: streamedUsage?.totalTokens ?? 0,
            ...(streamedUsage ? { usage: streamedUsage } : {}),
            modelSteps,
          });
          const hit = ev.usage && !tokenBudgetExceeded ? budgetReached(req, ev.usage) : undefined;
          if (hit) {
            tokenBudgetExceeded = true;
            budgetHit = hit;
            if (!exited && !settled) {
              killChild();
              timers.push(
                setTimeout(() => {
                  reapWaited = true;
                  drainProgress(true);
                  finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: 0 }));
                }, reapMs),
              );
            }
            return;
          }
        }
      };

      const stopForOutputLimit = (failure: OutputLimitError) => {
        outputFailure ??= failure;
        drainProgress(true);
        if (!exited) killChild();
        finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: null }));
      };

      const spawnedAt = Date.now();
      let lastActivityAt = spawnedAt;
      let lastStdoutLen = 0;
      let lastStderrLen = 0;
      const poller = setInterval(async () => {
        if (polling || settled) return;
        polling = true;
        try {
          const limit = outputLimitOf(proc);
          if (limit) {
            stopForOutputLimit(new OutputLimitError(limit.source, limit.limitBytes, req.model));
            return;
          }
          const curOutLen = proc.stdout().length + (proc.stdoutDropped?.() ?? 0);
          const curErrLen = proc.stderr().length;
          if (curOutLen !== lastStdoutLen || curErrLen !== lastStderrLen) {
            lastStdoutLen = curOutLen;
            lastStderrLen = curErrLen;
            lastActivityAt = Date.now();
          }
          drainProgress();
          disarmAuthWatch();
          const appended = await tail.read();
          if (appended) {
            lastActivityAt = Date.now();
            trailingLog = appendTail(trailingLog, appended, MAX_TRAILING_LOG_CHARS).text;
          }
          if (settled) return;
          // Headless agy prints an interactive OAuth URL on stderr and ignores
          // `--print-timeout`, hanging 60s on closed stdin. Abort immediately.
          // Note: agy emits a local `init` event (with conversation_id) before
          // reaching the auth server, so gate on model steps, not conversation_id.
          const noModelOutputYet =
            !upstreamAlive &&
            !anyNonUserStep &&
            modelSteps === 0 &&
            !streamedText &&
            (outputFormat === "stream-json" || !proc.stdout().trim());
          if (
            noModelOutputYet &&
            !earlyAuthFailure &&
            INTERACTIVE_AUTH_PROMPT_RE.test(proc.stderr())
          ) {
            earlyAuthFailure = new AgyFailure(
              "unauthenticated",
              `agy prompted for interactive sign-in (stdin is closed in headless MCP mode). ${SIGN_IN_ADVICE}`,
              req.model,
            );
            drainProgress(true);
            if (!exited) killChild();
            finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: null }));
            return;
          }
          // agy can sit on a failed login for minutes before exiting. Under stream-json,
          // an auth error in its startup log followed by no upstream progress for authStallMs
          // fails the run as unauthenticated. Non-stream runs cannot observe step progress,
          // and any upstream activity permanently disarms the watch. A later successful
          // login clears the error, so a slow first step is not mistaken for it (#148).
          const watchStream = outputFormat === "stream-json";
          if (watchStream && !authWatchDisarmed && appended) {
            for (const line of appended.split(/\r?\n/)) {
              const signal = loginSignalOf(line);
              if (signal === "ok") {
                authLineSeen = undefined;
                authLineAt = undefined;
              } else if (signal === "failed" && !authLineSeen) {
                authLineSeen = line;
                authLineAt = Date.now();
              }
            }
          }
          if (
            watchStream &&
            !authWatchDisarmed &&
            authLineSeen &&
            authLineAt !== undefined &&
            !earlyAuthFailure &&
            Date.now() - authLineAt >= authStallMs
          ) {
            const authLine = authLineSeen;
            const shown = (cfg.redact ? redact(authLine).text : authLine).trim().slice(0, 300);
            earlyAuthFailure = new AgyFailure(
              "unauthenticated",
              `agy reported an authentication failure before the run started: ${shown}`,
              req.model,
            );
            drainProgress(true);
            if (!exited) killChild();
            finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: null }));
            return;
          }
          // agy retries a 429 itself, for as long as the run lasts. A quota line, then
          // no model step for quotaStallMs, fails the run as quota so the bridge can
          // fail over; so does a logged reset later than the run's own deadline. A new
          // model step means agy's retry worked, and the watch starts over (QUO-1:
          // the reset is read with the same parser as every other quota error).
          const watchQuota = watchStream;
          let resetPastDeadline = false;
          if (
            watchQuota &&
            appended &&
            !quotaStall &&
            appended.split(/\r?\n/).some((l) => QUOTA_RE.test(l))
          ) {
            quotaStall = { at: Date.now(), steps: modelSteps };
            const reset = detectQuota(trailingLog)?.resetSeconds;
            resetPastDeadline = reset !== undefined && Date.now() + reset * 1000 > runDeadline;
          }
          if (quotaStall && modelSteps > quotaStall.steps) quotaStall = undefined;
          const stalled = quotaStall !== undefined && Date.now() - quotaStall.at >= quotaStallMs;
          if (!earlyQuotaFailure && (resetPastDeadline || stalled)) {
            const info = detectQuota(trailingLog) ?? {};
            earlyQuotaFailure = Object.assign(new QuotaError(req.model, info), {
              finishedReason: resetPastDeadline ? "quota_reset_after_deadline" : "quota_stall",
            });
            drainProgress(true);
            if (!exited) killChild();
            finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: null }));
            return;
          }
          if (
            idleStallMs !== undefined &&
            !idleStalled &&
            Date.now() - lastActivityAt >= idleStallMs
          ) {
            idleStalled = true;
            drainProgress(true);
            if (!exited) killChild();
            finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: null }));
            return;
          }
        } catch (error) {
          if (error instanceof OutputLimitError) stopForOutputLimit(error);
        } finally {
          polling = false;
        }
      }, pollMs);

      timers.push(
        setTimeout(
          () => {
            if (!exited) killChild();
            timedOut = true;
            timers.push(
              setTimeout(() => {
                reapWaited = true;
                drainProgress(true);
                finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code: 0 }));
              }, reapMs),
            );
          },
          Math.max(0, runDeadline + graceMs - Date.now()),
        ),
      );

      const onAbort = () => {
        const stopped = exited ? true : killChild();
        drainProgress(true);
        const envelope = outputFormat ? parseEnvelope(proc.stdout()) : null;
        const partial = answerOf(envelope, proc.stdout(), outputFormat, streamedText);
        const spent = spentUsage(envelope, streamedUsage);
        finish(() =>
          reject(
            Object.assign(new AgyFailure("agy_error", "agy run cancelled by client.", req.model), {
              ...(stopped === false ? { treeKillUnconfirmed: true } : {}),
              usageKnown: envelope?.usageKnown ?? false,
              ...(spent ? { usage: spent } : {}),
              ...(envelope ? { numTurns: envelope.numTurns } : {}),
              conversationId:
                envelope?.conversationId ?? streamedConversationId ?? req.conversationId,
              finishedReason: "interrupted",
              ...(partial ? { partialOutput: clipPartialOutput(partial, cfg.redact) } : {}),
            }),
          ),
        );
      };
      void proc.wait().then(async ({ code, error }) => {
        exited = true;
        if (escalate) clearTimeout(escalate);
        if (settled) return;
        const limit = outputLimitOf(proc);
        if (limit) {
          if (limit.treeSignalSent === false) treeKillUnconfirmed = true;
          stopForOutputLimit(new OutputLimitError(limit.source, limit.limitBytes, req.model));
          return;
        }
        drainProgress(true);
        if (error) {
          const failure = await spawnFailure(error, req.cwd, cfg.agyPath);
          // Only a failed spawn proves agy never ran; the child also emits
          // "error" when a kill fails after it started.
          if (error.syscall?.startsWith("spawn")) markNotStarted(failure);
          finish(() => reject(failure));
          return;
        }
        finish(() => resolve({ stdout: proc.stdout(), stderr: proc.stderr(), code }));
      });
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort, { once: true });
    },
  ).finally(async () => {
    if (child && !exited && !reapWaited) {
      const remaining =
        killStartedAt === undefined ? reapMs : Math.max(0, reapMs - (Date.now() - killStartedAt));
      if (remaining > 0) await waitWithTimeout(child.wait(), remaining);
    }
    untrack?.();
    try {
      trailingLog = appendTail(trailingLog, await tail.flush(), MAX_TRAILING_LOG_CHARS).text;
    } catch (error) {
      if (error instanceof OutputLimitError) outputFailure ??= error;
    } finally {
      await rm(logPath, { force: true }).catch(() => {});
    }
  });

  const envelope = outputFormat ? parseEnvelope(finished.stdout) : null;
  const answer = answerOf(envelope, finished.stdout, outputFormat, streamedText);
  const spent = spentUsage(envelope, streamedUsage);
  const conversationId = envelope?.conversationId ?? streamedConversationId;
  if (conversationId) {
    try {
      req.onSessionId?.(conversationId);
    } catch {
      // Advisory callback.
    }
  }
  return settleRunResult({
    treeKillUnconfirmed,
    req,
    cfg,
    outputFormat,
    finished,
    envelope,
    answer,
    spent,
    conversationId,
    trailingLog,
    timedOut,
    tokenBudgetExceeded,
    budgetHit,
    idleStalled,
    idleStallMs,
    earlyAuthFailure,
    authLineSeen,
    earlyQuotaFailure,
    quotaStallActive: quotaStall !== undefined,
    outputFailure,
    upstreamAlive,
    anyNonUserStep,
    modelSteps,
  });
}
