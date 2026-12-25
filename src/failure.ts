import { join } from "node:path";
import { AGY_STATE_DIR } from "./confine.js";
import type { AgyEnvelope, AgyUsage, DeniedAction } from "./envelope.js";
import { QUOTA_RE } from "./quota.js";

/**
 * Why a run did not produce a usable answer. Quota can cool a candidate down
 * for the next independent request. No failure after dispatch proves that
 * replaying the entire agent turn is safe.
 */
export type FailureKind =
  | "quota"
  | "billing"
  | "session_not_found"
  | "invalid_model"
  | "unauthenticated"
  | "network"
  | "empty_response"
  | "agy_error"
  | "not_installed";

export interface FailurePolicy {
  /** Quota can exclude this model on a later independent request. */
  failover: boolean;
}

/**
 * Only quota fails over. Billing is excluded on purpose: the organisation's
 * prepaid wallet pays for every model, so the next model in the chain buys
 * nothing. No kind replays a whole turn; that rule lives in the retry path.
 */
export function policyFor(kind: FailureKind): FailurePolicy {
  return { failover: kind === "quota" };
}

/**
 * The first matching pattern wins, so order is policy. Quota comes before auth
 * and network: "PERMISSION_DENIED: RESOURCE_EXHAUSTED" is an exhausted model
 * that should fail over, and a 429 that also mentions a reset connection must
 * not retry the exhausted one. Status codes count only beside a status word, so
 * a source location like "foo.ts:401:3" is not an auth failure. A bare EOF is a
 * network blip only where Go puts one, at the end of a read ("…:443: EOF"); a
 * parser's "unexpected EOF" is not worth repeating.
 */
const PATTERNS: [FailureKind, RegExp][] = [
  // agy >= 1.5.20 refuses an unknown --conversation up front instead of
  // silently answering from a new conversation.
  ["session_not_found", /\bconversation "[^"\n]*" not found\b|\btrajectory not found\b/i],
  // agy >= 1.5.17 (expanded in 1.5.24–1.5.25 for prepaid AI credits and billing alerts).
  // Before 1.5.17, an empty Gemini Enterprise prepaid wallet was reported as an
  // exhausted model quota and could not be told apart.
  [
    "billing",
    /prepaid (?:balance is insufficient|wallet is empty|AI credits (?:are )?(?:empty|exhausted|insufficient))|\bbilling (?:alert|action required|account (?:suspended|disabled))\b/i,
  ],
  ["invalid_model", /invalid model selection|is not recognized as a known model/i],
  ["quota", QUOTA_RE],
  [
    "unauthenticated",
    /unauthenticated|not logged in|silent auth failed|authentication (?:failed|required)|please (?:re-?)?(?:log\s*in|sign\s*in)|visit the URL to (?:log|sign) in|invalid credentials|PERMISSION_DENIED|UNAUTHENTICATED|\b(?:code|status|HTTP)[\s:=]*401\b|\b401 Unauthorized\b|\bauth\w*\s+(has\s+)?expired|\btoken\s+(has\s+)?expired|re-authenticate/i,
  ],
  [
    "network",
    /network issue connecting to the server|dial tcp|no such host|connection refused|connection reset|network is unreachable|i\/o timeout|TLS handshake|:\s*EOF\s*$|ENOTFOUND|ECONNRESET|ETIMEDOUT/im,
  ],
];

/**
 * What the caller can do about a failure agy's own text does not explain.
 * Appended to the message, never in place of agy's words.
 */
const GUIDANCE: Partial<Record<FailureKind, string>> = {
  session_not_found:
    "agy has no conversation with that id on this machine, so nothing was run. The id may " +
    "come from another agy profile or app, or the conversation was removed (for example by " +
    "`agy conversations clean`). Start a new delegation and re-send the context.",
  billing:
    "The organization's prepaid balance pays for every model, so no other model was tried. " +
    "Ask an administrator to add funds; `agy usage` shows the account's quota.",
};

/** agy's message, followed by what to do about it where that is not obvious. */
function withGuidance(kind: FailureKind, message: string): string {
  const hint = GUIDANCE[kind];
  return hint && !message.includes(hint) ? `${message}\n\n${hint}` : message;
}

/**
 * Headless agy prints an interactive OAuth URL and waits 60s even when stdin is
 * closed and `--print-timeout` is shorter. Matching this on stderr lets the
 * bridge abort immediately as `unauthenticated` instead of stalling the turn.
 */
export const INTERACTIVE_AUTH_PROMPT_RE =
  /Authentication required\.\s*Please visit the URL to (?:log|sign) in|Waiting for authentication\b|paste the authorization code here/i;

