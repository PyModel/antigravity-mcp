import path from "node:path";
import { raceWithAbort, type DispatchOutcome } from "./delegation-policy.js";
import type { Delegation, DelegationRequest } from "./delegation-types.js";
import { redact } from "./egress.js";
import { EMPTY_USAGE, type DeniedAction } from "./envelope.js";
import { InvalidRequestError } from "./failure.js";
import { completedFromFanout, fanoutUsage, type LiveRunTracker } from "./live-runs.js";
import type { ModelRegistry } from "./models.js";
import type { ProgressNotificationUpdate } from "./progress.js";
import { prepareFanoutLegs, type FanoutLeg } from "./routing.js";
import { computeRunFingerprint, type LiveRunHandle, type RunManager } from "./run-manager.js";
import type { FanoutLegRecord, FanoutSummary, RunRecord } from "./run-store.js";

export interface FanoutLegResult {
  label: string;
  delegation?: Delegation;
  failure?: Pick<Delegation, "model" | "usage" | "usageKnown" | "numTurns">;
  error?: string;
}

export type FanoutOutcome =
  | { kind: "completed"; runId: string; results: FanoutLegResult[]; deduplicated?: boolean }
  | { kind: "detached"; runId: string; record: RunRecord; deduplicated?: boolean }
  | { kind: "saved"; runId: string; record: RunRecord; deduplicated: true };

const liveFanoutResults = new WeakMap<LiveRunHandle, Promise<FanoutLegResult[]>>();

function buildFanoutSummary(legs: FanoutLegRecord[]): FanoutSummary {
  let completed = 0;
  let answered = 0;
  for (const leg of legs) {
    if (leg.state === "completed" || leg.state === "failed" || leg.state === "timed_out") {
      completed++;
    }
    if (leg.state === "completed") answered++;
  }
  return {
    total: legs.length,
    completed,
    answered,
    legs: legs.map((l) => ({ ...l })),
  };
}

/**
 * Fairly caps fan-out leg outputs (both answers and errors) using water-filling
 * so aggregate multi-leg replies stay within `maxOutputChars` without starving
 * short legs or overflowing host MCP token limits. Legs under cap stay unchanged.
 */
export function clipFanoutLegOutputs(
  results: readonly FanoutLegResult[],
  maxOutputChars: number,
  framingChars?: number,
  redactErrors = true,
): FanoutLegResult[] {
  if (!Number.isFinite(maxOutputChars) || maxOutputChars <= 0 || results.length === 0) {
    return [...results];
  }
  const safeErrors = results.map((r) =>
    r.error !== undefined ? (redactErrors ? redact(r.error).text : r.error) : undefined,
  );
  const lengths = results.map((r, i) =>
    r.delegation ? r.delegation.output.length : (safeErrors[i]?.length ?? 0),
  );
  const total = lengths.reduce((a, b) => a + b, 0);
  const reserved = framingChars ?? results.length * 220;
  if (total + reserved <= maxOutputChars) return [...results];

  const bodyBudget = Math.max(0, maxOutputChars - reserved);
  const budgets = new Array<number>(results.length).fill(0);
  const indexed = lengths.map((len, i) => ({ len, i })).sort((a, b) => a.len - b.len);
  let remaining = bodyBudget;
  for (let k = 0; k < indexed.length; k++) {
    const left = indexed.length - k;
    const share = Math.floor(remaining / left);
    const { len, i } = indexed[k]!;
    if (len <= share) {
      budgets[i] = len;
      remaining -= len;
    } else {
      budgets[i] = share;
      remaining -= share;
    }
  }

  return results.map((r, i) => {
    const limit = budgets[i]!;
    if (r.delegation && r.delegation.output.length > limit) {
      const d = r.delegation;
      const fetchHint = d.runId ? `; fetch full leg output via get_run(run_id="${d.runId}")` : "";
      const note = `\n[clipped for fan-out budget from ${d.output.length} chars${fetchHint}]`;
      const keep = Math.max(0, limit - note.length);
      return {
        ...r,
        delegation: {
          ...d,
          output:
            keep > 0 ? `${d.output.slice(0, keep)}${note}` : note.slice(0, Math.max(0, limit)),
          truncatedFrom: Math.max(d.truncatedFrom ?? 0, d.output.length),
        },
      };
    }
    const errText = safeErrors[i];
    if (!r.delegation && errText !== undefined && errText.length > limit) {
      const note = ` [clipped from ${errText.length} chars]`;
      const keep = Math.max(0, limit - note.length);
      return {
        ...r,
        error: keep > 0 ? `${errText.slice(0, keep)}${note}` : errText.slice(0, Math.max(0, limit)),
      };
    }
    return r;
  });
}

