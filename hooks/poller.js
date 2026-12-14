/**
 * Refresh controller for the monitor: server discovery, the `agy_status`
 * poll loop, and on-demand `get_run` loads.
 *
 * - Polls read-only `agy_status({ detail: "live" })` (no subprocess) every
 *   2 s while tasks are active, every 10 s while the monitor is open and
 *   idle, and not at all otherwise. Errors back off 2 s -> 30 s.
 * - One request of each kind in flight; a second ask while one runs is
 *   coalesced into it. Every request has a deadline; a reply after it, or
 *   after the session changed (`/clear`, `/resume`), is dropped.
 * - One timer at a time, from `$.clock.after`, cancelled on `session.end`.
 * - Pauses on a person's Stop so no background call follows an Esc; the
 *   next tool call, `/agy`, monitor open or Refresh resumes it.
 */
import {
  describeUnrecognizedStatus,
  extractFencedOutput,
  extractStructuredContent,
  extractTextFromResult,
  neutralizeOutput,
  PANE_ID,
  runRecordOf,
  sanitizeText,
} from "./parser.js";
import { TIMED_OUT, withDeadline } from "./deadline.ts";
import { actualModelOf, buildTasks, foldEvents, resolveSelection, summarize } from "./store.js";
import { ANIM_REDRAW_MS } from "./ui/shimmer.js";
import {
  readOutputReading,
  readSelectedTask,
  readStopRequest,
  readView,
  writeOutputReading,
  writeStopRequest,
} from "./view-state.ts";
import {
  patchFreshness,
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readFreshness,
  readPaneOpen,
  readRunDetail,
  readSnapshot,
  recordHookFault,
  stampUnknownCalls,
  updateEvents,
  writeConnection,
  writeRunDetail,
  writeSnapshot,
} from "./state.js";

export const ACTIVE_INTERVAL_MS = 2_000;
export const IDLE_INTERVAL_MS = 10_000;
export const MAX_BACKOFF_MS = 30_000;
export const LIVE_DEADLINE_MS = 5_000;
export const FULL_DEADLINE_MS = 30_000;
export const RUN_DEADLINE_MS = 15_000;
/** Maximum time a timed-out raw call blocks replacement requests before expiring. */
export const OUTSTANDING_CEILING_MS = 60_000;
/** A snapshot older than this reads as stale. */
export const STALE_AFTER_MS = 15_000;

let connecting = null;

let timer = null;
let scheduledDelay = null;
let scheduledAt = null;

export function nextPollAt() {
  return timer ? scheduledAt : null;
}

function schedulePoll($, delay, fallbackServer) {
  scheduledDelay = delay;
  scheduledAt = null;
  const handle = $.clock.after(delay, () => {
    void tick($, fallbackServer ?? wakeServer);
  });
  timer = handle;
  void $.clock
    .now()
    .then((now) => {
      if (timer === handle) scheduledAt = now + delay;
    })
    .catch(() => {});
}
let animTimer = null;
let ticking = false;
let pollGen = 0;
let wakePending = false;
let wakeServer = null;
let stoppedByUser = false;
let failures = 0;
let epoch = 0;
let seq = 0;
let appliedSeq = 0;
let applying = Promise.resolve();
const inFlight = { live: null, full: null };
let inFlightFullForced = false;
let pendingForcedFull = null;
// Calls past their deadline that have not settled. `$.mcp.call` takes no
// cancel signal, so replacements wait until settlement, ceiling expiry, or epoch change.
const outstanding = { live: null, full: null };
const releaseOutstanding = { live: null, full: null };
let detailInFlight = null;
let releaseDetailFlight = null;
let detailToken = 0;
let activeDetailLoad = null;
let lastDetailFetch = null;
/** Per-run last fetched output tails (LRU), so paused counts never double-count across view switches. */
const MAX_FETCHED_TAILS = 20;
const lastFetchedTails = new Map();