/** The kind implied by a message, or undefined when nothing matches. */
export function classifyMessage(text: string): FailureKind | undefined {
  for (const [kind, re] of PATTERNS) if (re.test(text)) return kind;
  return undefined;
}

/**
 * agy writes this to its log at every start, before its token cache is filled,
 * for a signed-in account too (#148). In the log it says nothing about the
 * account. On stderr or in an envelope it is a real failure, so only the
 * readers of the log leave it out.
 */
const STARTUP_LOGIN_RE = /(?:You are )?not logged into Antigravity\.?/gi;
/** Print mode's own verdict that the account is signed in, logged once per start. */
const SILENT_LOGIN_OK_RE = /\bPrint mode: silent auth succeeded\b/i;

/** What one complete line of agy's log says about the login; undefined when nothing. */
export function loginSignalOf(logLine: string): "ok" | "failed" | undefined {
  if (SILENT_LOGIN_OK_RE.test(logLine)) return "ok";
  return classifyMessage(logLine.replace(STARTUP_LOGIN_RE, "")) === "unauthenticated"
    ? "failed"
    : undefined;
}

/** agy's log without the login lines that a later successful login, or a normal start, explains. */
function withoutSettledLoginLines(log: string): string {
  const lines = log.split(/\r?\n/);
  const signals = lines.map(loginSignalOf);
  const signedInAt = signals.lastIndexOf("ok");
  return lines
    .filter((_line, i) => i > signedInAt || signals[i] !== "failed")
    .map((line) => line.replace(STARTUP_LOGIN_RE, ""))
    .join("\n");
}

export interface ClassifyInput {
  envelope: AgyEnvelope | null;
  exitCode: number | null;
  stderr: string;
  /** Raw text output when no JSON envelope was requested (degraded mode). */
  stdout?: string;
}

/** Machine-readable terminal failure, available in agy >= 1.2.6. */
export interface AgyErrorDetails {
  status?: string;
  code?: number | string;
  retryable?: boolean;
  errorId?: string;
  reason?: string;
  shortError?: string;
}

/** Text agy prints for its own `--print-timeout` turn deadline. */
export const PRINT_TIMEOUT_TEXT_RE = /\bprint timeout after\b/i;
/** Banner agy writes to stderr when `--print-timeout` interrupts an in-progress turn. */
export const PRINT_TIMEOUT_BANNER_RE = /^\[agy\] print timeout after\b/im;

export function parseAgyError(stderr: string): AgyErrorDetails | undefined {
  if (!stderr.includes("AGY_ERROR:")) return undefined;
  let end = stderr.length;
  while (end > 0) {
    const nl = stderr.lastIndexOf("\n", end - 1);
    const diagnostic = stderr.slice(nl + 1, end).trimStart();
    end = nl;
    if (!diagnostic.startsWith("AGY_ERROR:")) continue;
    try {
      const value: unknown = JSON.parse(diagnostic.slice("AGY_ERROR:".length).trim());
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const o = value as Record<string, unknown>;
      const id = o.error_id ?? o.errorId ?? o.id;
      const shortError = o.short_error ?? o.shortError;
      return {
        ...(typeof o.status === "string" ? { status: o.status } : {}),
        ...(typeof o.code === "string" || typeof o.code === "number" ? { code: o.code } : {}),
        ...(typeof o.retryable === "boolean" ? { retryable: o.retryable } : {}),
        ...(typeof id === "string" ? { errorId: id } : {}),
        ...(typeof o.reason === "string" && o.reason.trim() ? { reason: o.reason.trim() } : {}),
        ...(typeof shortError === "string" && shortError.trim()
          ? { shortError: shortError.trim() }
          : {}),
      };
    } catch {
      // Older CLIs and malformed diagnostic lines retain text classification.
    }
  }
  return undefined;
}

function isDeadlineDetails(details: AgyErrorDetails | undefined): boolean {
  if (!details) return false;
  return details.status === "DEADLINE_EXCEEDED" || Number(details.code) === 4;
}

/**
 * True when `AGY_ERROR` describes `agy`'s own `--print-timeout` turn deadline
 * rather than an upstream RPC or transport failure (issue #197).
 */
export function isPrintTimeoutDetails(details: AgyErrorDetails | undefined): boolean {
  if (!details) return false;
  if (details.reason?.toLowerCase() === "print_timeout") return true;
  const deadlineOrGeneric =
    isDeadlineDetails(details) || (details.status === undefined && details.code === undefined);
  return Boolean(
    deadlineOrGeneric && details.shortError && PRINT_TIMEOUT_TEXT_RE.test(details.shortError),
  );
}

