// Types for the mod's pure task store (hooks/store.js), for the repo's Vitest suites.
import type { ParsedHeader } from "./parser.js";

export type TaskState =
  | "starting"
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "interrupted"
  | "not_started"
  | "unknown";

export declare function actualModelOf(
  run: ParsedHeader | Record<string, unknown>,
): string | undefined;

export type CallOutcome = "running" | "answered" | "dispatched" | "error" | "denied";

export interface Task {
  id: string;
  runId?: string;
  toolUseId?: string;
  cwd?: string;
  tool: string;
  label: string | null;
  /** Short name the caller gave the run at dispatch, when it sent one. */
  title: string | null;
  /** The captured prompt the caller sent, kept for Details. */
  prompt: string | null;
  promptTruncated?: boolean;
  model?: string;
  actualModel?: string;
  requestedModel?: string;
  /** The bridge reported earlier attempts for this run. */
  failedOver?: boolean;
  resumed?: boolean;
  requestedSession?: string;
  warning?: string;
  effort?: string;
  state: TaskState;
  write: boolean;
  startedAt?: number;
  updatedAt?: number;
  finishedAt?: number;
  durationMs?: number;
  stepIndex?: number;
  stepType?: string;
  preview?: string;
  tokens?: number;
  tokensKnown: boolean;
  fanout?: {
    done: number;
    total: number;
    kind?: "answered" | "settled";
    legs?: { label: string; status: string; model?: string; stepIndex?: number; error?: string }[];
  };
  sessionId?: string;
  error?: string;
  finishedReason?: string;
  deniedActions?: number;
  callOutcome: CallOutcome | null;
  source: "live" | "recent" | "call" | "inflight";
}

export interface Tasks {
  active: Task[];
  finished: Task[];
  refused: Task[];
  byId: Map<string, Task>;
}

export interface Summary {
  running: number;
  queued: number;
  starting: number;
  active: number;
  newest: Task | null;
}

export interface Freshness {
  word: string;
  color: string;
  age?: number;
}

export declare const TERMINAL_STATES: Set<string>;
export declare const ACTIVE_STATES: Set<string>;
export declare const PROBLEM_STATES: Set<string>;
export declare function attentionOf(tasks: Tasks, since: number | null | undefined): Task[];
export declare function attentionRuns(tasks: Tasks): Task[];
export declare function needsAttention(task: Task | null | undefined): boolean;
export declare const STATE_LOOK: Record<
  string,
  { word: string; short: string; mark: string; color: string }
>;
export declare function lookOf(state: string): {
  word: string;
  short: string;
  mark: string;
  color: string;
};
export declare function normalizeRunState(state: string): TaskState;
export declare function buildTasks(input: {
  snapshot: Record<string, unknown> | null;
  snapshotAt?: number;
  activeCalls: Record<string, Record<string, unknown>>;
  completedCalls: Record<string, Record<string, unknown>>;
}): Tasks;
export declare function resolveSelection(tasks: Tasks, selectedId: string | null): Task | null;
export declare function elapsedOf(task: Task | null, now: number): number | undefined;
export declare function summarize(tasks: Tasks): Summary;
export declare function summaryText(summary: Summary): string | null;
export declare function foldEvents(
  prev: Record<string, Array<{ at: number; step: number; stepType: string; text: string }>>,
  snapshot: Record<string, unknown>,
): Record<string, Array<{ at: number; step: number; stepType: string; text: string }>>;
export declare function freshnessOf(
  fresh: {
    status?: string;
    lastSuccessAt?: number | null;
    lastAttemptAt?: number | null;
    error?: string | null;
  },
  now: number,
  staleAfterMs: number,
): Freshness;
export declare function stampMissingDispatchedCalls(
  completedCalls: Record<string, Record<string, unknown>> | null | undefined,
  snapshot: Record<string, unknown> | null | undefined,
  snapshotAt: number | undefined,
): Record<string, Record<string, unknown>> | null;
export declare function callOutcomeOf(input: {
  header: ParsedHeader | null | undefined;
  isError: boolean;
  threw: boolean;
  denied: boolean;
}): { outcome: "answered" | "dispatched" | "error" | "denied"; runId?: string; runState?: string };