function rememberFetchedTail(runId, lines) {
  if (!runId) return;
  lastFetchedTails.delete(runId);
  lastFetchedTails.set(runId, lines);
  while (lastFetchedTails.size > MAX_FETCHED_TAILS) {
    const oldest = lastFetchedTails.keys().next().value;
    if (oldest !== undefined) lastFetchedTails.delete(oldest);
  }
}

/** Forgets the output fetch stamp, so the next poll or press loads output again without losing paused watermarks. */
export function resetOutputFetch() {
  lastDetailFetch = null;
}

/** Forgets both the output fetch stamp and cached tails on a session switch. */
export function clearOutputState() {
  lastDetailFetch = null;
  lastFetchedTails.clear();
}

/**
 * How many lines `next` holds beyond `prev`, when both are tails of one
 * stream: the count is exact while the older tail still sits inside the newer
 * one, and null once lines were dropped from the front and nothing says how
 * many. Never guessed.
 */
export function appendedCount(prev, next) {
  if (!Array.isArray(next) || next.length === 0) return 0;
  if (!Array.isArray(prev) || prev.length === 0) return next.length;
  // `drop === prev.length` leaves an empty tail, which would always "match"
  // and claim a count while the whole old window had slid out.
  for (let drop = 0; drop < prev.length; drop += 1) {
    const tail = prev.slice(drop);
    if (tail.length > next.length) continue;
    let same = true;
    for (let i = 0; i < tail.length; i += 1) {
      if (tail[i] !== next[i]) {
        same = false;
        break;
      }
    }
    if (same) return next.length - tail.length;
  }
  return null;
}

/** Keeps a following reader at the newest line; a no-op when the pane is not on Output. */
async function followOutputToEnd($) {
  if ((await readView($)) !== "output") return;
  try {
    await $.ui.scroll({ in: PANE_ID, to: "end" });
  } catch {
    // A surface without a pane, or one that is not on screen, moves nothing.
  }
}

const MISSING_STOP = "Stop unconfirmed. Run missing from status. Check get_run.";

/**
 * A stop request ends when the bridge says the run is no longer active: the
 * monitor never decides on its own that a run stopped.
 */
async function settleStopRequest($, snapshot, observedAt) {
  try {
    const request = await readStopRequest($);
    if (!request || request.requestedAt > observedAt) return;
    const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
    if (runs.some((r) => r && r.runId === request.runId)) {
      if (request.error === MISSING_STOP) {
        await writeStopRequest(
          $,
          { runId: request.runId, requestedAt: request.requestedAt },
          request,
        );
      }
      return;
    }
    const terminal =
      Array.isArray(snapshot?.recentRuns) &&
      snapshot.recentRuns.some((r) => r?.runId === request.runId);
    if (!terminal && (request.error || snapshot?.activeRunsOmitted > 0)) return;
    await writeStopRequest($, terminal ? null : { ...request, error: MISSING_STOP }, request);
  } catch {
    // A failed settle leaves the request visible until the next poll.
  }
}

/**
 * The run the monitor is showing: the stored selection, else the one the
 * renderer falls back to. A background refresh must follow the same run the
 * pane draws, not only an explicitly selected one.
 */
export async function resolvedRunId($, snapshot) {
  const stored = await readSelectedTask($);
  const [activeCalls, completedCalls, fresh] = await Promise.all([
    readActiveCalls($),
    readCompletedCalls($),
    readFreshness($),
  ]);
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  return resolveSelection(tasks, stored)?.runId ?? null;
}

function detailStamp(snapshot, runId) {
  const run = Array.isArray(snapshot?.activeRuns)
    ? snapshot.activeRuns.find((r) => r?.runId === runId)
    : null;
  if (run) return [run.state, run.updatedAt].join(":");
  const terminal = Array.isArray(snapshot?.recentRuns)
    ? snapshot.recentRuns.find((r) => r?.runId === runId)
    : null;
  if (terminal)
    return ["terminal", terminal.status, terminal.failureKind, terminal.finishedAt].join(":");
  return snapshot?.activeRunsOmitted > 0 ? "omitted" : "missing";
}

