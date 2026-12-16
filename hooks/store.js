/**
 * The monitor's one task model, built fresh for each drawing from what the
 * mod holds: the server's `agy_status` snapshot (the authority on run state)
 * and the tool calls this session made (the authority on what Claude asked
 * and how the call itself ended).
 *
 * Kept apart on purpose:
 * - task state  : queued / running / completed / failed / timed_out /
 *                 cancelled / interrupted (the run), or `starting` (a call
 *                 in flight with no run seen yet) and `unknown` (a run the
 *                 server no longer reports).
 * - call outcome: running / answered / dispatched / error / denied (the tool
 *                 call). A `dispatched` call returned while its run goes on.
 *
 * Pure: no `claude-code` import, so Vitest tests it directly.
 */

import { sanitizeText } from "./parser.js";

export const TERMINAL_STATES = new Set([
  "completed",
  "paused",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
]);
export const ACTIVE_STATES = new Set(["queued", "running", "starting"]);
/** Finished states that need a look: they never read as plain success. */
export const PROBLEM_STATES = new Set([
  "paused",
  "failed",
  "timed_out",
  "interrupted",
  "unknown",
  "not_started",
]);

/** Problem runs and refusals observed after `since` (the last time the monitor was seen). */
export function attentionOf(tasks, since) {
  return attentionRuns(tasks).filter((t) => attentionTime(t) > (since ?? 0));
}

function attentionTime(task) {
  return task.finishedAt ?? task.updatedAt ?? task.startedAt ?? 0;
}

/** Keep pre-dispatch refusals visible without counting them as executed runs. */
export function attentionRuns(tasks) {
  return [...tasks.finished.filter(needsAttention), ...tasks.refused].sort(
    (a, b) => attentionTime(b) - attentionTime(a),
  );
}

export function needsAttention(task) {
  if (!task) return false;
  if (PROBLEM_STATES.has(task.state)) return true;
  if (task.state !== "completed") return false;
  const { fanout } = task;
  return (
    task.resumed === false ||
    Boolean(task.warning) ||
    Boolean(
      fanout && (fanout.done < fanout.total || fanout.legs?.some((leg) => leg.status !== "ok")),
    )
  );
}

/** Word, theme color and one-glyph ASCII mark for each state; color never stands alone. */
export const STATE_LOOK = {
  starting: { word: "starting", short: "init", mark: ".", color: "subtle" },
  queued: { word: "queued", short: "wait", mark: ".", color: "subtle" },
  running: { word: "running", short: "run", mark: "*", color: "warning" },
  paused: { word: "paused", short: "paus", mark: "=", color: "warning" },
  completed: { word: "done", short: "done", mark: "+", color: "success" },
  failed: { word: "failed", short: "fail", mark: "x", color: "error" },
  timed_out: { word: "timed out", short: "time", mark: "!", color: "error" },
  cancelled: { word: "cancelled", short: "canc", mark: "-", color: "subtle" },
  interrupted: { word: "interrupted", short: "intr", mark: "!", color: "warning" },
  not_started: { word: "not started", short: "none", mark: "-", color: "subtle" },
  unknown: { word: "unknown", short: "?", mark: "?", color: "subtle" },
};

export function lookOf(state) {
  return STATE_LOOK[state] ?? STATE_LOOK.unknown;
}

/** Server/header run state words -> task state. */
export function normalizeRunState(state) {
  switch (state) {
    case "queued":
    case "running":
    case "paused":
    case "completed":
    case "failed":
    case "timed_out":
    case "cancelled":
    case "interrupted":
      return state;
    case "ok":
      return "completed";
    case "error":
      return "failed";
    default:
      return "unknown";
  }
}

const CANCELLED_ERR_RE =
  /^(?:(?:agy )?run (?:[A-Za-z0-9._:-]+ )?)?cancell?ed\b(?:\s+(?:by|via|on)\b|[.!]|$)/i;
const INTERRUPTED_ERR_RE =
  /^(?:(?:agy )?run (?:[A-Za-z0-9._:-]+ )?)?interrupted\b(?:\s+(?:by|via|on)\b|[.!]|$)/i;

