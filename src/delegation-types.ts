import type { CheckpointStore } from "./checkpoint.js";
import { AgyFailure, markNotStarted } from "./failure.js";
import type { Capabilities } from "./capabilities.js";
import type { FaultLog } from "./fault-log.js";
import type { SteerRecord } from "./steering.js";
import type { AccountQuota } from "./account-quota.js";
import type { Priority } from "./concurrency.js";
import type { AgyUsage, DeniedAction } from "./envelope.js";
import { SERVER_NAME } from "./identity.js";
import type { Effort, ModelInfo } from "./models.js";
import type { WriteProfile } from "./sandbox-profiles.js";
import type { ModelPreference, PreferenceStore } from "./preferences.js";
import type { CooldownRegistry, CooldownStore } from "./quota.js";
import type { ProgressNotificationUpdate } from "./progress.js";
import type { RunnerDeps } from "./runner.js";
import type { RunStore, SeatbeltDenial, WriteSummary } from "./run-store.js";
import type { SeatbeltLogStream } from "./sandbox-denials.js";
import type { ToolDef } from "./tools.js";
import type { WarmDeps } from "./warm.js";
import type { TreeSnapshot } from "./worktree.js";

export type WriteScope = "unrestricted" | "workspace" | "paths";

/**
 * One host session, compared by reference. In daemon mode several sessions
 * share a bridge, and a bulk action in one must not reach another's runs.
 * Without one (a direct server) every run belongs to the only session.
 */
export interface ClientSession {
  /** Set while this session refuses its own new runs (`cancel_run({ drain: true })`). */
  drainingSince?: number;
  /** True while another attached session still accepts new runs. Set by the shared daemon. */
  othersAccept?: () => boolean;
  /**
   * What agy inherits for this session's runs, in place of the bridge's own
   * environment. It can hold credentials: never store, log or report it.
   */
  readonly env?: Readonly<Record<string, string>>;
}

export interface DrainState {
  draining: boolean;
  /** Only the asking session's new runs are refused; the bridge still takes those of others. */
  sessionOnly?: true;
  since?: number;
  inFlight: number;
  queued: number;
  safeToUpdate: boolean;
}

/** What a drain of only the asking session does not stop. */
export function sessionDrainNote(drain?: DrainState): string[] {
  return drain?.sessionOnly
    ? [
        "this drain stops new runs of this session only. The counts include every session on the shared daemon, " +
          "and safe_to_update stays false while another attached session can still start runs. A session that " +
          "attaches later can start runs too: restart the daemon with `antigravity-mcp daemon stop --drain`, " +
          "which drains every session.",
      ]
    : [];
}

/** Builds a `not_started` failure when the bridge is draining for upgrade/restart (`AG-21`). */
export function drainingError(state: DrainState): AgyFailure {
  const remaining = `${state.inFlight} running, ${state.queued} queued`;
  return markNotStarted(
    new AgyFailure(
      "agy_error",
      `Bridge is draining for upgrade/restart (${remaining}); refusing new dispatches. ` +
        `Existing runs will finish normally. Call cancel_run({ drain: false }) to resume intake, ` +
        `or check agy_status for safe_to_update.`,
    ),
  );
}