/** Match the pane's selection and refresh its record only on progress or completion. */
async function refreshVisibleDetail($, snapshot, myEpoch) {
  try {
    const token = detailToken;
    const [view, paneOpen, selected] = await Promise.all([
      readView($),
      readPaneOpen($),
      resolvedRunId($, snapshot),
    ]);
    if (!paneOpen || !selected || view === "activity" || myEpoch !== epoch || stoppedByUser) return;
    const mode = view === "output" ? "output" : "record";
    const stamp = detailStamp(snapshot, selected);
    if (
      lastDetailFetch?.runId === selected &&
      lastDetailFetch.mode === mode &&
      lastDetailFetch.stamp === stamp
    )
      return;
    if (activeDetailLoad?.runId === selected && activeDetailLoad.mode === mode) {
      // A slow get_run must land before loading the terminal record.
      activeDetailLoad.refresh = true;
      return;
    }
    const confirmed = await resolvedRunId($, snapshot);
    if (confirmed !== selected || token !== detailToken || myEpoch !== epoch || stoppedByUser)
      return;
    await fetchRunDetail($, selected, mode);
  } catch (err) {
    if (myEpoch === epoch)
      await recordHookFault($, { kind: "detail_refresh", message: err?.message ?? String(err) });
  }
}

function holdUntilSettled($, kind, raw) {
  releaseOutstanding[kind]?.();
  let done = false;
  let ceilingTimer = null;
  let resolveGate = () => {};
  const gate = new Promise((resolve) => {
    resolveGate = resolve;
  });
  const clear = () => {
    if (done) return;
    done = true;
    ceilingTimer?.cancel();
    if (outstanding[kind] === gate) outstanding[kind] = null;
    if (releaseOutstanding[kind] === clear) releaseOutstanding[kind] = null;
    resolveGate();
  };
  outstanding[kind] = gate;
  releaseOutstanding[kind] = clear;
  ceilingTimer = $.clock.after(OUTSTANDING_CEILING_MS, clear);
  raw.then(clear, clear);
}

export function stopAnimTimer() {
  if (animTimer) {
    animTimer.cancel();
    animTimer = null;
  }
}

/**
 * Schedules a single coalesced `ui.render` invalidation after `ANIM_REDRAW_MS`.
 * Called by `ui.render` hooks only when an active animated surface actually drew,
 * so headless sessions, idle states, screen-reader mode, and hidden surfaces run
 * zero animation timers.
 */
export function scheduleAnimFrame($) {
  if (stoppedByUser || animTimer) return;
  const myEpoch = epoch;
  try {
    animTimer = $.clock.after(ANIM_REDRAW_MS, () => {
      animTimer = null;
      if (stoppedByUser || myEpoch !== epoch) return;
      try {
        $.ui.invalidate("ui.render");
      } catch {
        // Headless or restricted surfaces may not expose ui.invalidate.
      }
    });
  } catch {
    animTimer = null;
  }
}

export function currentEpoch() {
  return epoch;
}

/** Marks a session change: drops pre-switch replies and resets in-flight coalescing. */
export function bumpEpoch() {
  epoch += 1;
  connecting = null;
  wakeServer = null;
  pollGen += 1;
  ticking = false;
  wakePending = false;
  if (timer) {
    timer.cancel();
    timer = null;
    scheduledDelay = null;
  }
  stopAnimTimer();
  failures = 0;
  appliedSeq = seq;
  applying = Promise.resolve();
  inFlight.live = null;
  inFlight.full = null;
  inFlightFullForced = false;
  pendingForcedFull = null;
  detailToken += 1;
  activeDetailLoad = null;
  clearOutputState();
  releaseOutstanding.live?.();
  releaseOutstanding.full?.();
  releaseDetailFlight?.();
}

export function clearStopPause() {
  stoppedByUser = false;
}

export function isStoppedByUser() {
  return stoppedByUser;
}

export function stopPoller($) {
  pollGen += 1;
  // The invalidated tick skips its own reset (its generation is stale), so clear
  // the flag here or a reopened monitor only ever sets wakePending (PR #102 review).
  ticking = false;
  wakePending = false;
  if (timer) {
    timer.cancel();
    timer = null;
    scheduledDelay = null;
  }
  stopAnimTimer();
  try {
    $.ui.status(undefined);
  } catch {
    // Headless surfaces have no status area.
  }
}

