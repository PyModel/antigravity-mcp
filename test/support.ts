import type { AccountQuota } from "../src/account-quota.js";
import { type ChildProcess, execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { signalAgyProcess } from "../src/agy-process.js";
import type { Capabilities } from "../src/capabilities.js";
import { WANTED_FLAGS } from "../src/capabilities.js";
import type { CheckpointStore } from "../src/checkpoint.js";
import type { Config } from "../src/config.js";
import type { Confinement } from "../src/confine.js";
import { Delegator } from "../src/delegation.js";
import type { FaultLog } from "../src/fault-log.js";
import { ModelRegistry } from "../src/models.js";
import { CooldownRegistry, MemoryCooldownStore } from "../src/quota.js";
import type { RunStore, SeatbeltDenial } from "../src/run-store.js";
import type { AgyProcess, RunTiming, SpawnAgy } from "../src/runner.js";
import type { SpawnSession } from "../src/warm.js";
import { TOOLS, type ToolDef } from "../src/tools.js";

export { LOG_429 } from "./fixtures.js";

export const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

/**
 * Runs `git` in a disposable test fixture with host config, hooks, signing, and
 * detached auto-maintenance disabled. Without `maintenance.auto=false`,
 * `git commit` spawns a detached `git maintenance run --auto --quiet --detach`
 * child that creates and asynchronously unlinks `.git/objects/maintenance.lock`
 * after `git commit` exits, racing subsequent `cpSync` / tree snapshots / `rmSync`.
 */
export function fixtureGit(
  cwd: string,
  args: readonly string[],
  env?: Record<string, string | undefined>,
): string {
  return execFileSync(
    "git",
    ["-c", "maintenance.auto=false", "-c", "gc.auto=0", "-c", "commit.gpgsign=false", ...args],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
      windowsHide: true,
      env: {
        ...process.env,
        ...env,
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    },
  );
}

/** Reaps a detached test child and its entire process tree on teardown/timeout. */
export function stopChildTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  signalAgyProcess(child, "SIGKILL");
}

const supportRequire = createRequire(import.meta.url);

/**
 * Lints a commit message against the repo's real `@commitlint/cli` config
 * without blocking the Vitest worker event loop.
 */
export function lintCommitWithCli(message: string, cwd: string, timeoutMs = 15_000): Promise<void> {
  const commitlintBin = supportRequire.resolve("@commitlint/cli/cli.js");
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [commitlintBin],
      { cwd, encoding: "utf8", timeout: timeoutMs, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) {
          resolve();
          return;
        }
        const detail = [stdout, stderr].filter(Boolean).join("\n").trim();
        reject(detail ? new Error(`${err.message}\n${detail}`) : err);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(message);
  });
}

/** An agy that understands every flag this bridge knows how to send. */
export const fullCaps: Capabilities = {
  version: "1.2.0",
  flags: new Set(WANTED_FLAGS),
  has: (f) => (WANTED_FLAGS as readonly string[]).includes(f),
  missing: [],
};

/** An older agy: only the flags that predate --output-format. */
export const oldCaps: Capabilities = (() => {
  const flags = new Set(["--print-timeout", "--log-file", "--add-dir", "--conversation"]);
  return {
    version: "1.0.0",
    flags,
    has: (f: string) => flags.has(f),
    missing: WANTED_FLAGS.filter((f) => !flags.has(f)),
  };
})();

export interface EnvelopeOptions {
  response?: string;
  status?: string;
  error?: string;
  conversationId?: string;
  denied?: { action: string; display_name: string }[];
  structuredOutput?: unknown;
  numTurns?: number;
  totalTokens?: number;
}

/** The JSON line agy prints under --output-format json. */
export function envelopeJson(opts: EnvelopeOptions = {}): string {
  return `${JSON.stringify({
    conversation_id: opts.conversationId ?? "sess-1",
    status: opts.status ?? "SUCCESS",
    response: opts.response ?? "",
    ...(opts.error ? { error: opts.error } : {}),
    duration_seconds: 1,
    num_turns: opts.numTurns ?? 1,
    usage: {
      input_tokens: opts.totalTokens === 0 ? 0 : 10,
      output_tokens: opts.totalTokens === 0 ? 0 : 5,
      thinking_tokens: opts.totalTokens === 0 ? 0 : 2,
      cache_read_tokens: opts.totalTokens === 0 ? 0 : 7,
      total_tokens: opts.totalTokens ?? 15,
    },
    ...(opts.denied ? { denied_actions: opts.denied } : {}),
    ...(opts.structuredOutput !== undefined ? { structured_output: opts.structuredOutput } : {}),
  })}\n`;
}