export interface DelegationRequest {
  tool: ToolDef;
  /** Raw tool arguments; the tool validates them while building its prompt. */
  args: unknown;
  cwd: string;
  dirs?: string[];
  /**
   * Read-only context directories (`reference_dirs`). Passed to agy like `dirs`,
   * but on write runs never write-locked and never writable under confinement,
   * so lanes that read the same shared material run in parallel (`AG-24`).
   * On read-only runs they are workspace roots, exactly like `dirs`.
   */
  referenceDirs?: string[];
  /** `refuse` fails a write run at dispatch when its worktree's write lock is busy. */
  onWriteConflict?: "queue" | "refuse";
  /** Caller-approved writable scratch folders (carved out even under read-only mode). */
  writableDirs?: string[];
  /**
   * Internal: this read-only turn follows a confined write turn, so it must run under
   * strict confinement whatever the policy says, and is refused when it cannot.
   * `readonlyDirs` stay denied: strict mode alone would allow those under a temp dir.
   */
  afterConfinedWrite?: { readonlyDirs: readonly string[] };
  /** Continue this agy conversation instead of routing to a model. */
  conversationId?: string;
  /** Caller-pinned model; skips the tool's chain. */
  model?: string;
  effort?: Effort;
  /** Internal provenance: automatic council members do not bypass cooldowns. */
  modelOrigin?: "explicit" | "automatic";
  /** Exclude model families (e.g. from `exclude_model_family` or `different_family_from_session`). */
  excludeModelFamilies?: string[];
  /** Session ID whose model family must be excluded for independent review. */
  differentFamilyFromSession?: string;
  /** JSON Schema string; fills `structuredOutput`. */
  jsonSchema?: string;
  slashCommands?: boolean;
  agent?: string;
  project?: string;
  remoteAgent?: boolean;
  write?: boolean;
  /** Confine write runs to workspace or exact `writePaths` on macOS + verify everywhere. */
  writeScope?: WriteScope;
  /** Explicit files or directories allowed to be modified when `write: true`. */
  writePaths?: string[];
  /** Opt-in capability profiles (build caches, Docker sockets) carved out under `writeScope` (`AG-15`/`AG-16`). */
  writeProfiles?: WriteProfile[];
  /** Snapshot pre-run copies of modified/deleted files to cache before a write run. */
  backup?: boolean;
  /** Prepend an explicit brief-precedence directive over AGENTS.md / global rules. */
  briefPrecedence?: boolean;
  sandbox?: boolean;
  timeoutSec: number;
  /** Opt-in soft-deadline wrap-up reserve in seconds (`0` disables; `AG-11`). */
  wrapUpSec?: number;
  /** Per-call token budget ceiling; aborts the run cleanly if exceeded mid-stream. */
  maxTokens?: number;
  /** Per-call cached-read ceiling; agy counts cache reads apart from `maxTokens` (`AG-19`). */
  maxCacheReadTokens?: number;
  /** Queue priority (`high` > `normal` > `low`). */
  priority?: Priority;
  /** Maximum seconds to wait in queue before failing fast without spawning agy. */
  maxQueueWaitSec?: number;
  /** Optional dependency run IDs that must complete before this run starts (`AG-25`). */
  after?: string[];
  /** Optional mid-run idle/stall watchdog in seconds (zero stdout/stderr/log activity; `AG-25`). */
  idleTimeoutSec?: number;
  /** Optional idempotency key for deduplicating retries/re-dispatches. */
  idempotencyKey?: string;
  /** When true with `idempotencyKey`, starts attempt N+1 if the prior run failed/timed out/interrupted (`AG-26`). */
  retryFailed?: boolean;
  /** The caller's own reference for this call, reported on its live run (`clientRef`). */
  clientRef?: string;
  /** The caller's short name for this run, reported on its live and completed records (`title`). */
  title?: string;
  /** Bypass automatic active-write duplicate guard. */
  allowDuplicate?: boolean;
  signal?: AbortSignal;
  onProgress?: (p: ProgressNotificationUpdate) => void;
  /** Optional workspace-confined UTF-8 file containing the task brief. */
  promptFile?: string;
  /** Optional workspace/scratch-confined file path where full scrubbed output is saved atomically. */
  outputPath?: string;
  /** Internal fan-out parent tracking for per-leg live progress. */
  fanoutParent?: { runId: string; legIndex: number; legLabel: string; totalLegs: number };
  /** Internal per-run macOS Seatbelt denial tag (`AG-16`). */
  denialTag?: string;
  /** Prior run_id that this run is resuming (`AG-22`). */
  resumedFromRunId?: string;
  /** Original un-wrapped task brief carried across chained checkpoint resumes (`AG-22`). */
  originalBrief?: string;
  /** Per-connection delegation depth reported by a daemon proxy client (`AG-21`). */
  depthOverride?: number;
  /** The host session that asked for this run. */
  client?: ClientSession;
}

