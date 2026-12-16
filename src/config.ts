import path from "node:path";
import { TOOLS_BY_NAME } from "./tools.js";
import { EFFORTS, type Effort } from "./models.js";
import { isWriteProfile, WRITE_PROFILES, type WriteProfile } from "./sandbox-profiles.js";

export type WriteLockMode = "overlap" | "repo" | "off";
export type DaemonMode = "auto" | "on" | "off";

export interface Config {
  agyPath: string;
  /**
   * Timeout for a tool with no AGY_TIMEOUT_<TOOL> override: AGY_TIMEOUT when it
   * is set, otherwise the AGY_MAX_RUNTIME resource ceiling.
   */
  defaultTimeoutSec: number;
  /**
   * Per-tool timeout overrides from AGY_TIMEOUT_<TOOL_NAME> env vars
   * (e.g. AGY_TIMEOUT_DEEP_SEARCH), keyed by lowercased tool name.
   */
  perToolTimeouts: Record<string, number>;
  /**
   * Per-tool effort defaults from AGY_EFFORT_<TOOL_NAME> env vars
   * (e.g. AGY_EFFORT_ADVERSARIAL_REVIEW=high, AGY_EFFORT_DELEGATE=xhigh).
   */
  perToolEfforts: Record<string, Effort>;
  /**
   * Per-tool model overrides from AGY_MODEL_<TOOL_NAME> env vars
   * (e.g. AGY_MODEL_ADVERSARIAL_REVIEW=claude-opus-5-5-high).
   */
  perToolModels: Record<string, string>;
  /** Dedicated default reviewer model for `adversarial_review` (`AGY_REVIEWER_MODEL`). */
  reviewerModel: string | undefined;
  maxOutputChars: number;
  defaultModel: string | undefined;
  /** Reasoning tier applied when a tool does not ask for one. */
  defaultEffort: Effort | undefined;
  /** Optional default `agy --agent` name when a call does not specify one. */
  defaultAgent: string | undefined;
  /** Optional default `agy --project` ID or name for new sessions. */
  defaultProject: string | undefined;
  /** Default to `agy --remote-agent` cloud execution when a call does not override it. */
  remoteAgent: boolean;
  /** Optional operator-supplied `agy --settings` JSON object or file path (never caller-controlled). */
  settings: string | undefined;
  /**
   * Refuse to delegate until the user has chosen a model and tier through
   * `set_model`. The choice is stored per machine, so this asks once.
   */
  askModel: boolean;
  skipPermissions: boolean;
  sandbox: boolean;
  /**
   * Request agy's `--sandbox` automatically on read-only (`plan`) runs when supported.
   * Defaults to `false` because agy's own `--sandbox` collides with macOS `sandbox-exec`.
   */
  readOnlySandbox: boolean;
  onFailure: "strict" | "fallback";
  /** Most agy processes this server will have running at once. */
  maxConcurrency: number;
  /** Most concurrent write runs allowed; reserves remaining slots for read-only runs. */
  maxWriteConcurrency: number | undefined;
  /** Hard cap on queued runs waiting for admission (`AGY_MAX_QUEUE_DEPTH`). */
  maxQueueDepth: number | undefined;
  /** Seconds of queue wait per one-class priority promotion; 0 keeps strict order (`AGY_PRIORITY_AGING_SEC`). */
  priorityAgingSec: number;
  /** Maximum seconds a run may wait in the admission queue before failing fast. */
  maxQueueWaitSec: number | undefined;
  /** Optional 1-minute host load average ceiling before admitting new runs (`AGY_MAX_HOST_LOAD`). */
  maxHostLoad: number | undefined;
  /** Hard stop once this many tokens have been spent since startup. */
  budgetTokens: number | undefined;
  /** Default per-run token ceiling (`AGY_MAX_TOKENS_PER_RUN`). */
  maxTokensPerRun: number | undefined;
  /** Default per-run cached-read ceiling (`AGY_MAX_CACHE_READ_TOKENS_PER_RUN`). */
  maxCacheReadTokensPerRun: number | undefined;
  /** Absolute roots that `cwd`, `dirs` and `files` may not escape. Empty = unrestricted. */
  allowedRoots: string[];
  /** Scrub credential-shaped strings out of returned text. */
  redact: boolean;
  /** Refuse to delegate once this many nested delegations deep. */
  maxDelegationDepth: number;
  /** Keep an agy process resident per conversation so follow-ups skip the cold start. */
  warmSessions: boolean;
  warmMax: number;
  warmIdleSec: number;
  /** Fail a run whose startup logged an auth error and streamed nothing for this long. */
  authStallSec: number;
  /** Fail a run as quota when agy logged a 429 and streamed nothing for this long. */
  quotaStallSec: number;
  /** Optional mid-run idle/stall watchdog in seconds with zero stdout/stderr/log activity (`AGY_IDLE_STALL_SEC`). */
  idleStallSec: number | undefined;
  /** Opt-in soft-deadline wrap-up reserve in seconds (`AGY_WRAP_UP_SEC`, 0 disables). */
  wrapUpSec: number;
  /** Longest a run waits for agy's upstream to recover after network failures. */
  upstreamWaitSec: number;
  /**
   * How plan-mode runs are confined so agy cannot write inside their roots.
   * `auto` / `workspace` applies workspace-scoped confinement where supported
   * and watches elsewhere; `require` refuses unconfined read-only runs;
   * `strict` denies all writes outside PTY/null devices, agy state, temp, and
   * explicit `writable_dirs` (and refuses if unavailable); `off` only watches.
   */
  readOnlyEnforcement: "auto" | "strict" | "workspace" | "require" | "off";
  /** Default confinement for `write: true` runs (`AGY_WRITE_CONFINEMENT`). */
  writeConfinement: "off" | "workspace" | "require";
  /** Default opt-in Seatbelt capability profiles for confined write runs (`AGY_WRITE_PROFILES`). */
  writeProfiles: WriteProfile[];
  /**
   * How concurrent `write: true` runs serialize (`AGY_WRITE_LOCK`, defaults to `"overlap"`).
   * `"overlap"` locks only effective writable paths under enforced confinement (expanding to
   * the git toplevel otherwise); `"repo"` always expands to the git toplevel; `"off"` disables locking.
   */
  writeLock: WriteLockMode;
  /** Snapshot pre-run file backups automatically for write runs (`AGY_WRITE_BACKUP`). */
  writeBackup: boolean;
  /** Prepend explicit brief-precedence authority directive over AGENTS.md/global rules. */
  briefPrecedence: boolean;
  /** Optional directory for persisted run records (`AGY_RUN_STORE_DIR`). */
  runStoreDir: string | undefined;
  /** Hours to retain finished run records on disk (`AGY_RUN_RETENTION_HOURS`). */
  runRetentionHours: number;
  /**
   * Whether the server checks npm in the background after startup and reports
   * available releases in `agy_status` / stderr / once-per-session header.
   */
  updateCheck: "notify" | "off";
  /**
   * Minimum release age in hours before an update is surfaced or installed by
   * default (supply-chain hijack cooldown). `0` disables the age gate.
   */
  updateCooldownHours: number;
  /**
   * Persistent local daemon mode (`AGY_DAEMON`): `"auto"` (default, attaches or
   * spawns daemon and falls back cleanly to in-process mode on IPC error),
   * `"on"` (require daemon; fail loudly if unavailable), or `"off"` (direct
   * in-process stdio server).
   */
  daemon: DaemonMode;
  /**
   * Seconds the persistent local daemon stays alive with 0 clients and 0 active
   * or queued runs before exiting cleanly (`AGY_DAEMON_IDLE_SEC`, default 1800;
   * `0` disables idle auto-shutdown).
   */
  daemonIdleSec: number;
}