/**
 * True when a timed-out run's `AGY_ERROR` only echoes the local `--print-timeout`
 * deadline and should not be promoted into a `"network"` failure.
 */
function isOwnDeadlineInTimedOutRun(
  details: AgyErrorDetails | undefined,
  envelope: AgyEnvelope | null,
  envError: string,
): boolean {
  if (!details) return false;
  if (isPrintTimeoutDetails(details)) return true;
  if (!isDeadlineDetails(details)) return false;
  if (details.reason && details.reason.toLowerCase() !== "print_timeout") return false;
  if (details.shortError && !PRINT_TIMEOUT_TEXT_RE.test(details.shortError)) return false;
  if (details.retryable === true) {
    return (
      envelope?.finishedReason === "print_timeout" &&
      (!envError || PRINT_TIMEOUT_TEXT_RE.test(envError))
    );
  }
  return true;
}

function kindOfDetails(details: AgyErrorDetails | undefined): FailureKind | undefined {
  if (!details || isPrintTimeoutDetails(details)) return undefined;
  const code = Number(details.code);
  if (details.status === "RESOURCE_EXHAUSTED" || [8, 429].includes(code)) return "quota";
  if (
    details.status === "UNAUTHENTICATED" ||
    details.status === "PERMISSION_DENIED" ||
    [7, 16, 401, 403].includes(code)
  )
    return "unauthenticated";
  if (
    details.status === "UNAVAILABLE" ||
    details.status === "DEADLINE_EXCEEDED" ||
    [4, 14, 502, 503, 504].includes(code)
  )
    return "network";
  return undefined;
}

/**
 * Kinds agy names in words for exactly one condition. They outrank a status
 * code: an empty prepaid wallet may still carry RESOURCE_EXHAUSTED, and failing
 * over on it would only spend the next model's attempt on the same refusal.
 */
const SPECIFIC_KINDS: ReadonlySet<FailureKind> = new Set(["session_not_found", "billing"]);

function kindOf(text: string, structured: FailureKind | undefined): FailureKind {
  const fromText = classifyMessage(text);
  if (fromText && SPECIFIC_KINDS.has(fromText)) return fromText;
  return structured ?? fromText ?? "agy_error";
}

/**
 * A print timeout never reaches here (the runner and warm path detect it first).
 * In headless mode agy auto-denies a tool it cannot ask about, abandons the turn
 * and still exits 0 with SUCCESS and no answer; the denial is recorded only in
 * its session store, not in the envelope (#71).
 */
function emptyResponseMessage(conversationId: string | undefined, stderr: string): string {
  const store = join(
    AGY_STATE_DIR,
    "antigravity-cli",
    "conversations",
    `${conversationId || "<session_id>"}.db`,
  );
  const lines = [
    "agy reported SUCCESS with an empty response: the turn ended without an answer.",
    "A common cause is a tool agy auto-denied mid-run (headless mode cannot ask for permission).",
    `agy records the reason in its session store: ${store} (table steps, column error_details).`,
    "Check it before re-running; a retry repeats the whole turn and its token cost.",
  ];
  const text = stderr.trim();
  if (text) lines.push(`agy stderr:\n${text}`);
  return lines.join("\n");
}

/**
 * The failure a finished run represents, or null when it produced a real answer.
 * A run with denied actions is *not* a failure — it answered, just with less
 * authority than it wanted; the caller is told about the denials separately.
 */
export function classifyRun(input: ClassifyInput): { kind: FailureKind; message: string } | null {
  const { envelope, exitCode, stderr } = input;
  const details = parseAgyError(stderr);
  const envError = envelope?.error?.trim() ?? "";
  const structuredKind =
    envelope?.finishedReason === "print_timeout" &&
    isOwnDeadlineInTimedOutRun(details, envelope, envError)
      ? undefined
      : kindOfDetails(details);

  if (envelope) {
    if (envelope.status !== "SUCCESS" || envelope.finishedReason) {
      const stderrText = stderr.trim();
      const text =
        envError ||
        stderrText ||
        (envelope.finishedReason
          ? `agy ended early (${envelope.finishedReason}).`
          : envelope.response.trim()) ||
        `agy status ${envelope.status}`;
      const kind = kindOf(envError || stderrText || text, structuredKind);
      return { kind, message: withGuidance(kind, text) };
    }
    if (exitCode !== 0) {
      const kind = kindOf(stderr, structuredKind);
      return {
        kind,
        message: withGuidance(
          kind,
          stderr.trim() || `agy exited with code ${exitCode} after reporting a response.`,
        ),
      };
    }
    if (!envelope.response.trim() && envelope.structuredOutput === undefined) {
      return {
        kind: "empty_response",
        message: emptyResponseMessage(envelope.conversationId, stderr),
      };
    }
    return null;
  }

  // No envelope: agy is older than --output-format json, or died before printing one.
  const text = stderr.trim();
  if (exitCode !== 0) {
    const kind = kindOf(text, structuredKind);
    return { kind, message: withGuidance(kind, text || `agy exited with code ${exitCode}.`) };
  }
  if (input.stdout !== undefined && !input.stdout.trim()) {
    return {
      kind: "empty_response",
      message: emptyResponseMessage(undefined, stderr),
    };
  }
  return null;
}