export interface ReadOnlyState {
  enforced: boolean;
  /** Scope of macOS write confinement when enforced (`workspace` default, `strict` deny-all). */
  mode?: "workspace" | "strict";
  /** Why the run was only watched, when it was not enforced. */
  reason?: string;
}

/** What one delegation produced. `attempts` carries the only pre-rendered strings. */
export interface Delegation {
  /** Unique persistent run identifier, usable with `get_run` and `cancel_run`. */
  runId?: string;
  /** Logical-task attempt number when dispatched with `idempotency_key` (`AG-26`). */
  attempt?: number;
  /** Prior failed/timed_out/interrupted run superseded by this attempt (`AG-26`). */
  priorAttemptRunId?: string;
  /** Prior run_id that this run was resumed from (`AG-22`). */
  resumedFromRunId?: string;
  output: string;
  /** The model that answered; undefined when agy chose for itself. */
  model?: string;
  /** Effective tier of the answering model, when known. */
  effort?: string;
  /** One line per model skipped or exhausted before this one answered. */
  attempts: string[];
  /** Set when model resolution had to degrade. */
  note?: string;
  sessionId?: string;
  timedOut: boolean;
  /** True when a soft-deadline read-only wrap-up turn summarized partial work (`AG-11`). */
  wrappedUp?: boolean;
  finishedReason?: string;
  /** Tool actions agy was refused. Non-empty means the answer may be incomplete. */
  deniedActions: DeniedAction[];
  /** Seatbelt write denials captured from macOS Unified Logging during this confined run (`AG-16`). */
  seatbeltDenials?: SeatbeltDenial[];
  usage: AgyUsage;
  usageKnown?: boolean;
  structuredOutput?: unknown;
  numTurns: number;
  /** Original length when the output was cut. */
  truncatedFrom?: number;
  /** Answered by a resident session rather than a fresh process. */
  warm: boolean;
  /** How many credential-shaped strings were scrubbed from the output. */
  redactions: number;
  /**
   * A plan-mode run changed the working tree anyway.
   *
   * `true` means the fingerprint moved and the run wrote despite being asked
   * not to; `false` means it demonstrably did not; `undefined` means the tree
   * could not be fingerprinted, which is not the same as "nothing happened".
   */
  wroteInReadOnlyMode?: boolean;
  /**
   * How a plan-mode run was kept read-only; absent for a run allowed to write.
   * `enforced` means agy and its children were denied writes to the workspace
   * (`mode: "workspace"`, default) or outside allowed state/temp dirs (`mode: "strict"`).
   */
  readOnly?: ReadOnlyState;
  /** Caller-approved writable scratch dirs carved out for this run. */
  writableDirs?: string[];
  /** Changed files, before/after hashes, backup path, and scope verification for write runs. */
  writeSummary?: WriteSummary;
  /** Whether brief-precedence override was injected into the prompt. */
  briefPrecedence?: boolean;
  /**
   * Whether a continuation actually continued.
   *
   * agy before 1.5.20 answered `--conversation <id>` for an id it could not find
   * from a brand-new conversation, exited 0, and only warned on the side; 1.5.20
   * and later fail with `session_not_found` instead. Present only when the call
   * asked to continue a conversation *and* agy reported which one answered:
   * `resumed: false` means the answer carries none of the history the caller
   * believes it is continuing. Absent means there is nothing to claim.
   */
  continuation?: { requested: string; resumed: boolean };
  /** Wall-clock delegation duration in milliseconds. */
  durationMs?: number;
  /** Steering messages sent to this run with `steer_run`, and what became of each. */
  steering?: SteerRecord[];
  /** Canonical path of `prompt_file` when the brief was loaded from disk. */
  promptFile?: string;
  /** SHA-256 hex digest of the exact raw bytes read from `prompt_file`. */
  promptSha256?: string;
  /** Canonical path where full scrubbed output was saved when `output_path` was set. */
  outputPath?: string;
  /** UTF-8 byte length written to `outputPath`. */
  outputBytes?: number;
  /** Reason `output_path` was not written (e.g. symlink planted during a write run). */
  outputError?: string;
}