/**
 * A setting was present but unusable.
 *
 * Every parser below throws this rather than falling back. A silent fallback is
 * how `AGY_SKIP_PERMISSIONS=0` used to mean "skip permissions": the operator
 * spelled a hardening setting a way the parser did not accept, and the server
 * started anyway with the setting they were trying to turn off. A typo in a
 * security control has to stop the process, not pick a default for it.
 */
export class ConfigError extends Error {
  constructor(
    readonly variable: string,
    readonly value: string,
    expected: string,
  ) {
    super(`${variable}="${value}" is not valid. Expected ${expected}.`);
    this.name = "ConfigError";
  }
}

/** Unset and empty both mean "not configured"; everything else must parse. */
function unset(raw: string | undefined): boolean {
  return raw === undefined || raw === "";
}

/**
 * The longest runtime any timer here may be given. Node clamps a delay above
 * 2^31-1 ms (about 24.8 days) to 1 ms, so an over-large timeout did not mean
 * "effectively forever": it killed every run the instant it started.
 */
export const MAX_DURATION_SEC = 7 * 24 * 3600;

/** Plain decimal digits only: `Number()` also accepts "1e3", "0x10" and " 5 ". */
const DECIMAL = /^[0-9]+$/;

function positiveInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (unset(raw)) return fallback;
  const n = DECIMAL.test(raw as string) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ConfigError(name, raw as string, "a positive integer");
  }
  if (n > max)
    throw new ConfigError(name, raw as string, `a positive integer no larger than ${max}`);
  return n;
}