export interface FakeAgyOptions {
  /** Wrapped into a JSON envelope, the way agy answers under --output-format json. */
  answer?: string;
  /** Full control over the envelope agy prints. */
  envelope?: EnvelopeOptions;
  /** Raw stdout, bypassing the envelope entirely (text mode, or a crash). */
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  spawnError?: NodeJS.ErrnoException;
  /** Never exits on its own. Ignores SIGTERM and exits on SIGKILL. */
  neverExit?: boolean;
  /** Exit only once this settles, so a test can hold a run open deterministically. */
  hold?: Promise<unknown>;
  /** Written to the --log-file path in argv before the run starts, exactly as agy would. */
  log?: string;
}

/** Choose behaviour per run from the argv the runner passes in. */
export type FakeAgyPlan = (args: string[]) => FakeAgyOptions;

export interface FakeAgy {
  spawn: SpawnAgy;
  /** argv of every run, in order. */
  runs: string[][];
  /** The executable of every run: agy, or the sandbox wrapping it. */
  files: string[];
  /** The env each run was given, in order. */
  envs: (Record<string, string> | undefined)[];
  kills: string[];
  modelOf(run: string[]): string | undefined;
}

/** The value agy was passed for `flag`, e.g. `valueOf(run, "--model")`. */
export function valueOf(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
}

/** Every value agy was passed for a repeatable flag, e.g. `--add-dir`. */
export function valuesOf(args: string[], flag: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === flag && args[i + 1] !== undefined) out.push(args[i + 1]!);
  });
  return out;
}

function stdoutFor(opts: FakeAgyOptions): string {
  if (opts.stdout !== undefined) return opts.stdout;
  if (opts.envelope) return envelopeJson(opts.envelope);
  if (opts.answer !== undefined) return envelopeJson({ response: opts.answer });
  return envelopeJson({ response: "" });
}

/**
 * A stand-in for the agy CLI. It only knows what the real one does: it reads its
 * argv, may write to its log file, prints to stdout, and exits.
 */
export function fakeAgy(plan: FakeAgyOptions | FakeAgyPlan = {}): FakeAgy {
  const runs: string[][] = [];
  const files: string[] = [];
  const envs: (Record<string, string> | undefined)[] = [];
  const kills: string[] = [];

  const spawn: SpawnAgy = (file, args, spawnOpts) => {
    files.push(file);
    runs.push(args);
    envs.push(spawnOpts.env);
    const opts = typeof plan === "function" ? plan(args) : plan;

    const logPath = valueOf(args, "--log-file");
    if (opts.log && logPath) writeFileSync(logPath, opts.log);

    let killed: (() => void) | undefined;
    const process: AgyProcess = {
      stdout: () => stdoutFor(opts),
      stderr: () => opts.stderr ?? "",
      wait: async () => {
        if (opts.neverExit)
          return new Promise<{ code: null }>((resolve) => {
            killed = () => resolve({ code: null });
          });
        if (opts.hold) await opts.hold;
        return { code: opts.exitCode ?? 0, error: opts.spawnError };
      },
      kill: (signal) => {
        kills.push(signal);
        if (signal === "SIGKILL") killed?.();
      },
    };
    return process;
  };

  return { spawn, runs, files, envs, kills, modelOf: (run) => valueOf(run, "--model") };
}

/** Timing that keeps runner tests in the tens of milliseconds. */
export const FAST_TIMING = {
  pollMs: 5,
  graceMs: 20,
  killGraceMs: 5,
  retryDelayMs: 0,
  upstreamHoldMs: 0,
};

/** Baseline config for tests; override per case with `{ ...testConfig, ... }`. */
export const testConfig: Config = {
  agyPath: "agy",
  defaultTimeoutSec: 3600,
  perToolTimeouts: {},
  perToolEfforts: {},
  perToolModels: {},
  reviewerModel: undefined,
  maxOutputChars: 50_000,
  defaultModel: undefined,
  defaultEffort: undefined,
  defaultAgent: undefined,
  defaultProject: undefined,
  remoteAgent: false,
  settings: undefined,
  askModel: false,
  skipPermissions: true,
  sandbox: false,
  readOnlySandbox: false,
  onFailure: "fallback",
  maxConcurrency: 4,
  maxWriteConcurrency: undefined,
  maxQueueDepth: undefined,
  priorityAgingSec: 600,
  maxQueueWaitSec: undefined,
  maxHostLoad: undefined,
  budgetTokens: undefined,
  maxTokensPerRun: undefined,
  maxCacheReadTokensPerRun: undefined,
  allowedRoots: [],
  redact: true,
  maxDelegationDepth: 1,
  warmSessions: false,
  warmMax: 4,
  warmIdleSec: 300,
  authStallSec: 60,
  quotaStallSec: 180,
  idleStallSec: undefined,
  wrapUpSec: 0,
  upstreamWaitSec: 600,
  readOnlyEnforcement: "auto",
  writeConfinement: "off",
  writeProfiles: [],
  writeLock: "overlap",
  writeBackup: false,
  briefPrecedence: false,
  runStoreDir: undefined,
  runRetentionHours: 168,
  updateCheck: "off",
  updateCooldownHours: 24,
  daemon: "auto",
  daemonIdleSec: 1800,
};