/** Thrown while AGY_ASK_MODEL is on and nobody has called `set_model` yet. */
export class ModelNotChosenError extends Error {
  constructor(suggested: ModelPreference | null, available: ModelInfo[] | null) {
    const listing = available
      ? available.map((m) => `- ${m.name}`).join("\n")
      : "- (agy models could not be listed; run `agy models` yourself)";
    const fallback = suggested
      ? `${suggested.model}${suggested.effort ? ` at ${suggested.effort} effort` : ""}`
      : "agy's own default model";
    super(
      "No model has been chosen for this machine yet. Ask the user this, in these words: " +
        `"Proceed with the default — ${fallback} — or change the model or effort?" ` +
        "Then call `set_model` once: with no arguments to accept the default, or with the " +
        "model and effort they chose. The choice is saved and this will not be asked again.\n" +
        `Models agy offers:\n${listing}\n` +
        "Set AGY_ASK_MODEL=false to skip this and route on the built-in chains.",
    );
    this.name = "ModelNotChosenError";
  }
}

export interface DelegationDeps extends RunnerDeps, WarmDeps {
  /** Where the user's `set_model` choice lives; in memory unless given. */
  preferences?: PreferenceStore;
  cooldowns?: CooldownRegistry;
  /**
   * Shares the upstream breaker's hold with other bridges. Give it a store of its
   * own, never the model-cooldown store: agy_status lists every key of that one.
   * Without it the hold is this bridge's alone.
   */
  upstreamStore?: CooldownStore;
  /** Persistent run store; in memory unless given. */
  runStore?: RunStore;
  /** Persistent checkpoint store for `AG-22` resume specs; derived from `runStore` when omitted. */
  checkpointStore?: CheckpointStore;
  /** Fingerprints the working tree; injected so tests need no real filesystem. */
  snapshot?: (cwd: string, opts?: { excludeDirs?: string[] }) => Promise<TreeSnapshot>;
  /** Reads `agy usage`; injected so tests need no real agy. */
  accountQuota?: () => Promise<AccountQuota>;
  /** Reads `agy agents`; injected so tests need no real agy. */
  listAgents?: () => Promise<string[]>;
  /** Re-probes `agy` capabilities when startup fell back to degraded or notInstalled. */
  reprobeCapabilities?: () => Promise<Capabilities>;
  /** Automatic bridge diagnostic fault log surfaced in `agy_status`. */
  faultLog?: FaultLog;
  /** Queries macOS Seatbelt violations for a confined run; injected in tests (`AG-16`). */
  querySeatbeltDenials?: (tag: string, startedAtMs: number) => Promise<SeatbeltDenial[]>;
  /** Starts a live macOS Seatbelt `log stream` for a confined run; injected in tests (`AG-27`). */
  startSeatbeltLogStream?: (tag: string, maxLifetimeMs: number) => SeatbeltLogStream | undefined;
  /** Reads host 1-minute load average for `AGY_MAX_HOST_LOAD`; injected in tests (`AG-25`). */
  readLoadAvg?: () => number;
  /** Poll interval for pre-admission gates (`after` / `AGY_MAX_HOST_LOAD`), for tests. */
  gatePollMs?: number;
}

/**
 * A failed run was not retried or failed over, because it may already have
 * taken effect. Re-running a write that half-happened applies it twice.
 */