/** A duration in seconds that every timer in the bridge can actually honour. */
function durationSec(name: string, raw: string | undefined, fallback: number): number {
  return positiveInt(name, raw, fallback, MAX_DURATION_SEC);
}

function optionalPositiveInt(
  name: string,
  raw: string | undefined,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (unset(raw)) return undefined;
  return positiveInt(name, raw, 0, max);
}

function nonNegativeInt(
  name: string,
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (unset(raw)) return fallback;
  const n = DECIMAL.test(raw as string) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new ConfigError(name, raw as string, "a non-negative integer");
  }
  if (n > max) {
    throw new ConfigError(name, raw as string, `a non-negative integer no larger than ${max}`);
  }
  return n;
}

const TRUE = new Set(["true", "1", "yes", "on"]);
const FALSE = new Set(["false", "0", "no", "off"]);

function bool(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (unset(raw)) return fallback;
  const v = (raw as string).trim().toLowerCase();
  if (TRUE.has(v)) return true;
  if (FALSE.has(v)) return false;
  throw new ConfigError(name, raw as string, "one of true/false/1/0/yes/no/on/off");
}

/** Enum settings are read the way booleans are: trimmed and case-insensitive. */
function oneOf<T extends string>(name: string, raw: string, allowed: readonly T[]): T {
  const v = raw.trim().toLowerCase();
  const hit = allowed.find((a) => a === v);
  if (hit === undefined) throw new ConfigError(name, raw, `one of ${allowed.join("/")}`);
  return hit;
}

function effort(raw: string | undefined): Effort | undefined {
  if (unset(raw)) return undefined;
  return oneOf("AGY_EFFORT", raw as string, EFFORTS);
}

function optionalFlagValue(name: string, raw: string | undefined): string | undefined {
  if (unset(raw)) return undefined;
  const v = (raw as string).trim();
  if (!v) return undefined;
  if (v.includes("\0") || v.startsWith("-")) {
    throw new ConfigError(
      name,
      raw as string,
      "a non-empty value that does not start with '-' or contain NUL",
    );
  }
  return v;
}

function requiredFlagValue(name: string, raw: string): string {
  const v = optionalFlagValue(name, raw);
  if (!v) {
    throw new ConfigError(
      name,
      raw,
      "a non-empty value that does not start with '-' or contain NUL",
    );
  }
  return v;
}

/**
 * Roots are separated by the platform path delimiter (":" on POSIX, ";" on
 * Windows, where ":" is part of every absolute path), or by commas.
 */