export function pauseForStop($) {
  stoppedByUser = true;
  stopPoller($);
}

/** Resolves the server handle `$.mcp.call` expects. */
export async function resolveServer($, fallbackServer = null, callerEpoch = epoch) {
  const current = await readConnection($);
  if (callerEpoch !== epoch) return null;
  if (current.status === "connected" && current.server) return current.server;
  try {
    if (!connecting) {
      const attempt = withDeadline($, $.mcp.connect("antigravity"), LIVE_DEADLINE_MS).finally(
        () => {
          if (connecting === attempt) connecting = null;
        },
      );
      connecting = attempt;
    }
    const conn = await connecting;
    if (callerEpoch !== epoch) return null;
    if (conn === TIMED_OUT) throw new Error("Connecting to Antigravity MCP timed out");
    if (conn && conn.isConnected && conn.server) {
      if (callerEpoch === epoch) {
        await writeConnection($, { status: "connected", server: conn.server });
      }
      return conn.server;
    }
    if (fallbackServer) {
      if (callerEpoch === epoch) {
        await writeConnection($, { status: "connected", server: fallbackServer });
      }
      return fallbackServer;
    }
    if (callerEpoch === epoch) {
      const msg = sanitizeText(conn?.message ?? conn?.reason ?? "server unavailable", 140);
      const changed = current.status !== "unavailable" || current.message !== msg;
      await writeConnection($, {
        status: "unavailable",
        phase: current.phase === "lost" ? "lost" : "startup",
        server: null,
        ...(conn?.reason ? { reason: sanitizeText(conn.reason, 40) } : {}),
        ...(conn?.message ? { message: sanitizeText(conn.message, 160) } : {}),
      });
      if (changed) await recordHookFault($, { kind: "server_unavailable", message: msg });
    }
    return null;
  } catch (err) {
    if (fallbackServer) {
      if (callerEpoch === epoch) {
        await writeConnection($, { status: "connected", server: fallbackServer });
      }
      return fallbackServer;
    }
    if (callerEpoch === epoch) {
      const msg = sanitizeText(err?.message ?? String(err), 160);
      const changed = current.status !== "unavailable" || current.message !== msg;
      await writeConnection($, {
        status: "unavailable",
        phase: current.phase === "lost" ? "lost" : "startup",
        server: null,
        reason: "failed",
        message: msg,
      });
      if (changed) await recordHookFault($, { kind: "server_unavailable", message: msg });
    }
    return null;
  }
}

const FULL_ONLY_KEYS = ["models", "routes", "agents", "skillsLine", "faults"];

function mergeSnapshot(prev, incoming, detail, isNewest) {
  if (!prev || typeof prev !== "object") return incoming;
  if (!isNewest) {
    if (detail !== "full" || prev.detail === "full") return prev;
    // A slow full probe overtaken by a newer live poll still contributes the
    // full-only fields that live polls do not probe, without clobbering with null.
    const out = { ...prev };
    for (const k of FULL_ONLY_KEYS) {
      if (incoming[k] !== undefined && (incoming[k] !== null || out[k] === undefined)) {
        out[k] = incoming[k];
      }
    }
    return out;
  }
  if (detail === "full") return incoming;
  const out = { ...incoming };
  for (const k of FULL_ONLY_KEYS) {
    if (incoming[k] === undefined || incoming[k] === null) out[k] = prev[k] ?? incoming[k];
  }
  return out;
}

/**
 * Fetches `agy_status`. `live` costs no subprocess; `full` probes account
 * quota and models (spawns `agy usage`) and is for explicit refreshes.
 * Resolves the merged snapshot, or null when nothing new was applied.
 */