function fanoutLegHeader(r: FanoutLegResult): string {
  if (r.delegation) {
    const d = r.delegation;
    const meta = [
      d.model ? `model: ${d.model}` : undefined,
      d.runId ? `run: ${d.runId}` : undefined,
      d.sessionId ? `session: ${d.sessionId}` : undefined,
      d.timedOut ? "timed out" : undefined,
    ]
      .filter(Boolean)
      .join(" | ");
    return `=== leg: ${r.label}${meta ? ` (${meta})` : ""} ===\n`;
  }
  return `=== leg: ${r.label} (failed) ===\n`;
}

function formatFanoutOutput(
  results: FanoutLegResult[],
  maxOutputChars?: number,
  redactErrors = true,
): string {
  const framing = results.reduce(
    (sum, r, i) => sum + (i > 0 ? 2 : 0) + fanoutLegHeader(r).length,
    0,
  );
  const bounded =
    maxOutputChars !== undefined
      ? clipFanoutLegOutputs(results, maxOutputChars, framing, redactErrors)
      : results;
  return bounded
    .map(
      (r) =>
        `${fanoutLegHeader(r)}${r.delegation ? r.delegation.output : (r.error ?? "Unknown failure")}`,
    )
    .join("\n\n");
}

function aggregateFanoutDelegation(
  runId: string,
  results: FanoutLegResult[],
  maxOutputChars?: number,
  redactErrors = true,
): Delegation {
  let redactions = 0;
  const deniedActions: DeniedAction[] = [];
  for (const r of results) {
    if (r.delegation) {
      const d = r.delegation;
      redactions += d.redactions;
      deniedActions.push(...d.deniedActions);
    }
  }
  const allTimedOut =
    results.length > 0 && results.every((r) => r.delegation?.timedOut && !r.error);
  return {
    runId,
    output: formatFanoutOutput(results, maxOutputChars, redactErrors),
    attempts: [],
    timedOut: allTimedOut,
    deniedActions,
    ...fanoutUsage(results),
    warm: false,
    redactions,
  };
}

function delegationFromSettledRecord(rec: RunRecord): Delegation {
  return {
    runId: rec.runId,
    output: rec.output ?? "",
    ...(rec.model ? { model: rec.model } : {}),
    attempts: [...(rec.attempts ?? [])],
    ...(rec.note ? { note: rec.note } : {}),
    ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
    timedOut: rec.timedOut ?? rec.state === "timed_out",
    ...(rec.finishedReason ? { finishedReason: rec.finishedReason } : {}),
    deniedActions: [...(rec.deniedActions ?? [])],
    usage: rec.usage ? { ...rec.usage } : { ...EMPTY_USAGE },
    ...(rec.usageKnown !== undefined ? { usageKnown: rec.usageKnown } : {}),
    ...(rec.structuredOutput !== undefined ? { structuredOutput: rec.structuredOutput } : {}),
    numTurns: rec.numTurns ?? 0,
    ...(rec.truncatedFrom !== undefined ? { truncatedFrom: rec.truncatedFrom } : {}),
    warm: rec.warm ?? false,
    redactions: rec.redactions ?? 0,
    ...(rec.readOnly ? { readOnly: { ...rec.readOnly } } : {}),
    ...(rec.wroteInReadOnlyMode !== undefined
      ? { wroteInReadOnlyMode: rec.wroteInReadOnlyMode }
      : {}),
    ...(rec.writableDirs?.length ? { writableDirs: [...rec.writableDirs] } : {}),
    ...(rec.writeSummary ? { writeSummary: rec.writeSummary } : {}),
    ...(rec.briefPrecedence ? { briefPrecedence: true } : {}),
    ...(rec.continuation ? { continuation: { ...rec.continuation } } : {}),
  };
}