export function parseRoots(raw: string | undefined, delimiter: string = path.delimiter): string[] {
  if (!raw) return [];
  return raw
    .split(new RegExp(`[${delimiter},]`))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function readOnlyEnforcement(
  raw: string | undefined,
): "auto" | "strict" | "workspace" | "require" | "off" {
  if (unset(raw)) return "auto";
  return oneOf(
    "AGY_READ_ONLY_ENFORCEMENT",
    raw as string,
    ["auto", "strict", "workspace", "require", "off"] as const,
  );
}

function writeConfinement(raw: string | undefined): "off" | "workspace" | "require" {
  if (unset(raw)) return "off";
  return oneOf("AGY_WRITE_CONFINEMENT", raw as string, ["off", "workspace", "require"] as const);
}

function optionalPositiveFloat(
  key: string,
  raw: string | undefined,
  max = 1000,
): number | undefined {
  if (unset(raw)) return undefined;
  const trimmed = (raw as string).trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
    throw new ConfigError(key, raw as string, `a positive number between 0 and ${max}`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0 || n > max) {
    throw new ConfigError(key, raw as string, `a positive number between 0 and ${max}`);
  }
  return n;
}

function parseWriteProfiles(raw: string | undefined): WriteProfile[] {
  if (unset(raw)) return [];
  const out: WriteProfile[] = [];
  for (const part of (raw as string).split(",")) {
    const v = part.trim().toLowerCase();
    if (!v) continue;
    if (!isWriteProfile(v)) {
      throw new ConfigError(
        "AGY_WRITE_PROFILES",
        raw as string,
        `comma-separated list of ${WRITE_PROFILES.join(", ")}`,
      );
    }
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

function writeLock(raw: string | undefined): WriteLockMode {
  if (unset(raw)) return "overlap";
  return oneOf("AGY_WRITE_LOCK", raw as string, ["overlap", "repo", "off"] as const);
}

function onFailure(raw: string | undefined): "strict" | "fallback" {
  if (unset(raw)) return "fallback";
  return oneOf("AGY_ON_FAILURE", raw as string, ["strict", "fallback"] as const);
}

function updateCheck(raw: string | undefined): "notify" | "off" {
  if (unset(raw)) return "notify";
  return oneOf("AGY_UPDATE_CHECK", raw as string, ["notify", "off"] as const);
}

function daemonMode(raw: string | undefined): DaemonMode {
  if (unset(raw)) return "auto";
  return oneOf("AGY_DAEMON", raw as string, ["auto", "on", "off"] as const);
}

/** Longest release-age cooldown accepted (7 days in hours). */
export const MAX_UPDATE_COOLDOWN_HOURS = 168;

/** Generic strict per-tool env loader (`PREFIX_<TOOL>`). */
function loadPerTool<T>(
  env: Record<string, string | undefined>,
  prefix: string,
  parseVal: (key: string, raw: string) => T,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, raw] of Object.entries(env)) {
    if (!key.startsWith(prefix)) continue;
    const tool = key.slice(prefix.length).toLowerCase();
    if (!tool || unset(raw)) continue;
    if (!TOOLS_BY_NAME.has(tool)) {
      throw new ConfigError(
        key,
        raw as string,
        `${prefix}<TOOL> for a tool this server has (${[...TOOLS_BY_NAME.keys()].join(", ")})`,
      );
    }
    out[tool] = parseVal(key, raw as string);
  }
  return out;
}

/** How long one tool's run may take. The whole precedence rule lives here. */
export function timeoutFor(cfg: Config, toolName: string, overrideSec?: number): number {
  return overrideSec ?? cfg.perToolTimeouts[toolName] ?? cfg.defaultTimeoutSec;
}

/**
 * The depth this server is running at, read from the env agy's parent set.
 *
 * Unset means top level. Anything else must parse: reading garbage as zero
 * switched the recursion guard off, which is the one direction it must not fail.
 */
export function delegationDepth(env: Record<string, string | undefined> = process.env): number {
  return nonNegativeInt("AGY_DELEGATION_DEPTH", env.AGY_DELEGATION_DEPTH, 0);
}

export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  delegationDepth(env);
  return {
    agyPath: env.AGY_PATH || "agy",
    defaultTimeoutSec: durationSec(
      "AGY_TIMEOUT",
      env.AGY_TIMEOUT,
      durationSec("AGY_MAX_RUNTIME", env.AGY_MAX_RUNTIME, 3600),
    ),
    perToolTimeouts: loadPerTool(env, "AGY_TIMEOUT_", (k, v) => durationSec(k, v, 0)),
    perToolEfforts: loadPerTool(env, "AGY_EFFORT_", (k, v) => oneOf(k, v, EFFORTS)),
    perToolModels: loadPerTool(env, "AGY_MODEL_", requiredFlagValue),
    reviewerModel: optionalFlagValue("AGY_REVIEWER_MODEL", env.AGY_REVIEWER_MODEL),
    maxOutputChars: positiveInt("AGY_MAX_OUTPUT_CHARS", env.AGY_MAX_OUTPUT_CHARS, 50_000),
    defaultModel: optionalFlagValue("AGY_DEFAULT_MODEL", env.AGY_DEFAULT_MODEL),
    defaultEffort: effort(env.AGY_EFFORT),
    defaultAgent: optionalFlagValue("AGY_AGENT", env.AGY_AGENT),
    defaultProject: optionalFlagValue("AGY_PROJECT", env.AGY_PROJECT),
    remoteAgent: bool("AGY_REMOTE_AGENT", env.AGY_REMOTE_AGENT, false),
    settings: optionalFlagValue("AGY_SETTINGS", env.AGY_SETTINGS),
    askModel: bool("AGY_ASK_MODEL", env.AGY_ASK_MODEL, false),
    skipPermissions: bool("AGY_SKIP_PERMISSIONS", env.AGY_SKIP_PERMISSIONS, true),
    sandbox: bool("AGY_SANDBOX", env.AGY_SANDBOX, false),
    readOnlySandbox: bool("AGY_READ_ONLY_SANDBOX", env.AGY_READ_ONLY_SANDBOX, false),
    onFailure: onFailure(env.AGY_ON_FAILURE),
    maxConcurrency: positiveInt("AGY_MAX_CONCURRENCY", env.AGY_MAX_CONCURRENCY, 4),
    maxWriteConcurrency: optionalPositiveInt(
      "AGY_MAX_WRITE_CONCURRENCY",
      env.AGY_MAX_WRITE_CONCURRENCY,
    ),
    maxQueueDepth: optionalPositiveInt("AGY_MAX_QUEUE_DEPTH", env.AGY_MAX_QUEUE_DEPTH),
    priorityAgingSec: nonNegativeInt(
      "AGY_PRIORITY_AGING_SEC",
      env.AGY_PRIORITY_AGING_SEC,
      600,
      MAX_DURATION_SEC,
    ),
    maxQueueWaitSec: optionalPositiveInt(
      "AGY_MAX_QUEUE_WAIT_SEC",
      env.AGY_MAX_QUEUE_WAIT_SEC,
      MAX_DURATION_SEC,
    ),
    maxHostLoad: optionalPositiveFloat("AGY_MAX_HOST_LOAD", env.AGY_MAX_HOST_LOAD),
    budgetTokens: optionalPositiveInt("AGY_BUDGET_TOKENS", env.AGY_BUDGET_TOKENS),
    maxTokensPerRun: optionalPositiveInt("AGY_MAX_TOKENS_PER_RUN", env.AGY_MAX_TOKENS_PER_RUN),
    maxCacheReadTokensPerRun: optionalPositiveInt(
      "AGY_MAX_CACHE_READ_TOKENS_PER_RUN",
      env.AGY_MAX_CACHE_READ_TOKENS_PER_RUN,
    ),
    allowedRoots: parseRoots(env.AGY_ALLOWED_ROOTS),
    redact: bool("AGY_REDACT", env.AGY_REDACT, true),
    maxDelegationDepth: positiveInt("AGY_MAX_DELEGATION_DEPTH", env.AGY_MAX_DELEGATION_DEPTH, 1),
    warmSessions: bool("AGY_WARM_SESSIONS", env.AGY_WARM_SESSIONS, true),
    warmMax: positiveInt("AGY_WARM_MAX", env.AGY_WARM_MAX, 4),
    warmIdleSec: durationSec("AGY_WARM_IDLE_SEC", env.AGY_WARM_IDLE_SEC, 300),
    authStallSec: durationSec("AGY_AUTH_STALL_SEC", env.AGY_AUTH_STALL_SEC, 60),
    quotaStallSec: durationSec("AGY_QUOTA_STALL_SEC", env.AGY_QUOTA_STALL_SEC, 180),
    idleStallSec: optionalPositiveInt(
      "AGY_IDLE_STALL_SEC",
      env.AGY_IDLE_STALL_SEC,
      MAX_DURATION_SEC,
    ),
    wrapUpSec: nonNegativeInt("AGY_WRAP_UP_SEC", env.AGY_WRAP_UP_SEC, 0, 600),
    upstreamWaitSec: durationSec("AGY_UPSTREAM_WAIT_SEC", env.AGY_UPSTREAM_WAIT_SEC, 600),
    readOnlyEnforcement: readOnlyEnforcement(env.AGY_READ_ONLY_ENFORCEMENT),
    writeConfinement: writeConfinement(env.AGY_WRITE_CONFINEMENT),
    writeProfiles: parseWriteProfiles(env.AGY_WRITE_PROFILES),
    writeLock: writeLock(env.AGY_WRITE_LOCK),
    writeBackup: bool("AGY_WRITE_BACKUP", env.AGY_WRITE_BACKUP, false),
    briefPrecedence: bool("AGY_BRIEF_PRECEDENCE", env.AGY_BRIEF_PRECEDENCE, false),
    runStoreDir: optionalFlagValue("AGY_RUN_STORE_DIR", env.AGY_RUN_STORE_DIR),
    runRetentionHours: positiveInt(
      "AGY_RUN_RETENTION_HOURS",
      env.AGY_RUN_RETENTION_HOURS,
      168,
      8760,
    ),
    updateCheck: updateCheck(env.AGY_UPDATE_CHECK),
    updateCooldownHours: nonNegativeInt(
      "AGY_UPDATE_COOLDOWN_HOURS",
      env.AGY_UPDATE_COOLDOWN_HOURS,
      24,
      MAX_UPDATE_COOLDOWN_HOURS,
    ),
    daemon: daemonMode(env.AGY_DAEMON),
    daemonIdleSec: nonNegativeInt(
      "AGY_DAEMON_IDLE_SEC",
      env.AGY_DAEMON_IDLE_SEC,
      1800,
      MAX_DURATION_SEC,
    ),
  };
}