export function fetchStatusSnapshot($, opts = {}) {
  const detail = opts.detail === "full" ? "full" : "live";
  if (detail === "live" && stoppedByUser && !opts.userAsked) return Promise.resolve(null);
  if (detail === "full" && opts.forceRefresh && inFlight.full && !inFlightFullForced) {
    // Do not reuse a pending ordinary full probe for a forced refresh: queue one
    // forced probe right after the current ordinary full probe (and its raw call) settles.
    if (!pendingForcedFull) {
      const queuedEpoch = epoch;
      const queued = inFlight.full
        .catch(() => null)
        .then(() => (outstanding.full ? outstanding.full.catch(() => null) : null))
        .then(() => {
          if (pendingForcedFull === queued) pendingForcedFull = null;
          if (queuedEpoch !== epoch) return null;
          return fetchStatusSnapshot($, { ...opts, detail: "full", forceRefresh: true });
        });
      pendingForcedFull = queued;
    }
    return pendingForcedFull;
  }
  if (inFlight[detail]) return inFlight[detail];
  if (detail === "full") inFlightFullForced = Boolean(opts.forceRefresh);
  const p = runStatusRequest($, detail, opts).finally(() => {
    if (inFlight[detail] === p) {
      inFlight[detail] = null;
      if (detail === "full") inFlightFullForced = false;
    }
  });
  inFlight[detail] = p;
  return p;
}

// Serialize the short state updates, not the independent live and full RPCs.
// An older full response may supply account data but never advance the live clock.
function applyStatus(myEpoch, fn) {
  const result = applying.then(() => (myEpoch === epoch ? fn() : null));
  applying = result.catch(() => null);
  return result;
}

async function runStatusRequest($, detail, opts) {
  const myEpoch = epoch;
  const mySeq = ++seq;
  const startedAt = await $.clock.now();
  if (myEpoch !== epoch) return null;
  const fail = (message, timedOut = false, disconnected = false) =>
    applyStatus(myEpoch, async () => {
      if (mySeq <= appliedSeq) return null;
      appliedSeq = mySeq;
      failures += 1;
      if (disconnected)
        await writeConnection($, { status: "unavailable", phase: "lost", server: null, message });
      if (myEpoch !== epoch) return null;
      await patchFreshness($, {
        status: timedOut ? "timed_out" : "error",
        lastAttemptAt: startedAt,
        error: message,
      });
      if (failures === 1 && myEpoch === epoch)
        await recordHookFault($, {
          kind: timedOut ? "poll_timeout" : "poll_error",
          message: timedOut ? `agy_status (${detail}) timed out` : message,
          at: startedAt,
        });
      return null;
    });
  if (outstanding[detail]) {
    await patchFreshness($, { lastAttemptAt: startedAt });
    return null;
  }
  if (detail === "full")
    await patchFreshness($, { status: "refreshing", lastAttemptAt: startedAt });
  const server = await resolveServer($, opts.fallbackServer ?? null, myEpoch);
  if (myEpoch !== epoch) return null;
  if (!server) return fail("Antigravity MCP server not connected");
  const deadline = detail === "full" ? FULL_DEADLINE_MS : LIVE_DEADLINE_MS;
  const remaining = startedAt + deadline - (await $.clock.now());
  if (myEpoch !== epoch) return null;
  if (remaining <= 0) return fail("Refresh timed out", true);
  const args = {
    detail,
    recent_runs: 25,
    ...(detail === "full" && opts.forceRefresh ? { force_refresh: true } : {}),
  };
  let res;
  try {
    const raw = $.mcp.call(server, "agy_status", args);
    res = await withDeadline($, raw, remaining);
    if (res === TIMED_OUT && myEpoch === epoch) holdUntilSettled($, detail, raw);
  } catch (err) {
    return fail(sanitizeText(err?.message ?? String(err), 140), false, true);
  }
  if (myEpoch !== epoch) return null;
  if (res === TIMED_OUT) return fail("Refresh timed out", true);
  const structured = res?.isError ? null : extractStructuredContent(res);
  if (!structured) {
    return fail(
      res?.isError
        ? sanitizeText(extractTextFromResult(res) || "agy_status returned an error", 140)
        : describeUnrecognizedStatus(res),
    );
  }
  return applyStatus(myEpoch, async () => {
    const isNewest = mySeq > appliedSeq;
    const prev = await readSnapshot($);
    if (myEpoch !== epoch || (!isNewest && (!prev || detail !== "full"))) return null;
    const merged = mergeSnapshot(prev, structured, detail, isNewest);
    if (merged !== prev) await writeSnapshot($, merged);
    if (!isNewest || myEpoch !== epoch) return merged;
    appliedSeq = mySeq;
    failures = 0;
    await Promise.all([
      updateEvents($, (ev) => foldEvents(ev, structured)),
      stampUnknownCalls($, structured, startedAt),
      settleStopRequest($, structured, startedAt),
    ]);
    const finishedAt = await $.clock.now();
    if (myEpoch !== epoch) return null;
    await patchFreshness($, {
      status: "ok",
      lastSuccessAt: finishedAt,
      observedAt: startedAt,
      error: null,
    });
    void refreshVisibleDetail($, structured, myEpoch);
    return merged;
  });
}