/** Failure kinds that identify a specific root cause even when a run also hit its timeout. */
const SPECIFIC_TIMEOUT_CAUSES: ReadonlySet<FailureKind> = new Set([
  "unauthenticated",
  "quota",
  "billing",
  "network",
  "invalid_model",
  "session_not_found",
]);

/**
 * Inspects a timed-out run's envelope and stderr for an underlying cause
 * (auth, quota, billing, network, invalid model, or missing session). Generic
 * non-zero exit codes from the timeout kill itself return null so clean
 * timeouts stay `timed_out` with partial output intact.
 */
export function classifyTimedOutCause(input: {
  envelope: AgyEnvelope | null;
  stderr: string;
  trailingLog?: string;
}): { kind: FailureKind; message: string } | null {
  const { envelope, stderr, trailingLog } = input;
  const details = parseAgyError(stderr);
  const envError = envelope?.error?.trim() ?? "";
  const structuredKind = isOwnDeadlineInTimedOutRun(details, envelope, envError)
    ? undefined
    : kindOfDetails(details);
  const stderrText = stderr.trim();
  const logText = trailingLog ? withoutSettledLoginLines(trailingLog).trim() : "";
  const candidates: Array<{ source: "env" | "stderr" | "log"; text: string }> = [
    ...(envError ? [{ source: "env" as const, text: envError }] : []),
    ...(stderrText ? [{ source: "stderr" as const, text: stderrText }] : []),
    ...(logText ? [{ source: "log" as const, text: logText }] : []),
  ];
  const messageFor = (
    source: "env" | "stderr" | "log",
    text: string,
    kind: FailureKind,
  ): string => {
    if (source === "log") {
      return (text.split(/\r?\n/).find((l) => classifyMessage(l) === kind) ?? text).trim();
    }
    return text.trim();
  };

  for (const { source, text } of candidates) {
    const fromText = classifyMessage(text);
    if (fromText && SPECIFIC_KINDS.has(fromText)) {
      return {
        kind: fromText,
        message: withGuidance(fromText, messageFor(source, text, fromText)),
      };
    }
  }

  if (structuredKind && SPECIFIC_TIMEOUT_CAUSES.has(structuredKind)) {
    const substantiveEnvError = envError && !PRINT_TIMEOUT_TEXT_RE.test(envError) ? envError : "";
    const msg =
      substantiveEnvError ||
      details?.shortError ||
      stderrText ||
      `agy timed out after reporting ${structuredKind}.`;
    return { kind: structuredKind, message: withGuidance(structuredKind, msg.trim()) };
  }

  for (const { source, text } of candidates) {
    const fromText = classifyMessage(text);
    if (fromText && SPECIFIC_TIMEOUT_CAUSES.has(fromText)) {
      return {
        kind: fromText,
        message: withGuidance(fromText, messageFor(source, text, fromText)),
      };
    }
  }
  return null;
}

/**
 * The call itself was unusable: a path outside the roots, a prompt agy cannot
 * receive, a working directory that does not exist. Nothing was delegated, so
 * this is the caller's to fix, not a delegation failure to escalate.
 */
export class InvalidRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidRequestError";
  }
}

export class AgyFailure extends Error {
  /** Tokens the failed run still spent, when agy reported them. */
  usage?: AgyUsage;
  usageKnown?: boolean;
  /** Provider retryability is diagnostic; it never proves an agent turn is safe to replay. */
  details?: AgyErrorDetails;
  partialOutput?: string;
  conversationId?: string;
  finishedReason?: string;
  numTurns?: number;
  deniedActions?: DeniedAction[];
  structuredOutput?: unknown;

  constructor(
    readonly kind: FailureKind,
    message: string,
    /** The model that produced it, when one was pinned. */
    readonly model?: string,
  ) {
    super(message);
    this.name = "AgyFailure";
  }

  get policy(): FailurePolicy {
    return policyFor(this.kind);
  }
}