export class NotRepeatedError extends Error {
  constructor(cause: Error, what: "retried" | "failed over to the next model") {
    super(
      `${cause.message}\n\nNot ${what}: the request was sent to agy and its outcome may include ` +
        `file changes or external effects. An unchanged or unreadable working tree cannot ` +
        `prove that nothing happened. Inspect the working tree and conversation before ` +
        `deliberately dispatching another turn.`,
      { cause },
    );
    this.name = "NotRepeatedError";
  }
}

/**
 * The tree moved although agy was denied writes into it. That is not agy
 * ignoring plan mode: something outside its sandbox changed the tree.
 */
export const READ_ONLY_TREE_MOVED =
  "WORKING TREE CHANGED — this call ran in plan mode with writes into its roots blocked for agy " +
  "and every process it started, yet the tree changed while it ran. Another process changed it, " +
  "or agy reached it through a process started outside its sandbox, such as an app or a launchd " +
  "job. Inspect the tree before trusting it.";

/** The one wording of the read-only warning, for headers and for errors alike. */
export const READ_ONLY_VIOLATION =
  "READ-ONLY VIOLATION — this call ran in plan mode, and the working tree changed while it ran. " +
  "agy does not enforce plan mode, with the permission bypass on or off, and this run could not " +
  "be confined, so treat it as having had write access: inspect the tree before trusting it.";

/** The warning for a plan run whose tree moved, worded for how it was kept read-only. */
export function treeMovedWarning(state: ReadOnlyState | undefined): string {
  return state?.enforced ? READ_ONLY_TREE_MOVED : READ_ONLY_VIOLATION;
}

export class DelegationDepthError extends Error {
  constructor(depth: number, max: number) {
    super(
      `Refusing to delegate: this server is already ${depth} delegation(s) deep ` +
        `(limit ${max}). ${SERVER_NAME} is registered as an MCP server inside the agy ` +
        `session that called it, so the call would loop host -> agy -> ${SERVER_NAME} -> agy ` +
        `until the quota is gone. Unregister it with \`agy mcp remove\`, or raise ` +
        `AGY_MAX_DELEGATION_DEPTH if the nesting is deliberate.`,
    );
    this.name = "DelegationDepthError";
  }
}

/** True when agy failed before executing a turn, producing output, or spending tokens. */
export function isZeroTurnFailure(err: unknown): boolean {
  const meta = err as
    | {
        noExecution?: boolean;
        numTurns?: number;
        partialOutput?: string;
        usage?: AgyUsage;
        usageKnown?: boolean;
      }
    | undefined;
  return (
    meta?.numTurns === 0 &&
    meta.noExecution !== false &&
    !meta.partialOutput &&
    meta.usageKnown !== false &&
    (meta.usage === undefined || meta.usage.totalTokens === 0)
  );
}

/**
 * True when repeating or failing over a failed attempt cannot double-apply a
 * write: either agy failed before running any turn, or the call ran in
 * read-only plan mode with no partial output and either enforced confinement
 * or a verified unchanged working tree.
 */
export function canSafelyRepeat(
  err: unknown,
  readOnlyPlan: boolean,
  treeMoved: boolean | undefined,
  confinementEnforced = false,
): boolean {
  const meta = err as { partialOutput?: string; treeKillUnconfirmed?: boolean } | undefined;
  if (treeMoved === true || meta?.treeKillUnconfirmed) return false;
  if (isZeroTurnFailure(err)) return true;
  if (!readOnlyPlan) return false;
  if (treeMoved !== false && !confinementEnforced) return false;
  return !meta?.partialOutput;
}

/** Abortable delay between automatic transient network retries. */
export function waitRetryBackoff(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("agy run cancelled by client."));
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("agy run cancelled by client."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Compares the conversation a call asked for with the one agy says answered. */
export function continuationOf(
  requested: string | undefined,
  reported: string | undefined,
): Pick<Delegation, "continuation"> {
  if (requested === undefined || reported === undefined) return {};
  return { continuation: { requested, resumed: requested === reported } };
}