async function loopInputs($) {
  const [snapshot, activeCalls, completedCalls, paneOpen, fresh] = await Promise.all([
    readSnapshot($),
    readActiveCalls($),
    readCompletedCalls($),
    readPaneOpen($),
    readFreshness($),
  ]);
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  return { summary: summarize(tasks), paneOpen };
}

function nextDelay(summary, paneOpen) {
  if (failures > 0) {
    if (summary.active === 0 && !paneOpen) return null;
    return Math.min(MAX_BACKOFF_MS, ACTIVE_INTERVAL_MS * 2 ** (failures - 1));
  }
  if (summary.active > 0) return ACTIVE_INTERVAL_MS;
  if (paneOpen) return IDLE_INTERVAL_MS;
  return null;
}

async function tick($, fallbackServer) {
  timer = null;
  scheduledDelay = null;
  if (stoppedByUser || ticking) return;
  ticking = true;
  wakePending = false;
  const myGen = pollGen;
  try {
    await fetchStatusSnapshot($, { detail: "live", fallbackServer });
    if (stoppedByUser || myGen !== pollGen) return;
    // No status-line entry: the band above the prompt carries the aggregate.
    const { summary, paneOpen } = await loopInputs($);
    if (stoppedByUser || myGen !== pollGen) return;
    if (summary.active === 0) stopAnimTimer();
    const delay = wakePending ? 250 : nextDelay(summary, paneOpen);
    wakePending = false;
    if (delay !== null && !timer) {
      schedulePoll($, delay, fallbackServer);
    }
  } finally {
    if (myGen === pollGen) {
      ticking = false;
      if (wakePending && !stoppedByUser && !timer) {
        wakePending = false;
        schedulePoll($, 250, fallbackServer);
      }
    }
  }
}

/** Starts or wakes the loop; shortens slow idle/backoff waits when new work arrives. */
export function startPoller($, fallbackServer = null) {
  stoppedByUser = false;
  if (fallbackServer) wakeServer = fallbackServer;
  if (ticking) {
    wakePending = true;
    return;
  }
  if (timer) {
    if (scheduledDelay !== null && scheduledDelay <= ACTIVE_INTERVAL_MS) return;
    timer.cancel();
    timer = null;
    scheduledDelay = null;
  }
  schedulePoll($, 250, fallbackServer);
}

/**
 * Loads one run's record through read-only `get_run`: header metadata and
 * changed files (`mode: "record"`), or also its bounded output
 * (`mode: "output"`). Only nonce-verified header lines are parsed; output
 * is shown neutralized. A reply for a superseded load is dropped.
 */