async function awaitFanoutHandle(params: {
  handle: LiveRunHandle;
  legsPromise?: Promise<FanoutLegResult[]>;
  runs: RunManager;
  signal?: AbortSignal;
  background?: boolean;
  waitSec?: number;
  keepAliveOnDisconnect?: () => boolean;
  deduplicated?: boolean;
  abortHandleOnSignal: boolean;
}): Promise<FanoutOutcome> {
  const {
    handle,
    legsPromise,
    runs,
    signal,
    background,
    waitSec,
    keepAliveOnDisconnect,
    deduplicated,
    abortHandleOnSignal,
  } = params;
  const dupTag = deduplicated ? { deduplicated: true as const } : {};
  if (background || waitSec === 0) {
    return {
      kind: "detached",
      runId: handle.runId,
      record: { ...handle.record },
      ...dupTag,
    };
  }
  if (waitSec !== undefined && waitSec > 0) {
    const waited = await runs.waitFor(handle.runId, waitSec, signal);
    if (!waited.done) {
      return {
        kind: "detached",
        runId: handle.runId,
        record: waited.record,
        ...dupTag,
      };
    }
    await handle.promise;
    const results = legsPromise ? await legsPromise : undefined;
    if (!results) {
      return {
        kind: "saved",
        runId: handle.runId,
        record: waited.record,
        deduplicated: true,
      };
    }
    return { kind: "completed", runId: handle.runId, results, ...dupTag };
  }
  const onClientAbort = abortHandleOnSignal
    ? () => {
        if (!keepAliveOnDisconnect?.()) handle.controller.abort(signal?.reason);
      }
    : undefined;
  if (onClientAbort && signal) {
    if (signal.aborted) onClientAbort();
    else signal.addEventListener("abort", onClientAbort, { once: true });
  }
  // A retry attached to someone else's fan-out (or a daemon client that
  // disconnected without cancelling) must not cancel the fan-out, while its
  // own caller's disconnect/cancel still unwinds this wait cleanly.
  const settled =
    signal && (!abortHandleOnSignal || keepAliveOnDisconnect)
      ? raceWithAbort(handle.promise, signal)
      : handle.promise;
  try {
    await settled;
    const results = legsPromise ? await legsPromise : undefined;
    if (!results) {
      const latest = runs.get(handle.runId) ?? { ...handle.record };
      return {
        kind: "saved",
        runId: handle.runId,
        record: latest,
        deduplicated: true,
      };
    }
    return { kind: "completed", runId: handle.runId, results, ...dupTag };
  } finally {
    if (onClientAbort && signal) signal.removeEventListener("abort", onClientAbort);
  }
}

/** Wraps a delegation request's `onProgress` to feed LiveRunTracker unconditionally. */
export function wrapTrackedProgress(
  req: DelegationRequest,
  liveRuns: LiveRunTracker,
  runId: string,
): (p: ProgressNotificationUpdate) => void {
  const parent = req.fanoutParent;
  return (p) => {
    if (parent) {
      liveRuns.updateFanoutLeg(parent.runId, parent.legIndex, {
        ...(p.model ? { model: p.model } : {}),
        state: "running",
        stepIndex: p.stepIndex,
        stepType: p.stepType,
        tokens: p.tokens,
        ...(p.usage ? { usage: p.usage } : {}),
        rawText: p.text,
      });
      req.onProgress?.({
        ...p,
        legLabel: parent.legLabel,
        completedLegs: liveRuns.fanoutCompleted(parent.runId),
        totalLegs: parent.totalLegs,
      });
      return;
    }
    liveRuns.update(runId, {
      ...(p.model ? { model: p.model } : {}),
      state: "running",
      stepIndex: p.stepIndex,
      stepType: p.stepType,
      tokens: p.tokens,
      ...(p.usage ? { usage: p.usage } : {}),
      rawText: p.text,
    });
    req.onProgress?.(p);
  };
}

/**
 * Orchestrates `delegate_many` fan-out legs behind a real persistent parent
 * `RunRecord` (so `get_run`, `cancel_run`, `background`, `wait_sec`, and
 * parent-level `idempotency_key` deduplication all work consistently) while
 * keeping `LiveRunTracker` updated with per-leg progress.
 */
