import { randomBytes } from "node:crypto";
import { z } from "zod";
import { redact, redactDeep } from "./egress.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import type { FanoutLegResult } from "./delegation-fanout.js";
import { addUsage } from "./steering.js";
import type { Delegation, ReadOnlyState } from "./delegation-types.js";
import { recordUsageKnown, type RunRecord } from "./run-store.js";

const MAX_RECENT_RUNS = 50;
const MAX_PREVIEW_CHARS = 200;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Strips ANSI escapes and ASCII control characters so terminal UI stays clean. */
export function sanitizeUiText(text: string): string {
  return text
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_RE, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Redacts the full text *before* taking the latest non-empty line and clipping
 * at the end. Prevents credentials straddling boundaries from leaking and keeps
 * previews readable without cutting mid-word at the start.
 */
export function scrubPreview(
  text: string,
  redactEnabled: boolean,
  maxChars = MAX_PREVIEW_CHARS,
): string {
  const scrubbed = redactEnabled ? redact(text).text : text;
  const lines = scrubbed
    .split(/\r?\n/)
    .map((line) => sanitizeUiText(line))
    .filter(Boolean);
  const clean = lines.length > 0 ? lines[lines.length - 1]! : sanitizeUiText(scrubbed);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 3)}...`;
}

export interface StartRunInput {
  /** Optional externally assigned runId (e.g. from persistent RunManager). */
  runId?: string;
  tool: string;
  model?: string;
  effort?: string;
  mode: "plan" | "accept-edits";
  readOnly?: ReadOnlyState;
  warm?: boolean;
  conversationId?: string;
  /** The caller's reference for the call that started this run. */
  clientRef?: string | undefined;
  /** The caller's short name for this run, shown by monitors. */
  title?: string | undefined;
  fanoutLegs?: { label: string; model?: string }[];
}

export interface UpdateRunPatch {
  model?: string;
  effort?: string;
  warm?: boolean;
  state?: LiveRunState;
  stepIndex?: number;
  stepType?: string;
  tokens?: number;
  usage?: AgyUsage;
  /** Full accumulated text or step excerpt — redacted before clipping. */
  rawText?: string;
  conversationId?: string;
}

/**
 * Neutralizes ANSI/control sequences before redaction so escapes cannot
 * disguise a secret past word boundaries, then bounds to 80 characters.
 */
export function sanitizeRunTitle(
  raw: string | undefined,
  redactEnabled: boolean,
): string | undefined {
  if (!raw) return undefined;
  const normalized = sanitizeUiText(raw);
  const scrubbed = redactEnabled ? redact(normalized).text : normalized;
  const clean = scrubbed.slice(0, 80).trim();
  return clean || undefined;
}

export class LiveRunTracker {
  private readonly active = new Map<string, LiveRunSnapshot>();
  private readonly recent: CompletedRunRecord[] = [];
  /**
   * Latest raw preview text per run, scrubbed only when a snapshot is read.
   * Scrubbing the whole accumulated answer on every stream event was
   * O(events x length); reads (agy_status polls) are rare by comparison.
   */
  private readonly pendingPreview = new Map<string, string>();
  /** When each active run left the queue, so finished runs split queue wait from run time. */
  private readonly runningSince = new Map<string, number>();

  constructor(
    private readonly redactEnabled: boolean,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** Neutralizes ANSI/control sequences before redaction so escapes cannot disguise a secret. */
  private sanitizeTitle(raw: string | undefined): string | undefined {
    return sanitizeRunTitle(raw, this.redactEnabled);
  }

  start(input: StartRunInput): string {
    const ts = this.now();
    const runId = input.runId ?? `run_${ts.toString(36)}_${randomBytes(4).toString("hex")}`;
    const safeTitle = this.sanitizeTitle(input.title);
    const snapshot: LiveRunSnapshot = {
      runId,
      tool: input.tool,
      ...(input.model ? { model: input.model } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      mode: input.mode,
      ...(input.readOnly ? { readOnly: input.readOnly } : {}),
      warm: input.warm ?? false,
      state: "queued",
      startedAt: ts,
      updatedAt: ts,
      stepIndex: 0,
      stepType: "queued",
      tokens: 0,
      preview: "",
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.clientRef ? { clientRef: input.clientRef } : {}),
      ...(safeTitle ? { title: safeTitle } : {}),
      ...(input.fanoutLegs
        ? {
            fanout: {
              total: input.fanoutLegs.length,
              completed: 0,
              legs: input.fanoutLegs.map((l) => ({
                label: l.label,
                ...(l.model ? { model: l.model } : {}),
                state: "queued" as const,
                stepIndex: 0,
                stepType: "queued",
                tokens: 0,
              })),
            },
          }
        : {}),
    };
    this.active.set(runId, snapshot);
    return runId;
  }

  update(runId: string, patch: UpdateRunPatch): void {
    const run = this.active.get(runId);
    if (!run) return;
    if (patch.model !== undefined && run.model !== patch.model) {
      run.model = patch.model;
      run.effort = effortFromModel(patch.model);
    }
    if (patch.effort !== undefined) run.effort = patch.effort;
    if (patch.warm !== undefined) run.warm = patch.warm;
    if (patch.state !== undefined) run.state = patch.state;
    if (patch.state === "running" && !this.runningSince.has(runId)) {
      const ts = this.now();
      this.runningSince.set(runId, ts);
      run.runningAt = ts;
    }
    if (patch.stepIndex !== undefined) run.stepIndex = patch.stepIndex;
    if (patch.stepType !== undefined) {
      run.stepType = scrubPreview(patch.stepType, this.redactEnabled, 80);
    }
    if (patch.tokens !== undefined && patch.tokens >= 0) run.tokens = patch.tokens;
    if (patch.usage !== undefined) run.usage = { ...patch.usage };
    if (patch.conversationId !== undefined) run.conversationId = patch.conversationId;
    if (patch.rawText !== undefined) this.pendingPreview.set(runId, patch.rawText);
    run.updatedAt = this.now();
  }

  updateFanoutLeg(
    runId: string,
    index: number,
    patch: {
      model?: string;
      state?: LiveFanoutLegState;
      stepIndex?: number;
      stepType?: string;
      tokens?: number;
      usage?: AgyUsage;
      rawText?: string;
      error?: string;
    },
  ): void {
    const run = this.active.get(runId);
    const leg = run?.fanout?.legs[index];
    if (!run || !run.fanout || !leg) return;
    const ts = this.now();
    if (patch.model !== undefined) leg.model = patch.model;
    if (patch.state !== undefined) {
      if (patch.state === "running" && leg.startedAt === undefined) leg.startedAt = ts;
      if (patch.state === "running" && !this.runningSince.has(runId)) {
        this.runningSince.set(runId, ts);
        run.runningAt = ts;
      }
      if (patch.state === "done" || patch.state === "error" || patch.state === "timed_out") {
        leg.finishedAt = ts;
        leg.durationMs = leg.startedAt !== undefined ? Math.max(0, ts - leg.startedAt) : 0;
      }
      leg.state = patch.state;
    }
    if (patch.stepIndex !== undefined) leg.stepIndex = patch.stepIndex;
    if (patch.stepType !== undefined) {
      leg.stepType = scrubPreview(patch.stepType, this.redactEnabled, 80);
    }
    if (patch.tokens !== undefined && patch.tokens >= 0) leg.tokens = patch.tokens;
    if (patch.usage !== undefined) leg.usage = { ...patch.usage };
    if (patch.error !== undefined) {
      leg.error = scrubPreview(patch.error, this.redactEnabled, 160);
    }
    run.fanout.completed = run.fanout.legs.filter(
      (l) => l.state === "done" || l.state === "error" || l.state === "timed_out",
    ).length;
    run.tokens = run.fanout.legs.reduce((sum, l) => sum + l.tokens, 0);
    if (run.fanout.legs.some((l) => l.usage)) {
      let sum = EMPTY_USAGE;
      for (const l of run.fanout.legs) {
        if (l.usage) sum = addUsage(sum, l.usage);
      }
      run.usage = sum;
    }
    run.stepIndex = Math.max(run.stepIndex, leg.stepIndex);
    run.stepType = `${leg.label}: ${leg.stepType}`;
    if (patch.rawText !== undefined) this.pendingPreview.set(runId, patch.rawText);
    run.state = "running";
    run.updatedAt = ts;
  }

  finish(
    runId: string,
    record: Omit<CompletedRunRecord, "runId" | "startedAt" | "finishedAt" | "durationMs"> & {
      startedAt?: number;
      finishedAt?: number;
    },
  ): CompletedRunRecord {
    const existing = this.active.get(runId);
    const ranFrom = this.runningSince.get(runId);
    this.active.delete(runId);
    this.pendingPreview.delete(runId);
    this.runningSince.delete(runId);
    const finishedAt = record.finishedAt ?? this.now();
    const dispatchedAt = record.startedAt ?? existing?.startedAt ?? finishedAt;
    // Run time counts from leaving the queue. A run that never left it (cancelled,
    // refused or timed out while queued) ran for 0 ms and says so.
    const startedAt = existing ? (ranFrom ?? finishedAt) : dispatchedAt;
    const neverStarted = existing !== undefined && ranFrom === undefined;
    const raw: CompletedRunRecord = {
      ...(existing?.effort && record.effort === undefined ? { effort: existing.effort } : {}),
      ...(existing?.clientRef && record.clientRef === undefined
        ? { clientRef: existing.clientRef }
        : {}),
      ...(existing?.title && record.title === undefined ? { title: existing.title } : {}),
      ...record,
      ...(neverStarted && record.status !== "ok" && !record.finishedReason
        ? { finishedReason: "not_started" }
        : {}),
      runId,
      startedAt,
      finishedAt,
      durationMs: Math.max(0, finishedAt - startedAt),
      queuedMs: Math.max(0, startedAt - dispatchedAt),
    };
    const scrubbed = this.redactEnabled ? (redactDeep(raw).value as CompletedRunRecord) : raw;
    const cleanTitle = this.sanitizeTitle(scrubbed.title);
    if (cleanTitle) scrubbed.title = cleanTitle;
    else delete scrubbed.title;
    if (scrubbed.error) scrubbed.error = sanitizeUiText(scrubbed.error).slice(0, 300);
    if (scrubbed.note) scrubbed.note = sanitizeUiText(scrubbed.note).slice(0, 300);
    this.recent.unshift(scrubbed);
    if (this.recent.length > MAX_RECENT_RUNS) this.recent.length = MAX_RECENT_RUNS;
    return scrubbed;
  }

  /** Applies any preview text received since the last read. */
  private settlePreviews(): void {
    for (const [runId, raw] of this.pendingPreview) {
      const run = this.active.get(runId);
      if (run) run.preview = scrubPreview(raw, this.redactEnabled);
    }
    this.pendingPreview.clear();
  }

  /** Completed fan-out legs of a live run, without copying every snapshot. */
  fanoutCompleted(runId: string): number {
    return this.active.get(runId)?.fanout?.completed ?? 0;
  }

  activeRuns(): LiveRunSnapshot[] {
    this.settlePreviews();
    return [...this.active.values()].map((r) => ({
      ...r,
      ...(r.readOnly ? { readOnly: { ...r.readOnly } } : {}),
      ...(r.fanout
        ? {
            fanout: {
              ...r.fanout,
              legs: r.fanout.legs.map((l) => ({ ...l })),
            },
          }
        : {}),
    }));
  }

  recentRuns(limit = 25): CompletedRunRecord[] {
    return this.recent.slice(0, Math.max(0, limit)).map((r) => ({
      ...r,
      usage: { ...r.usage },
      deniedNames: [...r.deniedNames],
      attempts: [...r.attempts],
      ...(r.readOnly ? { readOnly: { ...r.readOnly } } : {}),
      ...(r.fanout
        ? {
            fanout: {
              ...r.fanout,
              legs: r.fanout.legs.map((l) => ({ ...l })),
            },
          }
        : {}),
    }));
  }
}

const USAGE_SCHEMA = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  thinkingTokens: z.number(),
  cacheReadTokens: z.number(),
  totalTokens: z.number(),
});

const READ_ONLY_SCHEMA = z.object({
  enforced: z.boolean(),
  mode: z.enum(["workspace", "strict"]).optional(),
  reason: z.string().optional(),
});

export const LIVE_RUN_SCHEMA = z.object({
  runId: z.string(),
  tool: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  mode: z.enum(["plan", "accept-edits"]),
  readOnly: READ_ONLY_SCHEMA.optional(),
  warm: z.boolean(),
  state: z.enum(["queued", "running"]),
  startedAt: z.number(),
  runningAt: z.number().optional(),
  updatedAt: z.number(),
  stepIndex: z.number(),
  stepType: z.string(),
  tokens: z.number(),
  usage: USAGE_SCHEMA.optional(),
  preview: z.string(),
  conversationId: z.string().optional(),
  /** The `client_ref` of the call that started this run, when it sent one. */
  clientRef: z.string().optional(),
  /** The caller's short name for this run, when it sent one. */
  title: z.string().optional(),
  fanout: z
    .object({
      total: z.number(),
      completed: z.number(),
      legs: z.array(
        z.object({
          label: z.string(),
          model: z.string().optional(),
          state: z.enum(["queued", "running", "done", "error", "timed_out"]),
          stepIndex: z.number(),
          stepType: z.string(),
          tokens: z.number(),
          usage: USAGE_SCHEMA.optional(),
          startedAt: z.number().optional(),
          finishedAt: z.number().optional(),
          durationMs: z.number().optional(),
          error: z.string().optional(),
        }),
      ),
    })
    .optional(),
});

export const COMPLETED_RUN_SCHEMA = z.object({
  runId: z.string(),
  tool: z.string(),
  model: z.string().optional(),
  effort: z.string().optional(),
  mode: z.enum(["plan", "accept-edits"]),
  warm: z.boolean(),
  status: z.enum(["ok", "error", "timed_out", "paused"]),
  startedAt: z.number(),
  finishedAt: z.number(),
  /** Run time, from leaving the queue to finishing. */
  durationMs: z.number(),
  /** Time spent waiting in the admission queue before the run started. */
  queuedMs: z.number().optional(),
  numTurns: z.number(),
  lastStep: z.number().optional(),
  sessionId: z.string().optional(),
  resumed: z.boolean().optional(),
  usage: USAGE_SCHEMA,
  usageKnown: z.boolean(),
  deniedActions: z.number(),
  deniedNames: z.array(z.string()),
  redactions: z.number(),
  truncatedFrom: z.number().optional(),
  readOnly: READ_ONLY_SCHEMA.optional(),
  wroteInReadOnlyMode: z.boolean().optional(),
  attempts: z.array(z.string()),
  note: z.string().optional(),
  /** The `client_ref` of the call that started this run, when it sent one. */
  clientRef: z.string().optional(),
  /** The caller's short name for this run, when it sent one. */
  title: z.string().optional(),
  /** Structured failure cause when the run failed (e.g. `unauthenticated`, `quota`, `network`). */
  failureKind: z.string().optional(),
  finishedReason: z.string().optional(),
  error: z.string().optional(),
  fanout: z
    .object({
      total: z.number(),
      answered: z.number(),
      legs: z.array(
        z.object({
          label: z.string(),
          model: z.string().optional(),
          status: z.enum(["ok", "error", "timed_out"]),
          tokens: z.number(),
          durationMs: z.number().optional(),
          sessionId: z.string().optional(),
          error: z.string().optional(),
        }),
      ),
    })
    .optional(),
});

const QUOTA_BUCKET_SCHEMA = z.object({
  name: z.string(),
  window: z.string().optional(),
  remainingFraction: z.number().optional(),
  resetTime: z.string().optional(),
  disabled: z.boolean(),
});

const ACCOUNT_QUOTA_SCHEMA = z.union([
  z.object({
    available: z.literal(true),
    groups: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        buckets: z.array(QUOTA_BUCKET_SCHEMA),
      }),
    ),
  }),
  z.object({
    available: z.literal(false),
    reason: z.string(),
  }),
]);

export const AGY_STATUS_OUTPUT_SCHEMA = z.object({
  schemaVersion: z.literal(1),
  detail: z.enum(["live", "full"]),
  capturedAt: z.number(),
  server: z.object({
    name: z.string(),
    version: z.string(),
    protocol: z.string(),
    agyVersion: z.string(),
    upstreamAgyVersion: z.string(),
    missingFlags: z.array(z.string()),
    /** Optional behaviours a client may rely on: `client_ref` reports clientRef on runs. */
    features: z.array(z.string()).optional(),
  }),
  preference: z
    .object({
      model: z.string(),
      effort: z.string().optional(),
      setAt: z.string().optional(),
    })
    .nullable(),
  askModel: z.boolean(),
  concurrency: z.object({
    inFlight: z.number(),
    queued: z.number(),
    depth: z.number(),
  }),
  /** Set while the upstream breaker holds or probes after network or sign-in failures. */
  upstream: z
    .object({
      kind: z.enum(["network", "unauthenticated"]),
      failures: z.number(),
      holdSec: z.number(),
      shared: z.boolean().optional(),
    })
    .optional(),
  /** Present while drain mode is active for graceful upgrade/restart (`AG-21`). */
  drain: z
    .object({
      draining: z.boolean(),
      since: z.number().optional(),
      inFlight: z.number(),
      queued: z.number(),
      safeToUpdate: z.boolean(),
    })
    .optional(),
  /** Present when serving through the persistent local MCP daemon (`AG-21`). */
  daemon: z
    .object({
      mode: z.enum(["daemon", "direct"]),
      pid: z.number(),
      bootId: z.string(),
      clients: z.number().int().nonnegative(),
      idleSec: z.number().int().nonnegative(),
      startedAt: z.number(),
      pendingRestart: z.boolean().optional(),
    })
    .optional(),
  spend: z.object({
    totalTokens: z.number(),
    budgetTokens: z.number().nullable(),
    /** Reported tokens per bridge process over the last 24h, from the shared run store. */
    byBridge: z
      .array(
        z.object({
          pid: z.number(),
          self: z.boolean(),
          runs: z.number(),
          unknownRuns: z.number(),
          tokens: z.number(),
        }),
      )
      .optional(),
    /** Recent token and cache-read burn rate plus optional budget runway forecast (`AG-25`). */
    burnRate: z
      .object({
        windowHours: z.number(),
        runs: z.number(),
        tokensPerHour: z.number(),
        cacheReadPerHour: z.number(),
        budgetRunwayHours: z.number().optional(),
      })
      .optional(),
    byModel: z.array(
      USAGE_SCHEMA.extend({
        model: z.string(),
        runs: z.number(),
        unknownRuns: z.number(),
      }),
    ),
  }),
  warm: z.object({
    resident: z.number(),
    keys: z.array(z.string()),
  }),
  readOnly: z.object({
    policy: z.enum(["auto", "workspace", "require", "strict", "off"]),
    enforced: z.boolean(),
    mode: z.enum(["workspace", "strict"]).optional(),
    reason: z.string().optional(),
  }),
  cooldowns: z.array(
    z.object({
      model: z.string(),
      secondsLeft: z.number(),
    }),
  ),
  activeRuns: z.array(LIVE_RUN_SCHEMA),
  /** Active runs left out of `activeRuns` to keep the payload under the size cap. */
  activeRunsOmitted: z.number().int().nonnegative().optional(),
  recentRuns: z.array(COMPLETED_RUN_SCHEMA),
  quota: ACCOUNT_QUOTA_SCHEMA.nullable(),
  routes: z
    .array(
      z.object({
        tool: z.string(),
        models: z.array(z.string()),
        error: z.string().optional(),
      }),
    )
    .optional(),
  models: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        effort: z.string().optional(),
      }),
    )
    .nullable()
    .optional(),
  /** Reason `agy models` could not be listed, when `models` is null. */
  modelsError: z.string().optional(),
  /** Account sign-in state derived from models, quota, and upstream failures. */
  login: z
    .object({
      status: z.enum(["authenticated", "unauthenticated", "unknown"]),
      reason: z.string().optional(),
    })
    .optional(),
  /** Present when run-store writes have failed on disk. */
  runStore: z
    .object({
      failedWrites: z.number().int().nonnegative(),
      lastError: z.string().optional(),
      lastFailedAt: z.number().optional(),
    })
    .optional(),
  /** Recent automatic bridge/launcher faults recorded in the local diagnostics log. */
  faults: z
    .array(
      z.object({
        at: z.number(),
        lastAt: z.number(),
        count: z.number().int().positive(),
        category: z.string(),
        component: z.string(),
        version: z.string(),
        summary: z.string(),
        code: z.string().optional(),
      }),
    )
    .optional(),
  agents: z.array(z.string()).optional(),
  updateLine: z.string().optional(),
  skillsLine: z.string().optional(),
});

export const SET_MODEL_OUTPUT_SCHEMA = z.object({
  schemaVersion: z.literal(1),
  model: z.string(),
  effort: z.string().optional(),
  reviewerModel: z.string().optional(),
  reviewerEffort: z.string().optional(),
  toolEfforts: z.record(z.string(), z.string()).optional(),
  setAt: z.string().optional(),
});

export type LiveRunSnapshot = z.infer<typeof LIVE_RUN_SCHEMA>;
export type LiveRunState = LiveRunSnapshot["state"];
export type LiveRunFanoutLeg = NonNullable<LiveRunSnapshot["fanout"]>["legs"][number];
export type LiveFanoutLegState = LiveRunFanoutLeg["state"];
export type CompletedRunRecord = z.infer<typeof COMPLETED_RUN_SCHEMA>;
export type CompletedFanoutLeg = NonNullable<CompletedRunRecord["fanout"]>["legs"][number];
export type AgyStatusStructured = z.infer<typeof AGY_STATUS_OUTPUT_SCHEMA>;
export type SetModelStructured = z.infer<typeof SET_MODEL_OUTPUT_SCHEMA>;

const MODEL_ID_EFFORT_RE = /-(low|medium|high|xhigh|max|thinking)$/i;
const MODEL_NAME_EFFORT_RE = /\((low|medium|high|xhigh|max|thinking)\)\s*$/i;

export function effortFromModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const match = MODEL_ID_EFFORT_RE.exec(model) ?? MODEL_NAME_EFFORT_RE.exec(model);
  return match?.[1]?.toLowerCase();
}

export function completedFromDelegation(
  tool: string,
  mode: "plan" | "accept-edits",
  d: Delegation,
  opts: { effort?: string } = {},
): Omit<CompletedRunRecord, "runId" | "startedAt" | "finishedAt" | "durationMs"> {
  const effort = opts.effort ?? d.effort ?? effortFromModel(d.model);
  return {
    tool,
    ...(d.model ? { model: d.model } : {}),
    ...(effort ? { effort } : {}),
    mode,
    warm: d.warm,
    status: d.timedOut ? "timed_out" : "ok",
    numTurns: d.numTurns,
    ...(d.sessionId ? { sessionId: d.sessionId } : {}),
    ...(d.continuation ? { resumed: d.continuation.resumed } : {}),
    usage: { ...d.usage },
    usageKnown: d.usageKnown !== false,
    deniedActions: d.deniedActions.length,
    deniedNames: [...new Set(d.deniedActions.map((a) => a.displayName || a.action))],
    redactions: d.redactions,
    ...(d.truncatedFrom !== undefined ? { truncatedFrom: d.truncatedFrom } : {}),
    ...(d.readOnly ? { readOnly: { ...d.readOnly } } : {}),
    ...(d.wroteInReadOnlyMode !== undefined ? { wroteInReadOnlyMode: d.wroteInReadOnlyMode } : {}),
    attempts: [...d.attempts],
    ...(d.note ? { note: d.note } : {}),
    ...(d.finishedReason ? { finishedReason: d.finishedReason } : {}),
  };
}

export function completedFromError(
  tool: string,
  mode: "plan" | "accept-edits",
  err: unknown,
  opts: { model?: string; effort?: string; warm?: boolean; readOnly?: ReadOnlyState } = {},
): Omit<CompletedRunRecord, "runId" | "startedAt" | "finishedAt" | "durationMs"> {
  const e = err as {
    model?: string;
    effort?: string;
    attempts?: string[];
    name?: string;
    kind?: string;
    message?: string;
    usage?: AgyUsage;
    usageKnown?: boolean;
    conversationId?: string;
    finishedReason?: string;
    numTurns?: number;
    deniedActions?: { action: string; displayName?: string }[];
    cause?: unknown;
  };
  const cause = (e?.cause ?? e) as typeof e;
  const model = e?.model ?? cause?.model ?? opts.model;
  const effort =
    e?.effort ??
    cause?.effort ??
    effortFromModel(model) ??
    (model === opts.model ? opts.effort : undefined);
  const usage: AgyUsage = cause?.usage ?? e?.usage ?? { ...EMPTY_USAGE };
  const denied = cause?.deniedActions ?? e?.deniedActions ?? [];
  const failureKind =
    cause?.name === "QuotaError" || e?.name === "QuotaError"
      ? "quota"
      : typeof cause?.kind === "string"
        ? cause.kind
        : typeof e?.kind === "string"
          ? e.kind
          : undefined;
  return {
    tool,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    mode,
    warm: opts.warm ?? false,
    status:
      (cause?.finishedReason ?? e?.finishedReason) === "print_timeout" ? "timed_out" : "error",
    numTurns: cause?.numTurns ?? e?.numTurns ?? 0,
    ...((cause?.conversationId ?? e?.conversationId)
      ? { sessionId: cause?.conversationId ?? e?.conversationId }
      : {}),
    usage,
    usageKnown: (cause?.usageKnown ?? e?.usageKnown) === true,
    deniedActions: denied.length,
    deniedNames: [...new Set(denied.map((a) => a.displayName || a.action))],
    redactions: 0,
    ...(opts.readOnly ? { readOnly: { ...opts.readOnly } } : {}),
    attempts: e?.attempts ?? cause?.attempts ?? [],
    ...(failureKind ? { failureKind } : {}),
    ...((cause?.finishedReason ?? e?.finishedReason)
      ? { finishedReason: cause?.finishedReason ?? e?.finishedReason }
      : {}),
    error: e?.message ?? String(err),
  };
}

/** A failed leg can spend tokens too. Missing counters only establish a lower bound. */
export function fanoutUsage(results: readonly FanoutLegResult[]) {
  let usage = EMPTY_USAGE;
  let numTurns = 0;
  let usageKnown = true;
  for (const result of results) {
    const observed = result.delegation ?? result.failure;
    if (!observed) {
      usageKnown = false;
      continue;
    }
    usage = addUsage(usage, observed.usage);
    numTurns += observed.numTurns;
    usageKnown &&= observed.usageKnown !== false;
  }
  return { usage, usageKnown, numTurns };
}

export function completedFromFanout(
  tool: string,
  results: readonly FanoutLegResult[],
): Omit<CompletedRunRecord, "runId" | "startedAt" | "finishedAt" | "durationMs"> {
  let answered = 0;
  let deniedActions = 0;
  const deniedSet = new Set<string>();
  let redactions = 0;
  const legs: CompletedFanoutLeg[] = results.map((r) => {
    if (r.delegation) {
      const d = r.delegation;
      if (!d.timedOut) answered++;
      deniedActions += d.deniedActions.length;
      for (const a of d.deniedActions) deniedSet.add(a.displayName || a.action);
      redactions += d.redactions;
      return {
        label: r.label,
        ...(d.model ? { model: d.model } : {}),
        status: d.timedOut ? ("timed_out" as const) : ("ok" as const),
        tokens: d.usage.totalTokens,
        ...(d.durationMs !== undefined ? { durationMs: d.durationMs } : {}),
        ...(d.sessionId ? { sessionId: d.sessionId } : {}),
      };
    }
    return {
      label: r.label,
      status: "error" as const,
      ...(r.failure?.model ? { model: r.failure.model } : {}),
      tokens: r.failure?.usage.totalTokens ?? 0,
      ...(r.error ? { error: r.error.slice(0, 160) } : {}),
    };
  });
  const allFailed = results.every((r) => r.error || r.delegation?.timedOut);
  const allTimedOut =
    results.length > 0 && results.every((r) => r.delegation?.timedOut && !r.error);
  return {
    tool,
    mode: "plan",
    warm: false,
    status: allTimedOut ? "timed_out" : allFailed ? "error" : "ok",
    ...fanoutUsage(results),
    deniedActions,
    deniedNames: [...deniedSet],
    redactions,
    attempts: [],
    fanout: {
      total: results.length,
      answered,
      legs,
    },
  };
}

export function completedFromRunRecord(rec: RunRecord): CompletedRunRecord {
  const finishedAt = rec.finishedAt ?? rec.startedAt ?? rec.enqueuedAt;
  const startedAt = rec.startedAt ?? finishedAt;
  const status =
    rec.state === "timed_out"
      ? "timed_out"
      : rec.state === "paused"
        ? "paused"
        : rec.state === "completed"
          ? "ok"
          : "error";
  const denied = rec.deniedActions ?? [];
  const effort = rec.effort ?? effortFromModel(rec.model);
  return {
    runId: rec.runId,
    tool: rec.tool,
    ...(rec.model ? { model: rec.model } : {}),
    ...(effort ? { effort } : {}),
    mode: rec.lane === "write" ? "accept-edits" : "plan",
    warm: rec.warm ?? false,
    status,
    startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - startedAt),
    queuedMs: Math.max(0, startedAt - rec.enqueuedAt),
    numTurns: rec.numTurns ?? 0,
    ...(rec.lastStep !== undefined ? { lastStep: rec.lastStep } : {}),
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    ...(rec.continuation ? { resumed: rec.continuation.resumed } : {}),
    usage: rec.usage ? { ...rec.usage } : { ...EMPTY_USAGE },
    usageKnown: recordUsageKnown(rec),
    deniedActions: denied.length,
    deniedNames: [...new Set(denied.map((a) => a.displayName || a.action))],
    redactions: rec.redactions ?? 0,
    ...(rec.truncatedFrom !== undefined ? { truncatedFrom: rec.truncatedFrom } : {}),
    ...(rec.readOnly ? { readOnly: { ...rec.readOnly } } : {}),
    ...(rec.wroteInReadOnlyMode !== undefined
      ? { wroteInReadOnlyMode: rec.wroteInReadOnlyMode }
      : {}),
    attempts: [...(rec.attempts ?? [])],
    ...(rec.note ? { note: rec.note } : {}),
    ...(rec.failureKind ? { failureKind: rec.failureKind } : {}),
    ...(rec.finishedReason
      ? { finishedReason: rec.finishedReason }
      : rec.startedAt === undefined && status !== "ok"
        ? { finishedReason: "not_started" }
        : {}),
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.fanout
      ? {
          fanout: {
            total: rec.fanout.total,
            answered: rec.fanout.answered,
            legs: rec.fanout.legs.map((l) => ({
              label: l.label,
              ...(l.model ? { model: l.model } : {}),
              status:
                l.state === "completed"
                  ? ("ok" as const)
                  : l.state === "timed_out"
                    ? ("timed_out" as const)
                    : ("error" as const),
              tokens: l.tokens ?? 0,
              ...(l.sessionId ? { sessionId: l.sessionId } : {}),
              ...(l.error ? { error: l.error } : {}),
            })),
          },
        }
      : {}),
  };
}