async function executeRunDetail($, runId, mode, myToken, myEpoch, prev, startedAt) {
  let released = false;
  let ceilingTimer = null;
  let releaseFlight = () => {};
  const gate = new Promise((resolve) => {
    releaseFlight = () => {
      if (released) return;
      released = true;
      ceilingTimer?.cancel();
      if (detailInFlight === gate) detailInFlight = null;
      if (releaseDetailFlight === releaseFlight) releaseDetailFlight = null;
      resolve();
    };
  });
  detailInFlight = gate;
  releaseDetailFlight = releaseFlight;
  let rawAttached = false;
  try {
    const server = await resolveServer($, null, myEpoch);
    const fail = async (error) => {
      if (myToken !== detailToken || myEpoch !== epoch) return false;
      await writeRunDetail($, { runId, mode, status: "error", fetchedAt: startedAt, error });
      return false;
    };
    if (myToken !== detailToken || myEpoch !== epoch) return false;
    if (!server) return await fail("Antigravity MCP server not connected");
    const remaining = startedAt + RUN_DEADLINE_MS - (await $.clock.now());
    if (myToken !== detailToken || myEpoch !== epoch) return false;
    if (remaining <= 0) return await fail("Loading the run timed out");
    let res;
    try {
      const raw = $.mcp.call(server, "get_run", {
        run_id: runId,
        include_output: mode === "output",
      });
      raw.then(releaseFlight, releaseFlight);
      rawAttached = true;
      res = await withDeadline($, raw, remaining);
    } catch (err) {
      return await fail(sanitizeText(err?.message ?? String(err), 140));
    }
    if (res === TIMED_OUT) {
      if (myEpoch === epoch && !released) {
        ceilingTimer = $.clock.after(OUTSTANDING_CEILING_MS, releaseFlight);
      }
      if (myToken !== detailToken || myEpoch !== epoch) return false;
      return await fail("Loading the run timed out");
    }
    if (myEpoch !== epoch) return false;
    const { header, text } = runRecordOf(res);
    // get_run marks failed runs isError but still returns their record.
    if (!header || header.runId !== runId) {
      if (myToken !== detailToken) return false;
      return await fail(
        header
          ? "get_run returned no matching record"
          : sanitizeText(text || "get_run returned no record", 140),
      );
    }
    let output = null;
    if (mode === "output") {
      const fenced = extractFencedOutput(text, header.nonce);
      if (fenced) {
        const n = neutralizeOutput(fenced.text);
        output = { ...n, partial: fenced.partial };
      } else {
        output = { lines: [], cutLines: 0, cutChars: 0, partial: false };
      }
      if (header.truncatedFrom !== undefined) output.truncatedFrom = header.truncatedFrom;
    }
    // If an Output load was superseded by Inspect for the same run, preserve its
    // freshly fetched output so Inspect does not drop it back to null.
    if (myToken !== detailToken) {
      if (mode === "output" && output && myEpoch === epoch) {
        const token = detailToken;
        const [cur, readings] = await Promise.all([readRunDetail($), readOutputReading($, runId)]);
        if (
          cur?.runId === runId &&
          cur.mode === "record" &&
          readings[runId]?.follow !== false &&
          token === detailToken &&
          myEpoch === epoch
        ) {
          await writeRunDetail($, { ...cur, output });
        }
      }
      return false;
    }
    const [fetchedAt, latest, readingMap] = await Promise.all([
      $.clock.now(),
      readRunDetail($),
      mode === "output" ? readOutputReading($, runId) : Promise.resolve({}),
    ]);
    if (myToken !== detailToken || myEpoch !== epoch) return false;
    const reading = readingMap[runId] ?? null;
    // A paused reader keeps the lines they are on: the record is not replaced,
    // and what arrived is only counted.
    const paused = mode === "output" && reading !== null && reading.follow === false;
    // The output already shown for this run, from the latest read or the last one.
    const prevOutput = prev?.runId === runId ? (prev.output ?? null) : null;
    let keptOutput = prevOutput;
    if (mode === "output") {
      if (!paused) keptOutput = output;
      else if (latest?.runId === runId) keptOutput = latest.output ?? prevOutput;
      else keptOutput = prevOutput;
    } else if (latest?.runId === runId) keptOutput = latest.output ?? prevOutput;
    await writeRunDetail($, {
      runId,
      mode,
      status: "ok",
      fetchedAt,
      ...(header.runState ? { runState: header.runState } : {}),
      ...(actualModelOf(header) ? { actualModel: header.model } : {}),
      ...(header.cwd ? { cwd: header.cwd } : {}),
      ...(header.error ? { error: header.error } : {}),
      ...(header.finishedReason ? { finishedReason: header.finishedReason } : {}),
      ...(header.title ? { title: header.title } : {}),
      ...Object.fromEntries(
        [
          "model",
          "sessionId",
          "resumed",
          "requestedModel",
          "requestedSession",
          "effort",
          "note",
          "route",
          "warning",
          "retry",
          "resumable",
          "next",
          "deadline",
          "lastStep",
          "steering",
        ]
          .filter((k) => header[k] !== undefined)
          .map((k) => [k, header[k]]),
      ),
      files: header.files ?? null,
      ...(header.scopeViolation ? { scopeViolation: true } : {}),
      output: keptOutput,
    });
    if (mode !== "output" || !reading) return true;
    const fetched = Array.isArray(output?.lines) ? output.lines : [];
    const prevTail = lastFetchedTails.get(runId);
    const baseline =
      prevTail ??
      (Array.isArray(reading.frozenLines)
        ? reading.frozenLines
        : Array.isArray(keptOutput?.lines)
          ? keptOutput.lines
          : []);
    rememberFetchedTail(runId, fetched);
    if (paused) {
      const shown = Array.isArray(keptOutput?.lines) ? keptOutput.lines : [];
      const added = appendedCount(baseline, fetched);
      await writeOutputReading($, runId, {
        frozenLines: reading.frozenLines ?? shown,
        pendingNew: reading.pendingNew + (added ?? 0),
        pendingExact: reading.pendingExact && added !== null,
      });
      return true;
    }
    await writeOutputReading($, runId, {
      follow: true,
      pendingNew: 0,
      pendingExact: true,
      frozenLines: null,
    });
    await followOutputToEnd($);
    return true;
  } finally {
    if (!rawAttached) releaseFlight();
  }
}