/**
 * Recovery guidance for authentication failures. Use `"signed_out"` only when a
 * probe or OAuth prompt confirmed the account is signed out; use `"ambiguous"`
 * when runs failed authentication without unambiguous sign-out.
 */
export function authRecoveryAdvice(mode: "signed_out" | "ambiguous" = "ambiguous"): string {
  return mode === "signed_out"
    ? "Run agy in a terminal to sign in, then retry."
    : "Check sign-in in the same host. If already signed in, compare the CLI version and connectivity in the host and terminal.";
}

/** What a signed-out caller should do, in one sentence. */
export const SIGN_IN_ADVICE = authRecoveryAdvice("signed_out");

/**
 * Marks a failure raised before agy was spawned: no turn ran, so nothing in the
 * workspace changed and the breaker learns nothing about the upstream from it.
 */
export function markNotStarted<E extends Error>(err: E): E {
  return Object.assign(err, { numTurns: 0, finishedReason: "not_started" });
}

export interface RecoveryAdvice {
  /** Repeating the same call could succeed without anyone changing anything first. */
  retryable: boolean;
  /** False only when the bridge refused the run before agy started. */
  started: boolean;
  /** What the caller should do next, in one sentence. */
  next: string;
}

/**
 * The recovery step for a failed run, so the calling agent acts on the failure
 * instead of guessing: retry, resume the conversation, change model, or stop.
 */
export function recoveryFor(
  kind: FailureKind | "quota",
  facts: { sessionId?: string; finishedReason?: string; replayRefused?: boolean },
): RecoveryAdvice {
  const advice = adviceFor(kind, facts);
  // A run the bridge would not replay may already have taken effect: resuming
  // or redispatching is a deliberate choice, never a plain retry.
  return facts.replayRefused ? { ...advice, retryable: false } : advice;
}

function adviceFor(
  kind: FailureKind | "quota",
  facts: { sessionId?: string; finishedReason?: string },
): RecoveryAdvice {
  const started = facts.finishedReason !== "not_started";
  if (!started) {
    switch (kind) {
      case "unauthenticated":
        return {
          retryable: false,
          started,
          next: `Nothing ran. ${authRecoveryAdvice("ambiguous")}`,
        };
      case "network":
        return { retryable: true, started, next: "Nothing ran; retry the same call." };
      case "not_installed":
        return {
          retryable: false,
          started,
          next: "Nothing ran. Install agy (or set AGY_PATH), then retry.",
        };
      default:
        // A preflight refusal: the same call is refused again until something changes.
        return {
          retryable: false,
          started,
          next: "Nothing ran. Change what the error names (the request or the bridge's setup), then retry.",
        };
    }
  }
  const resume = facts.sessionId
    ? `Check the working tree, then call follow_up with session ${facts.sessionId} ` +
      "(and the same write setting) asking agy to continue where it stopped."
    : "Check the working tree, then dispatch again.";
  switch (kind) {
    case "quota":
      return {
        retryable: true,
        started,
        next:
          "Pass a model from another quota group (agy_status lists them), " +
          "or retry after the reset. " +
          resume,
      };
    case "network":
      return { retryable: true, started, next: resume };
    case "invalid_model":
      return { retryable: false, started, next: "Pass a model agy_status lists, then retry." };
    case "billing":
      return { retryable: false, started, next: "Fix the account plan or billing, then retry." };
    case "not_installed":
      return { retryable: false, started, next: "Install agy (or set AGY_PATH), then retry." };
    case "unauthenticated":
      return { retryable: false, started, next: authRecoveryAdvice("ambiguous") };
    case "session_not_found":
      return { retryable: false, started, next: "Start a new delegation; the session is gone." };
    default:
      return { retryable: false, started, next: resume };
  }
}

/** A generous raw protocol/log ceiling, separate from rendered answer length. */
export const MAX_RAW_OUTPUT_BYTES = 64 * 1024 * 1024;

/** A stopped turn may already have performed actions; this is never replay-safe. */
export class OutputLimitError extends AgyFailure {
  constructor(
    readonly source: string,
    readonly limitBytes: number,
    model?: string,
  ) {
    super(
      "agy_error",
      `agy ${source} exceeded the bridge's ${limitBytes}-byte raw output limit. ` +
        `The turn was stopped and its output is incomplete; actions may already have run. ` +
        `Ask a narrower question or have agy write large artifacts to workspace files. ` +
        `AGY_MAX_OUTPUT_CHARS controls returned text and does not raise this safety limit.`,
      model,
    );
    this.name = "OutputLimitError";
    this.finishedReason = "output_limit";
    this.usageKnown = false;
  }
}
