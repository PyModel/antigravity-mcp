import type { ChildProcess } from "node:child_process";

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  etime: string;
  command: string;
}

export interface ProcessTreeSnapshot {
  descendants: ProcessEntry[];
  selfPgid: number | null;
}

export interface ParsedRunnerArgs {
  timeoutMs: number;
  graceMs: number;
  command: string | null;
  args: string[];
}

export interface WatchdogResult {
  exitCode: number;
  timedOut: boolean;
  signal: NodeJS.Signals | null;
  diagnostics: string;
}

export function parseRunnerArgs(argv: readonly string[]): ParsedRunnerArgs;
export function parseProcessTable(output: string): ProcessEntry[];
export function collectDescendants(table: readonly ProcessEntry[], rootPid: number): ProcessEntry[];
type PsResult = { status: number | null; stdout?: string; error?: { code?: string } };

export function findTaggedPids(
  runToken: string,
  deps?: {
    platform?: NodeJS.Platform;
    selfPid?: number;
    readProcDir?: () => string[];
    readProcEnviron?: (pid: number) => string;
    runPsEnv?: () => PsResult;
    onStderr?: (message: string) => void;
  },
): number[];
export function snapshotProcessTree(
  rootPid: number,
  deps?: {
    platform?: NodeJS.Platform;
    selfPid?: number;
    runToken?: string;
    priorDescendants?: readonly ProcessEntry[];
    runPs?: () => PsResult;
    readProcDir?: () => string[];
    readProcEnviron?: (pid: number) => string;
    runPsEnv?: () => PsResult;
    onStderr?: (message: string) => void;
  },
): ProcessTreeSnapshot;
export function signalProcessTree(
  child: Pick<ChildProcess, "pid" | "exitCode" | "signalCode" | "kill">,
  snapshot: ProcessTreeSnapshot,
  signal: NodeJS.Signals,
  deps?: {
    platform?: NodeJS.Platform;
    selfPid?: number;
    killPid?: (pid: number, sig: NodeJS.Signals) => void;
    killGroup?: (pid: number, sig: NodeJS.Signals) => void;
    runTaskkill?: (file: string, args: string[]) => number | null;
    env?: Record<string, string | undefined>;
    isAlive?: (pid: number) => boolean;
  },
): void;
export function runWithWatchdog(options: {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  graceMs?: number;
  onStdout?: (chunk: Buffer | string) => void;
  onStderr?: (chunk: Buffer | string) => void;
}): Promise<WatchdogResult>;