/** The model listing tests resolve chains against, in agy's real tab-separated shape. */
export const LISTING =
  "Fetching available models...\n" +
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)\n" +
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)\n" +
  "gemini-3.7-flash-high\tGemini 3.7 Flash (High)\n" +
  "gemini-3.7-flash-medium\tGemini 3.7 Flash (Medium)\n" +
  "gemini-3.1-pro-high\tGemini 3.1 Pro (High)\n" +
  "gemini-3.1-pro-low\tGemini 3.1 Pro (Low)\n" +
  "claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)\n";

/** The tool definition under test, by name. */
export const toolNamed = (name: string): ToolDef => TOOLS.find((t) => t.name === name)!;

export interface DelegatorOptions {
  snapshot?: (
    cwd: string,
    opts?: { excludeDirs?: string[] },
  ) => Promise<{ method: "git" | "scan" | "none"; digest?: string }>;
  /** The fake agy to run; omit for a delegator that never spawns successfully. */
  spawn?: SpawnAgy;
  cfg?: Partial<Config>;
  caps?: Capabilities;
  /** Raw contents of the sessions cache file. */
  /** Stands in for `agy models`; throw from here to test a degraded resolution. */
  listing?: () => Promise<string>;
  cooldowns?: CooldownRegistry;
  /** Resident-session processes, for the warm-session path. */
  spawnSession?: SpawnSession;
  /** The environment the delegator reads AGY_DELEGATION_DEPTH from. */
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** The run store the delegator's runs persist to (default: in memory). */
  runStore?: RunStore;
  /** Optional checkpoint store override for AG-22 tests. */
  checkpointStore?: CheckpointStore;
  confinement?: Confinement;
  timing?: RunTiming;
  /** Stands in for `agy usage --json`. */
  accountQuota?: () => Promise<AccountQuota>;
  /** Diagnostics fault log. */
  faultLog?: FaultLog;
  /** Capability re-probe override. */
  reprobeCapabilities?: () => Promise<Capabilities>;
  /** Seatbelt denial query override. */
  querySeatbeltDenials?: (tag: string, startedAtMs: number) => Promise<SeatbeltDenial[]>;
  /** Host 1-minute load average override for AGY_MAX_HOST_LOAD tests. */
  readLoadAvg?: () => number;
  /** Pre-admission gate poll interval override for tests. */
  gatePollMs?: number;
}

/** A Delegator wired to fakes, plus the config it was built with. */
export function makeDelegator(opts: DelegatorOptions = {}): { cfg: Config; delegator: Delegator } {
  const cfg: Config = { ...testConfig, ...opts.cfg };
  const delegator = new Delegator(
    cfg,
    new ModelRegistry(opts.listing ?? (async () => LISTING)),
    opts.caps ?? fullCaps,
    {
      spawn: opts.spawn,
      spawnSession: opts.spawnSession,
      ...(opts.confinement ? { confinement: opts.confinement } : {}),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.runStore ? { runStore: opts.runStore } : {}),
      ...(opts.checkpointStore ? { checkpointStore: opts.checkpointStore } : {}),
      ...(opts.accountQuota ? { accountQuota: opts.accountQuota } : {}),
      ...(opts.faultLog ? { faultLog: opts.faultLog } : {}),
      ...(opts.reprobeCapabilities ? { reprobeCapabilities: opts.reprobeCapabilities } : {}),
      ...(opts.querySeatbeltDenials ? { querySeatbeltDenials: opts.querySeatbeltDenials } : {}),
      ...(opts.readLoadAvg ? { readLoadAvg: opts.readLoadAvg } : {}),
      ...(opts.gatePollMs !== undefined ? { gatePollMs: opts.gatePollMs } : {}),
      listAgents: async () => [],
      timing: { ...FAST_TIMING, ...opts.timing },
      cooldowns: opts.cooldowns ?? new CooldownRegistry(new MemoryCooldownStore(), opts.now),
      // No real filesystem in unit tests: the read-only-violation watcher has
      // its own tests with an explicit stub.
      snapshot: opts.snapshot ?? (async () => ({ method: "scan" as const, digest: "clean" })),
    },
    opts.env ?? {},
  );
  return { cfg, delegator };
}

/**
 * Waits for the pid that another process writes to `file`. The file exists a moment before
 * its content does, and `Number("")` is 0.
 */
export async function readPid(file: string, timeoutMs = 5_000): Promise<number> {
  for (const deadline = Date.now() + timeoutMs; ;) {
    const pid = existsSync(file) ? Number(readFileSync(file, "utf8")) : 0;
    if (Number.isInteger(pid) && pid > 1) return pid;
    if (Date.now() > deadline) throw new Error(`no pid in ${file} after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Ends a process, or with `group` a process group, that a test may have left. Pid 0 stands
 * for the caller's own group: a SIGKILL to it ends the whole test run without a message.
 */
export function killLeftover(pid: number | undefined, opts: { group?: boolean } = {}): void {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(opts.group ? -pid : pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}