export async function executeFanout(params: {
  req: DelegationRequest;
  legs: FanoutLeg[];
  models: ModelRegistry;
  liveRuns: LiveRunTracker;
  runs?: RunManager;
  now: () => number;
  assertNotDraining?: () => void;
  dispatchLeg?: (legReq: DelegationRequest) => Promise<DispatchOutcome>;
  runLeg?: (legReq: DelegationRequest) => Promise<Delegation>;
  maxOutputChars?: number;
  redact?: boolean;
  background?: boolean;
  waitSec?: number;
  keepAliveOnDisconnect?: () => boolean;
}): Promise<FanoutOutcome> {
  const {
    req,
    legs,
    models,
    liveRuns,
    runs,
    now,
    dispatchLeg,
    runLeg,
    maxOutputChars,
    redact: redactErrors = true,
    background,
    waitSec,
    keepAliveOnDisconnect,
  } = params;
  if (!background && waitSec === undefined && req.signal?.aborted) {
    throw new Error("agy run cancelled by client.");
  }
  const resolvedCwd = path.resolve(req.cwd);
  const normCwd = process.platform === "win32" ? resolvedCwd.toLowerCase() : resolvedCwd;
  const rawPrompt = (req.args as { prompt?: unknown } | undefined)?.prompt;
  const semanticPrompt = typeof rawPrompt === "string" ? rawPrompt : "";
  const fanoutFingerprint = computeRunFingerprint({
    request: req,
    tool: req.tool.name,
    cwd: normCwd,
    lane: "read",
    prompt: JSON.stringify({
      prompt: semanticPrompt,
      legs,
      model: req.model ?? "",
      effort: req.effort ?? "",
      dirs: [...(req.dirs ?? [])].sort(),
    }),
    conversationId: req.conversationId,
  });
  if (req.retryFailed && !req.idempotencyKey) {
    throw new InvalidRequestError("retry_failed requires idempotency_key.");
  }
  let attempt: number | undefined = req.idempotencyKey ? 1 : undefined;
  let priorAttemptRunId: string | undefined;
  // Replay before resolving models: a saved answer stays retrievable even if a
  // model it used has since left the inventory (PR #102 review).
  const checkAdmission = (): FanoutOutcome | Promise<FanoutOutcome> | undefined => {
    if (!runs) return;
    const dup = runs.checkDuplicate({
      idempotencyKey: req.idempotencyKey,
      retryFailed: req.retryFailed,
      fingerprint: fanoutFingerprint,
      lane: "read",
      fanoutParent: true,
    });
    if (dup?.kind === "reuse-saved") {
      return {
        kind: "saved",
        runId: dup.record.runId,
        record: dup.record,
        deduplicated: true,
      };
    }
    if (dup?.kind === "reuse-live") {
      return awaitFanoutHandle({
        handle: dup.handle,
        legsPromise: liveFanoutResults.get(dup.handle),
        runs,
        signal: req.signal,
        background,
        waitSec,
        deduplicated: true,
        abortHandleOnSignal: false,
      });
    }
    if (dup?.kind === "next-attempt") {
      attempt = dup.attempt;
      priorAttemptRunId = dup.priorRunId;
    }
  };
  const previous = checkAdmission();
  if (previous) return previous;
  params.assertNotDraining?.();
  const prepared = await prepareFanoutLegs(legs, req.effort, models);
  // Model resolution yields to concurrent callers. Recheck and register in one task.
  const concurrent = checkAdmission();
  if (concurrent) return concurrent;
  params.assertNotDraining?.();
  if (!background && waitSec === undefined && req.signal?.aborted) {
    throw new Error("agy run cancelled by client.");
  }

  const runPreparedLegs = async (
    fanoutRunId: string,
    legSignal: AbortSignal | undefined,
    legRecords?: FanoutLegRecord[],
    syncParent?: () => void,
  ): Promise<FanoutLegResult[]> => {
    const { tasks: _tasks, models: _models, ...singleArgs } = req.args as Record<string, unknown>;
    return Promise.all(
      prepared.map(async (leg, legIndex): Promise<FanoutLegResult> => {
        if (leg.automatic && !leg.model) {
          const msg = "Not offered in the current model inventory; skipped without dispatch.";
          if (legRecords) {
            legRecords[legIndex]!.state = "failed";
            legRecords[legIndex]!.error = msg;
            syncParent?.();
          }
          liveRuns.updateFanoutLeg(fanoutRunId, legIndex, { state: "error", error: msg });
          return { label: leg.label, error: msg };
        }
        if (legSignal?.aborted) {
          const msg = `Run ${fanoutRunId} cancelled.`;
          if (legRecords) {
            legRecords[legIndex]!.state = "failed";
            legRecords[legIndex]!.error = msg;
            syncParent?.();
          }
          liveRuns.updateFanoutLeg(fanoutRunId, legIndex, { state: "error", error: msg });
          return { label: leg.label, error: msg };
        }
        try {
          // Parent handles `idempotencyKey` when `runs` is present; namespace per leg otherwise.
          const legIdempotencyKey = runs
            ? undefined
            : req.idempotencyKey
              ? `${req.idempotencyKey}:leg:${legIndex}`
              : undefined;
          const legReq: DelegationRequest = {
            ...req,
            idempotencyKey: legIdempotencyKey,
            retryFailed: runs ? undefined : req.retryFailed,
            ...(legSignal ? { signal: legSignal } : {}),
            fanoutParent: {
              runId: fanoutRunId,
              legIndex,
              legLabel: leg.label,
              totalLegs: prepared.length,
            },
            ...(leg.model ? { model: leg.model } : {}),
            ...(leg.model
              ? { modelOrigin: leg.automatic ? ("automatic" as const) : ("explicit" as const) }
              : {}),
            // The model is now a canonical fixed variant. Its tier was already
            // reconciled above; a second inherited effort must not re-tier it.
            ...(leg.model ? { effort: undefined } : {}),
            // `!== undefined`, not truthiness: an empty task used to fall back to
            // the joined prompt of every task, running all the others again.
            ...(leg.prompt !== undefined ? { args: { ...singleArgs, prompt: leg.prompt } } : {}),
          };

          let delegation: Delegation;
          if (runs && dispatchLeg) {
            const dispatched = await dispatchLeg(legReq);
            if (dispatched.kind === "completed") {
              delegation = dispatched.delegation;
            } else if (dispatched.kind === "saved") {
              delegation = delegationFromSettledRecord(dispatched.record);
            } else {
              const legRunId = dispatched.record.runId;
              const legHandle = runs.liveHandle(legRunId);
              if (legRecords) {
                // The child may have been admitted after dispatch took its snapshot:
                // read its live record and install the observer in the same step.
                const live = legHandle?.record ?? dispatched.record;
                legRecords[legIndex]!.runId = legRunId;
                legRecords[legIndex]!.state = live.state === "running" ? "running" : "queued";
                if (live.model) legRecords[legIndex]!.model = live.model;
                if (legHandle) {
                  legHandle.onRunning = (model) => {
                    legRecords[legIndex]!.state = "running";
                    if (model) legRecords[legIndex]!.model = model;
                    syncParent?.();
                  };
                }
                syncParent?.();
              }
              if (!legHandle) {
                const settled = runs.get(legRunId);
                if (
                  settled &&
                  (settled.state === "completed" || settled.state === "timed_out") &&
                  settled.output !== undefined
                ) {
                  delegation = delegationFromSettledRecord(settled);
                } else {
                  throw Object.assign(
                    new Error(settled?.error ?? `Fan-out leg ${legRunId} ended unexpectedly.`),
                    { runId: legRunId },
                  );
                }
              } else {
                const onAbort = () => legHandle.controller.abort(legSignal?.reason);
                if (legSignal) {
                  if (legSignal.aborted) onAbort();
                  else legSignal.addEventListener("abort", onAbort, { once: true });
                }
                try {
                  delegation = await legHandle.promise;
                } finally {
                  if (legSignal) legSignal.removeEventListener("abort", onAbort);
                }
              }
            }
          } else if (runLeg) {
            delegation = await runLeg(legReq);
          } else {
            throw new Error("executeFanout requires either dispatchLeg or runLeg.");
          }

          if (legRecords) {
            if (delegation.runId) legRecords[legIndex]!.runId = delegation.runId;
            if (delegation.model) legRecords[legIndex]!.model = delegation.model;
            legRecords[legIndex]!.state = delegation.timedOut ? "timed_out" : "completed";
            legRecords[legIndex]!.tokens = delegation.usage.totalTokens;
            if (delegation.sessionId) legRecords[legIndex]!.sessionId = delegation.sessionId;
            syncParent?.();
          }
          liveRuns.updateFanoutLeg(fanoutRunId, legIndex, {
            ...(delegation.model ? { model: delegation.model } : {}),
            state: delegation.timedOut ? "timed_out" : "done",
            tokens: delegation.usage.totalTokens,
            usage: delegation.usage,
          });
          return { label: leg.label, delegation };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const info = err as Partial<Delegation> | undefined;
          const record = legRecords?.[legIndex];
          const runId = info?.runId ?? record?.runId;
          const telemetry = info?.usage ? info : runId ? runs?.get(runId) : undefined;
          const failure = telemetry?.usage
            ? {
                model: telemetry.model,
                usage: telemetry.usage,
                usageKnown: telemetry.usageKnown === true,
                numTurns: telemetry.numTurns ?? 0,
              }
            : undefined;
          if (record) {
            if (runId) record.runId = runId;
            if (failure?.model) record.model = failure.model;
            if (failure) record.tokens = failure.usage.totalTokens;
            record.state = "failed";
            record.error = message;
            syncParent?.();
          }
          liveRuns.updateFanoutLeg(fanoutRunId, legIndex, {
            state: "error",
            error: message,
            ...(failure
              ? { model: failure.model, usage: failure.usage, tokens: failure.usage.totalTokens }
              : {}),
          });
          return { label: leg.label, error: message, ...(failure ? { failure } : {}) };
        }
      }),
    );
  };

  if (!runs) {
    const startedAt = now();
    const fanoutRunId = liveRuns.start({
      tool: req.tool.name,
      mode: "plan",
      clientRef: req.clientRef,
      ...(req.title ? { title: req.title } : {}),
      fanoutLegs: prepared.map((l) => ({
        label: l.label,
        ...(l.model ? { model: l.model } : {}),
      })),
    });
    const results = await runPreparedLegs(fanoutRunId, req.signal);
    liveRuns.finish(fanoutRunId, {
      ...completedFromFanout(req.tool.name, results),
      startedAt,
    });
    return { kind: "completed", runId: fanoutRunId, results };
  }

  let resolveLegs!: (res: FanoutLegResult[]) => void;
  const legsPromise = new Promise<FanoutLegResult[]>((r) => {
    resolveLegs = r;
  });

  const handle = runs.start(
    {
      tool: req.tool.name,
      lane: "read",
      priority: req.priority ?? "high",
      cwd: path.resolve(req.cwd),
      ...(req.dirs?.length ? { dirs: req.dirs } : {}),
      ...(req.model ? { model: req.model, requestedModel: req.model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
      ...(attempt !== undefined ? { attempt } : {}),
      ...(priorAttemptRunId ? { priorAttemptRunId } : {}),
      fingerprint: fanoutFingerprint,
      timeoutSec: req.timeoutSec,
      ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
      ...(req.maxCacheReadTokens !== undefined
        ? { maxCacheReadTokens: req.maxCacheReadTokens }
        : {}),
      ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
      fanoutParent: true,
      ...(req.briefPrecedence ? { briefPrecedence: true } : {}),
      ...(req.title ? { title: req.title } : {}),
      ...(req.client ? { client: req.client } : {}),
    },
    async (ctx) => {
      const startedAt = now();
      const fanoutRunId = ctx.runId;
      const legRecords: FanoutLegRecord[] = prepared.map((l) => ({
        label: l.label,
        ...(l.model ? { model: l.model } : {}),
        state: "queued" as const,
      }));
      const syncParent = () => ctx.onFanout(buildFanoutSummary(legRecords));
      liveRuns.start({
        runId: fanoutRunId,
        tool: req.tool.name,
        mode: "plan",
        clientRef: req.clientRef,
        ...(req.title ? { title: req.title } : {}),
        fanoutLegs: prepared.map((l) => ({
          label: l.label,
          ...(l.model ? { model: l.model } : {}),
        })),
      });
      syncParent();
      ctx.markRunning(req.model);

      let results: FanoutLegResult[] = [];
      try {
        results = await runPreparedLegs(fanoutRunId, ctx.signal, legRecords, syncParent);
      } finally {
        resolveLegs(results);
        // A cancelled parent reads `cancelled` in get_run, so agy_status must not
        // report it `ok` just because a leg answered before the cancel (LIVE-2).
        liveRuns.finish(fanoutRunId, {
          ...completedFromFanout(req.tool.name, results),
          ...(ctx.signal.aborted
            ? { status: "error" as const, error: `Run ${fanoutRunId} cancelled.` }
            : {}),
          startedAt,
        });
      }
      if (ctx.signal.aborted) {
        throw Object.assign(new Error(`Run ${fanoutRunId} cancelled.`), fanoutUsage(results));
      }
      return aggregateFanoutDelegation(fanoutRunId, results, maxOutputChars, redactErrors);
    },
  );
  liveFanoutResults.set(handle, legsPromise);

  return awaitFanoutHandle({
    handle,
    legsPromise,
    runs,
    signal: req.signal,
    background,
    waitSec,
    keepAliveOnDisconnect,
    abortHandleOnSignal: true,
  });
}