function finishedStateOf(record) {
  if (record.status === "ok") return "completed";
  if (record.status === "paused") return "paused";
  if (record.status === "timed_out") return "timed_out";
  if (record.status === "cancelled" || record.finishedReason === "cancelled") {
    return "cancelled";
  }
  const err = typeof record.error === "string" ? record.error.trim() : "";
  if (CANCELLED_ERR_RE.test(err)) return "cancelled";
  if (
    record.status === "interrupted" ||
    record.finishedReason === "interrupted" ||
    INTERRUPTED_ERR_RE.test(err)
  ) {
    return "interrupted";
  }
  return "failed";
}

function num(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function shortTool(tool) {
  return typeof tool === "string" ? tool : "agy";
}

/** A queued route candidate is provisional until the bridge observes execution. */
export function actualModelOf(run) {
  const state = run.runState ?? run.state ?? run.status;
  if (state === "queued") return undefined;
  const executed =
    state === "completed" ||
    state === "ok" ||
    [run.stepIndex, run.lastStep, run.tokens, run.numTurns, run.usage?.totalTokens].some(
      (value) => num(value) > 0,
    );
  return executed && typeof run.model === "string" ? run.model : undefined;
}

function fromActiveRun(run) {
  return {
    id: run.runId,
    runId: run.runId,
    tool: shortTool(run.tool),
    label: null,
    title: typeof run.title === "string" ? run.title : null,
    prompt: null,
    model: run.model,
    actualModel: actualModelOf(run),
    requestedModel: run.requestedModel,
    effort: run.effort,
    state: normalizeRunState(run.state),
    write: run.mode === "accept-edits",
    startedAt: num(run.startedAt),
    updatedAt: num(run.updatedAt),
    stepIndex: num(run.stepIndex) ?? 0,
    stepType: typeof run.stepType === "string" ? run.stepType : "",
    preview: typeof run.preview === "string" ? run.preview : "",
    ...(typeof run.clientRef === "string" ? { clientRef: run.clientRef } : {}),
    tokens: num(run.tokens),
    tokensKnown: num(run.tokens) !== undefined && run.tokens > 0,
    ...(run.fanout
      ? {
          fanout: {
            done: num(run.fanout.completed) ?? 0,
            total: num(run.fanout.total) ?? 0,
            kind: "settled",
            ...legsOf(run.fanout),
          },
        }
      : {}),
    sessionId: run.conversationId,
    callOutcome: null,
    source: "live",
  };
}

/** At most this many legs are kept: the `delegate_many` limit, MAX_FANOUT in src/tools.ts. */
const MAX_LEGS = 8;

/**
 * A fan-out's legs as the monitor keeps them. A live leg reports `state`, a
 * finished one `status`; either becomes `status`. The model stays so the
 * monitor can say what each leg runs on.
 */
function legsOf(fanout) {
  if (!Array.isArray(fanout?.legs)) return {};
  const legs = fanout.legs
    .filter((leg) => leg && typeof (leg.status ?? leg.state) === "string")
    .slice(0, MAX_LEGS)
    .map((leg) => ({
      label: sanitizeText(leg.label, 80),
      status: sanitizeText(leg.status ?? leg.state, 32),
      ...(typeof leg.model === "string" && leg.model ? { model: sanitizeText(leg.model, 80) } : {}),
      ...(num(leg.stepIndex) !== undefined ? { stepIndex: num(leg.stepIndex) } : {}),
      ...(leg.error ? { error: sanitizeText(leg.error, 160) } : {}),
    }));
  return legs.length ? { legs } : {};
}

function completionMetadata(rec) {
  const { legs } = legsOf(rec.fanout);
  const resumed = rec.resumed ?? rec.continuation?.resumed;
  return {
    ...(typeof resumed === "boolean" ? { resumed } : {}),
    ...(rec.requestedSession ? { requestedSession: sanitizeText(rec.requestedSession, 160) } : {}),
    ...(rec.requestedModel ? { requestedModel: sanitizeText(rec.requestedModel, 80) } : {}),
    ...(Array.isArray(rec.attempts) && rec.attempts.length > 0 ? { failedOver: true } : {}),
    ...(rec.warning ? { warning: sanitizeText(rec.warning, 400) } : {}),
    ...(rec.fanout
      ? {
          fanout: {
            done: num(rec.fanout.answered) ?? 0,
            total: num(rec.fanout.total) ?? 0,
            kind: "answered",
            ...(legs ? { legs } : {}),
          },
        }
      : {}),
  };
}

function fromRecentRun(rec) {
  return {
    id: rec.runId,
    runId: rec.runId,
    tool: shortTool(rec.tool),
    label: null,
    title: typeof rec.title === "string" ? rec.title : null,
    prompt: null,
    model: rec.model,
    actualModel: actualModelOf(rec),
    effort: rec.effort,
    state: finishedStateOf(rec),
    write: rec.mode === "accept-edits",
    startedAt: num(rec.startedAt),
    finishedAt: num(rec.finishedAt),
    durationMs: num(rec.durationMs),
    tokens: num(rec.usage?.totalTokens),
    tokensKnown: rec.usageKnown !== false && num(rec.usage?.totalTokens) !== undefined,
    ...completionMetadata(rec),
    sessionId: rec.sessionId,
    ...(typeof rec.clientRef === "string" ? { clientRef: rec.clientRef } : {}),
    ...(typeof rec.failureKind === "string" ? { failureKind: rec.failureKind } : {}),
    error: typeof rec.error === "string" ? rec.error : undefined,
    finishedReason: rec.finishedReason,
    deniedActions: num(rec.deniedActions) ?? 0,
    callOutcome: null,
    source: "recent",
  };
}

function fromCallRecord(call, snapshotAt) {
  const headerState = call.runState ? normalizeRunState(call.runState) : null;
  const isRefusal = !call.runId && (call.outcome === "error" || call.outcome === "denied");
  let state;
  if (isRefusal) {
    // Refused before dispatch: call outcome only, never a failed run or elapsed 0s.
    state = "not_started";
  } else if (call.outcome === "dispatched") {
    // The call returned while the run went on. A snapshot taken after that
    // which no longer lists the run cannot say how it ended.
    state =
      snapshotAt !== undefined && snapshotAt > call.finishedAt
        ? "unknown"
        : (headerState ?? "unknown");
  } else if (call.outcome === "answered") {
    state = headerState && TERMINAL_STATES.has(headerState) ? headerState : "completed";
    if (call.timedOut) state = "timed_out";
  } else {
    state = "failed";
  }
  return {
    id: call.runId ?? `call:${call.toolUseId}`,
    runId: call.runId,
    tool: shortTool(call.tool),
    label: call.label ?? null,
    title: call.title ?? null,
    prompt: call.prompt ?? null,
    promptTruncated: call.promptTruncated,
    model: call.model ?? call.requestedModel,
    actualModel: actualModelOf(call),
    ...completionMetadata(call),
    // The tool result's `failover:` header is the call's attempt evidence.
    ...(typeof call.failover === "string" && call.failover.trim() ? { failedOver: true } : {}),
    effort: call.effort ?? call.requestedEffort,
    state,
    write: call.write === true,
    startedAt: num(call.startedAt),
    ...(state === "not_started" ? { updatedAt: num(call.finishedAt) } : {}),
    ...(state === "unknown"
      ? { updatedAt: num(call.unknownAt) ?? num(snapshotAt) ?? num(call.finishedAt) }
      : {}),
    ...(TERMINAL_STATES.has(state) ? { finishedAt: num(call.finishedAt) } : {}),
    ...(TERMINAL_STATES.has(state) ? { durationMs: num(call.durationMs) } : {}),
    tokens: num(call.tokens),
    tokensKnown: num(call.tokens) !== undefined && !call.usageIncomplete,
    sessionId: call.sessionId,
    error: call.error,
    ...(call.terminal && call.terminal.runId === call.runId
      ? {
          ...call.terminal,
          title: call.title ?? call.terminal.title,
          prompt: call.prompt ?? null,
          label: call.label ?? null,
          requestedModel: call.requestedModel ?? call.terminal.requestedModel,
        }
      : {}),
    callOutcome: call.outcome,
    toolUseId: call.toolUseId,
    cwd: call.cwd,
    source: "call",
  };
}

/**
 * Builds the task list. `activeCalls` and `completedCalls` are keyed by
 * `tool_use_id`; snapshot runs are keyed by `runId`.
 */
export function buildTasks({ snapshot, snapshotAt, activeCalls, completedCalls }) {
  const byId = new Map();
  const calls = Object.values(completedCalls ?? {}).filter((c) => c && TASK_TOOL_OK(c.tool));
  const callByRun = new Map();
  for (const c of calls) if (c.runId) callByRun.set(c.runId, c);

  const activeRuns = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  const recentRuns = Array.isArray(snapshot?.recentRuns) ? snapshot.recentRuns : [];

  for (const run of activeRuns) {
    if (!run || typeof run.runId !== "string") continue;
    byId.set(run.runId, fromActiveRun(run));
  }
  for (const rec of recentRuns) {
    if (!rec || typeof rec.runId !== "string" || byId.has(rec.runId)) continue;
    byId.set(rec.runId, fromRecentRun(rec));
  }
  // Tool-call records: label and call outcome for known runs; their own row
  // for runs the snapshot does not hold (not fetched yet, or evicted).
  // When a failed call has no runId in text/_meta, tie it uniquely by clientRef
  // to its finished run so it never splits into an unlabeled failed row + ghost refusal.
  const recentByRef = new Map();
  const recentRefCounts = new Map();
  for (const t of byId.values()) {
    if (t.source !== "recent" || !t.clientRef) continue;
    recentRefCounts.set(t.clientRef, (recentRefCounts.get(t.clientRef) ?? 0) + 1);
    recentByRef.set(t.clientRef, t);
  }
  const callRefCounts = new Map();
  for (const c of calls) {
    if (!c.runId && c.clientRef) {
      callRefCounts.set(c.clientRef, (callRefCounts.get(c.clientRef) ?? 0) + 1);
    }
  }
  for (const call of calls) {
    const byRef =
      !call.runId &&
      call.clientRef &&
      callRefCounts.get(call.clientRef) === 1 &&
      recentRefCounts.get(call.clientRef) === 1
        ? recentByRef.get(call.clientRef)
        : undefined;
    // Older bridges can return a failed call without its run ID. Only a
    // matching failure during the call can supply the missing identity.
    const compatible =
      byRef &&
      call.outcome === "error" &&
      call.tool === byRef.tool &&
      !callByRun.has(byRef.runId) &&
      ["paused", "failed", "timed_out", "interrupted", "cancelled"].includes(byRef.state) &&
      byRef.startedAt >= call.startedAt &&
      byRef.finishedAt <= call.finishedAt;
    const known = call.runId ? byId.get(call.runId) : compatible ? byRef : undefined;
    if (known) {
      known.requestedModel ??= call.requestedModel;
      known.requestedSession ??= call.requestedSession;
      known.resumed ??= call.resumed;
      known.warning ??= call.warning;
      known.label = call.label ?? known.label;
      known.title = call.title ?? known.title;
      if (call.prompt) {
        known.prompt = call.prompt;
        known.promptTruncated = call.promptTruncated;
      }
      known.callOutcome = call.outcome ?? known.callOutcome;
      known.toolUseId = call.toolUseId;
      if (call.cwd) known.cwd = call.cwd;
      if (!known.effort && (call.effort ?? call.requestedEffort)) {
        known.effort = call.effort ?? call.requestedEffort;
      }
      continue;
    }
    const task = fromCallRecord(
      call,
      snapshot?.activeRunsOmitted > 0 ? call.unknownAt : snapshotAt,
    );
    if (!byId.has(task.id)) byId.set(task.id, task);
  }

  // In-flight calls have no run id until they return. A bridge that lists
  // `client_ref` in its features reports, on each live run, the reference its
  // call sent (this mod sends the call's tool_use_id), so a call takes exactly
  // its own run, and a run tagged by any other call is never borrowed. Against
  // an older bridge, attach a call to a live run only when exactly one
  // unclaimed run of that tool started after it; otherwise show it as
  // `starting` unless enough runs exist to cover it.
  const exactRefs =
    Array.isArray(snapshot?.server?.features) && snapshot.server.features.includes("client_ref");
  const inflight = Object.values(activeCalls ?? {})
    .filter((c) => c && TASK_TOOL_OK(c.tool))
    .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  const claimed = new Set([...callByRun.keys()]);
  const byTool = new Map();
  for (const c of inflight) {
    if (!byTool.has(c.tool)) byTool.set(c.tool, []);
    byTool.get(c.tool).push(c);
  }
  const attach = (call, run) => {
    run.requestedModel ??= call.requestedModel;
    run.label = call.label ?? run.label;
    run.title = call.title ?? run.title;
    if (call.prompt) {
      run.prompt = call.prompt;
      run.promptTruncated = call.promptTruncated;
    }
    run.callOutcome = "running";
    run.toolUseId = call.toolUseId;
    if (call.cwd) run.cwd = call.cwd;
    if (!run.effort && call.requestedEffort) run.effort = call.requestedEffort;
    claimed.add(run.id);
  };
  // Exact-reference pre-pass across tools so a `follow_up` checkpoint resume
  // (which creates a live `delegate` successor carrying the same clientRef)
  // attaches cleanly instead of leaving a ghost "starting" follow_up row.
  const refCount = (items) => {
    const n = new Map();
    for (const it of items) if (it.clientRef) n.set(it.clientRef, (n.get(it.clientRef) ?? 0) + 1);
    return n;
  };
  const allLiveRuns = [...byId.values()].filter((t) => t.source === "live" && !claimed.has(t.id));
  const allCallsByRef = refCount(inflight);
  const allRunsByRef = refCount(allLiveRuns);
  const matchedCalls = new Set();
  for (const c of inflight) {
    if (!c.clientRef) continue;
    if (allCallsByRef.get(c.clientRef) !== 1 || allRunsByRef.get(c.clientRef) !== 1) continue;
    const own = allLiveRuns.find(
      (t) =>
        !claimed.has(t.id) &&
        t.clientRef === c.clientRef &&
        (t.tool === c.tool || (c.tool === "follow_up" && t.tool === "delegate")),
    );
    if (own) {
      attach(c, own);
      matchedCalls.add(c);
    }
  }
  for (const [tool, list] of byTool) {
    const toolRuns = [...byId.values()].filter(
      (t) => t.source === "live" && t.tool === tool && !claimed.has(t.id),
    );
    const unmatchedCalls = [];
    // Calls whose own run the bridge has not listed yet: never matched by timing.
    const awaitingOwnRun = [];
    for (const c of list) {
      if (matchedCalls.has(c)) continue;
      if (exactRefs && c.clientRef) awaitingOwnRun.push(c);
      else unmatchedCalls.push(c);
    }
    // A run that carries a reference belongs to the call that sent it.
    const unmatchedRuns = toolRuns.filter((t) => !claimed.has(t.id) && !t.clientRef);
    const compatibleRunsFor = (callEntry, runs, calls) => {
      const timeCompat = runs.filter(
        (t) => (t.startedAt ?? 0) >= (callEntry.startedAt ?? 0) - 2000,
      );
      if (callEntry.requestedModel && timeCompat.length > 1) {
        const modelMatches = timeCompat.filter((t) => t.model === callEntry.requestedModel);
        const sharedModel = calls.some(
          (other) => other !== callEntry && other.requestedModel === callEntry.requestedModel,
        );
        if (modelMatches.length > 0 && !sharedModel) return modelMatches;
      }
      return timeCompat;
    };
    let progressed = true;
    while (progressed && unmatchedCalls.length > 0 && unmatchedRuns.length > 0) {
      progressed = false;
      let matchCall = null;
      let matchRun = null;
      // Compatibility once per pass: call -> runs, and how many calls fit each run.
      const compatOf = new Map(
        unmatchedCalls.map((c) => [c, compatibleRunsFor(c, unmatchedRuns, unmatchedCalls)]),
      );
      const callsPerRun = new Map();
      for (const runs of compatOf.values()) {
        for (const r of runs) callsPerRun.set(r, (callsPerRun.get(r) ?? 0) + 1);
      }
      // Attach a call to a run only when that run fits no other call and the call
      // is the sole fit of no other run. A call that also fits an external
      // delegate started just before it then stays unattached instead of
      // borrowing that run's progress (PR #102 review). Each pass recounts, so
      // once other calls claim their runs a call takes the one run left that
      // fits it: without references two calls started in the same moment cannot
      // be told apart, and leaving both unattached would keep them at "starting".
      for (const callEntry of unmatchedCalls) {
        const exclusive = compatOf.get(callEntry).filter((r) => callsPerRun.get(r) === 1);
        if (exclusive.length !== 1) continue;
        matchCall = callEntry;
        matchRun = exclusive[0];
        break;
      }
      if (matchCall && matchRun) {
        attach(matchCall, matchRun);
        const ci = unmatchedCalls.indexOf(matchCall);
        if (ci >= 0) unmatchedCalls.splice(ci, 1);
        const ri = unmatchedRuns.indexOf(matchRun);
        if (ri >= 0) unmatchedRuns.splice(ri, 1);
        progressed = true;
      }
    }
    const earliest = unmatchedCalls[0]?.startedAt ?? 0;
    const remainingCandidates = unmatchedRuns.filter((t) => (t.startedAt ?? 0) >= earliest - 2000);
    for (const c of [...awaitingOwnRun, ...unmatchedCalls.slice(remainingCandidates.length)]) {
      const id = `call:${c.toolUseId}`;
      byId.set(id, {
        id,
        tool: tool,
        label: c.label ?? null,
        title: c.title ?? null,
        prompt: c.prompt ?? null,
        promptTruncated: c.promptTruncated,
        model: c.requestedModel,
        effort: c.requestedEffort,
        state: "starting",
        write: c.write === true,
        startedAt: num(c.startedAt),
        tokens: undefined,
        tokensKnown: false,
        callOutcome: "running",
        toolUseId: c.toolUseId,
        cwd: c.cwd,
        source: "inflight",
      });
    }
  }

  const all = [...byId.values()];
  const active = all
    .filter((t) => ACTIVE_STATES.has(t.state))
    .sort((a, b) => rankActive(a) - rankActive(b) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
  const refused = all
    .filter((t) => t.state === "not_started")
    .sort(
      (a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0) || String(b.id).localeCompare(String(a.id)),
    );
  const finished = all
    .filter((t) => !ACTIVE_STATES.has(t.state) && t.state !== "not_started")
    .sort(
      (a, b) =>
        (b.finishedAt ?? b.startedAt ?? 0) - (a.finishedAt ?? a.startedAt ?? 0) ||
        String(b.id).localeCompare(String(a.id)),
    );
  return { active, finished, refused, byId: new Map(all.map((t) => [t.id, t])) };
}

function TASK_TOOL_OK(tool) {
  return (
    tool === "delegate" ||
    tool === "delegate_many" ||
    tool === "analyze_files" ||
    tool === "deep_search" ||
    tool === "web_lookup" ||
    tool === "adversarial_review" ||
    tool === "follow_up"
  );
}

function rankActive(t) {
  return t.state === "running" ? 0 : t.state === "starting" ? 1 : 2;
}

/** The task to show: the selected one while it exists, else the newest active, else the newest finished. */
export function resolveSelection(tasks, selectedId) {
  if (selectedId && tasks.byId.has(selectedId)) return tasks.byId.get(selectedId);
  return tasks.active[0] ?? tasks.finished[0] ?? null;
}

/** Elapsed time for a task: run time while active, recorded duration when finished. */
export function elapsedOf(task, now) {
  if (!task) return undefined;
  if (ACTIVE_STATES.has(task.state)) {
    return task.startedAt !== undefined ? Math.max(0, now - task.startedAt) : undefined;
  }
  if (task.durationMs !== undefined) return task.durationMs;
  if (task.finishedAt !== undefined && task.startedAt !== undefined) {
    return Math.max(0, task.finishedAt - task.startedAt);
  }
  return undefined;
}

export function summarize(tasks) {
  const counts = { running: 0, queued: 0, starting: 0 };
  for (const t of tasks.active) counts[t.state] = (counts[t.state] ?? 0) + 1;
  return {
    ...counts,
    active: tasks.active.length,
    newest: tasks.active[0] ?? null,
  };
}

/** `2 running, 1 queued` style aggregate; null when nothing is active. */
export function summaryText(summary) {
  const parts = [];
  if (summary.running) parts.push(`${summary.running} running`);
  if (summary.starting) parts.push(`${summary.starting} starting`);
  if (summary.queued) parts.push(`${summary.queued} queued`);
  return parts.length ? parts.join(", ") : null;
}

/**
 * Folds a fresh snapshot's progress into the per-run event log: a new entry
 * when a run's step or preview changed, stamped with the run's own
 * `updatedAt` (not the poll time). Keeps the last 3 per run, 30 runs.
 */
export function foldEvents(prev, snapshot) {
  const next = { ...(prev ?? {}) };
  let changed = !prev;
  const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  for (const run of runs) {
    if (!run || typeof run.runId !== "string") continue;
    const list = Array.isArray(next[run.runId]) ? next[run.runId] : [];
    const last = list[list.length - 1];
    const step = num(run.stepIndex) ?? 0;
    const text = typeof run.preview === "string" ? run.preview.slice(0, 200) : "";
    if (last && last.step === step && last.text === text) continue;
    if (!text && step === 0) continue;
    changed = true;
    next[run.runId] = [
      ...list,
      {
        at: num(run.updatedAt) ?? 0,
        step,
        stepType: typeof run.stepType === "string" ? run.stepType.slice(0, 32) : "",
        text,
      },
    ].slice(-3);
  }
  const ids = Object.keys(next);
  if (ids.length > 30) {
    const keep = new Set(
      ids
        .map((id) => [id, next[id][next[id].length - 1]?.at ?? 0])
        .sort((a, b) => b[1] - a[1])
        .slice(0, 30)
        .map(([id]) => id),
    );
    for (const id of ids) if (!keep.has(id)) delete next[id];
    changed = true;
  }
  // The same object when nothing changed, so the caller can skip the write.
  return changed ? next : prev;
}

/** Freshness of the snapshot for the connection line. */
export function freshnessOf(fresh, now, staleAfterMs) {
  const f = fresh ?? {};
  if (f.status === "timed_out")
    return { word: "Refresh timed out", color: "warning", age: ageOf(f, now) };
  if (f.status === "error") return { word: "Refresh failed", color: "error", age: ageOf(f, now) };
  if (f.lastSuccessAt === undefined || f.lastSuccessAt === null) {
    return { word: f.status === "refreshing" ? "loading" : "no data yet", color: "subtle" };
  }
  const age = Math.max(0, now - f.lastSuccessAt);
  if (age > staleAfterMs) return { word: "stale", color: "warning", age };
  return { word: f.status === "refreshing" ? "refreshing" : "live", color: "success", age };
}

function ageOf(f, now) {
  return f.lastSuccessAt !== undefined && f.lastSuccessAt !== null
    ? Math.max(0, now - f.lastSuccessAt)
    : undefined;
}

/**
 * Keep a bounded terminal summary per dispatch when it leaves the server window.
 * Freezes the first observation time (`unknownAt`) at which a dispatched call
 * disappeared from the server snapshot so its attention-band timestamp does not
 * advance on subsequent polls. Returns a new map only when changed, else null.
 */
export function stampMissingDispatchedCalls(completedCalls, snapshot, snapshotAt) {
  if (typeof snapshotAt !== "number" || !Number.isFinite(snapshotAt)) return null;
  if (!snapshot || typeof snapshot !== "object" || !completedCalls) return null;
  const knownIds = new Set();
  const terminalById = new Map();
  for (const r of Array.isArray(snapshot.activeRuns) ? snapshot.activeRuns : []) {
    if (r && typeof r.runId === "string") knownIds.add(r.runId);
  }
  for (const r of Array.isArray(snapshot.recentRuns) ? snapshot.recentRuns : []) {
    if (!r || typeof r.runId !== "string" || knownIds.has(r.runId)) continue;
    knownIds.add(r.runId);
    terminalById.set(r.runId, r);
  }
  let changed = false;
  const next = {};
  for (const [id, c] of Object.entries(completedCalls)) {
    if (c && c.outcome === "dispatched" && typeof c.runId === "string") {
      if (c.terminal) {
        next[id] = c;
        continue;
      }
      const recent = terminalById.get(c.runId);
      if (recent) {
        const { unknownAt: _drop, ...rest } = c;
        next[id] = { ...rest, terminal: fromRecentRun(recent) };
        changed = true;
        continue;
      }
      if (snapshot.activeRunsOmitted > 0 && !knownIds.has(c.runId)) {
        next[id] = c;
        continue;
      }
      const missing = snapshotAt > (c.finishedAt ?? 0) && !knownIds.has(c.runId);
      if (missing && typeof c.unknownAt !== "number") {
        next[id] = { ...c, unknownAt: snapshotAt };
        changed = true;
        continue;
      }
      if (!missing && c.unknownAt !== undefined) {
        const { unknownAt: _drop, ...rest } = c;
        next[id] = rest;
        changed = true;
        continue;
      }
    }
    next[id] = c;
  }
  return changed ? next : null;
}

/**
 * How the tool call itself ended, kept apart from the run's state: a call
 * that returned a queued or running run id was `dispatched`, and its run
 * goes on after the call.
 */
export function callOutcomeOf({ header, isError, threw, denied }) {
  if (denied) return { outcome: "denied" };
  if (header?.runId) {
    if (header.runState === "queued" || header.runState === "running") {
      return { outcome: "dispatched", runId: header.runId, runState: header.runState };
    }
    const runState =
      header.runState ?? (header.timedOut ? "timed_out" : isError ? "failed" : "completed");
    return { outcome: "answered", runId: header.runId, runState };
  }
  if (threw || isError) return { outcome: "error" };
  return { outcome: "answered" };
}