export async function fetchRunDetail($, runId, mode) {
  if (typeof runId !== "string" || !runId) return false;
  const myToken = ++detailToken;
  const myEpoch = epoch;
  const load = { runId, mode, refresh: false };
  activeDetailLoad = load;
  try {
    const [prev, snapshot] = await Promise.all([readRunDetail($), readSnapshot($)]);
    const stamp = detailStamp(snapshot, runId);
    const startedAt = await $.clock.now();
    if (myToken !== detailToken || myEpoch !== epoch) return false;
    // Keep the fields the record already showed: dropping them for the request
    // made Details rows vanish and return every poll. Not the error: while
    // loading no row shows it, so it left an empty RECOVERY heading.
    const { error: _staleError, ...shown } = prev && prev.runId === runId ? prev : {};
    await writeRunDetail($, {
      ...shown,
      runId,
      mode,
      status: "loading",
      fetchedAt: startedAt,
    });
    // Wait for any active or timed-out raw get_run call to settle so only the
    // latest requested load (keeping record vs output distinct) runs next.
    while (detailInFlight) {
      const gate = detailInFlight;
      const remaining = startedAt + RUN_DEADLINE_MS - (await $.clock.now());
      if (myToken !== detailToken || myEpoch !== epoch) return false;
      const timedOut = remaining <= 0 || (await withDeadline($, gate, remaining)) === TIMED_OUT;
      if (myToken !== detailToken || myEpoch !== epoch) return false;
      if (timedOut) {
        await writeRunDetail($, {
          runId,
          mode,
          status: "error",
          fetchedAt: startedAt,
          error: "Loading the run timed out",
        });
        return false;
      }
    }
    const ok = await executeRunDetail($, runId, mode, myToken, myEpoch, prev, startedAt);
    if (ok && myToken === detailToken && myEpoch === epoch) {
      lastDetailFetch = { runId, mode, stamp };
      if (load.refresh) {
        const latest = await readSnapshot($);
        if (activeDetailLoad === load && stamp !== detailStamp(latest, runId)) {
          activeDetailLoad = null;
          void refreshVisibleDetail($, latest, myEpoch);
        }
      }
    }
    return ok;
  } finally {
    if (activeDetailLoad === load) activeDetailLoad = null;
  }
}
