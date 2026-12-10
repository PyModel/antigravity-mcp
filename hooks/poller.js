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
  parseNonceHeader,
  sanitizeText,
} from "./parser.js";
import { buildTasks, foldEvents, resolveSelection, summarize } from "./store.js";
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

const TIMED_OUT = Symbol("timed-out");

let timer = null;
let scheduledDelay = null;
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
/** In-flight `mode: "output"` load `{ runId, epoch }` so background polls reuse it instead of invalidating it. */
let activeOutputLoad = null;
/** Latest `{ runId, updatedAt, epoch }` seen while `activeOutputLoad` was pending, for an immediate follow-up. */
let queuedOutputRefresh = null;
/** The run whose output was last fetched, and the activity stamp it was fetched at. */
let lastOutputFetch = { runId: null, updatedAt: -1 };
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
  lastOutputFetch = { runId: null, updatedAt: -1 };
}

/** Forgets both the output fetch stamp and cached tails on a session switch. */
export function clearOutputState() {
  lastOutputFetch = { runId: null, updatedAt: -1 };
  queuedOutputRefresh = null;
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

/**
 * A stop request ends when the bridge says the run is no longer active: the
 * monitor never decides on its own that a run stopped.
 */
async function settleStopRequest($, snapshot) {
  try {
    const request = await readStopRequest($);
    if (!request) return;
    const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
    if (runs.some((r) => r && r.runId === request.runId)) return;
    await writeStopRequest($, null);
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
  const [activeCalls, completedCalls] = await Promise.all([
    readActiveCalls($),
    readCompletedCalls($),
  ]);
  const tasks = buildTasks({ snapshot, activeCalls, completedCalls });
  return resolveSelection(tasks, stored)?.runId ?? null;
}

/**
 * Loads output again while the Output view is open and the selected run has
 * moved on. Coalesced by the run's own `updatedAt`, so a quiet run costs
 * nothing and a busy one is fetched at most once per poll.
 */
async function maybeRefreshOutput($, snapshot) {
  try {
    const [view, paneOpen] = await Promise.all([readView($), readPaneOpen($)]);
    if (!paneOpen || view !== "output") return;
    const selected = await resolvedRunId($, snapshot);
    if (!selected) return;
    const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
    const run = runs.find((r) => r && r.runId === selected);
    // A run that left the active list is fetched once for its final output.
    const updatedAt = run ? (typeof run.updatedAt === "number" ? run.updatedAt : -1) : -2;
    if (lastOutputFetch.runId === selected && lastOutputFetch.updatedAt === updatedAt) return;
    // Reuse an in-flight output load for this run so periodic status polls never
    // invalidate and starve a slower get_run call. Remember if updatedAt moved
    // (for example, the run finished) so we follow up as soon as the load lands.
    if (
      activeOutputLoad &&
      activeOutputLoad.epoch === epoch &&
      activeOutputLoad.runId === selected
    ) {
      queuedOutputRefresh = { runId: selected, updatedAt, epoch };
      return;
    }
    const myEpoch = epoch;
    const loaded = await fetchRunDetail($, selected, "output");
    // Only a load that landed may stamp: a transient failure stays retryable.
    if (loaded && myEpoch === epoch) lastOutputFetch = { runId: selected, updatedAt };
  } catch {
    // A failed output refresh leaves the last record on screen.
  }
}

/** Triggers one immediate follow-up output fetch when a run moved/finished mid-load. */
async function drainQueuedOutputRefresh($, myEpoch, runId) {
  const queued = queuedOutputRefresh;
  if (!queued || queued.epoch !== myEpoch || queued.runId !== runId) return;
  queuedOutputRefresh = null;
  if (myEpoch !== epoch) return;
  if (lastOutputFetch.runId === runId && lastOutputFetch.updatedAt === queued.updatedAt) return;
  try {
    const [view, paneOpen] = await Promise.all([readView($), readPaneOpen($)]);
    if (!paneOpen || view !== "output" || myEpoch !== epoch) return;
    const loaded = await fetchRunDetail($, runId, "output");
    if (loaded && myEpoch === epoch) {
      lastOutputFetch = { runId, updatedAt: queued.updatedAt };
    }
  } catch {
    // A failed follow-up leaves the landed output on screen.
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
  inFlight.live = null;
  inFlight.full = null;
  inFlightFullForced = false;
  pendingForcedFull = null;
  detailToken += 1;
  activeOutputLoad = null;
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
  if (current.status === "connected" && current.server) return current.server;
  try {
    const conn = await $.mcp.connect("antigravity");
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
        server: null,
        reason: "failed",
        message: msg,
      });
      if (changed) await recordHookFault($, { kind: "server_unavailable", message: msg });
    }
    return null;
  }
}

/** Races `promise` against a `$.clock.after` deadline. */
async function withDeadline($, promise, ms) {
  let handle = null;
  const deadline = new Promise((resolve) => {
    handle = $.clock.after(ms, () => resolve(TIMED_OUT));
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    handle?.cancel();
  }
}

const FULL_ONLY_KEYS = ["quota", "models", "routes", "agents", "skillsLine", "updateLine"];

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
  const out = { ...prev, ...incoming };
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

async function runStatusRequest($, detail, opts) {
  const myEpoch = epoch;
  const mySeq = ++seq;
  const server = await resolveServer($, opts.fallbackServer ?? null, myEpoch);
  if (myEpoch !== epoch) return null;
  if (!server) {
    await patchFreshness($, { status: "error", error: "Antigravity MCP server not connected" });
    return null;
  }
  const startedAt = await $.clock.now();
  if (myEpoch !== epoch) return null;
  if (outstanding[detail]) {
    // A timed-out request is still out: send no second one. The write
    // redraws readers so the last-update age keeps moving.
    await patchFreshness($, { lastAttemptAt: startedAt });
    return null;
  }
  if (detail === "full")
    await patchFreshness($, { status: "refreshing", lastAttemptAt: startedAt });
  // Standard MCP clients return `structuredContent`; Claude Code's `$.mcp.call`
  // delivers that same structured object serialized whole as `content[0].text`.
  const args =
    detail === "full"
      ? { detail: "full", recent_runs: 25, ...(opts.forceRefresh ? { force_refresh: true } : {}) }
      : { detail: "live", recent_runs: 25 };
  let res;
  const raw = $.mcp.call(server, "agy_status", args);
  try {
    res = await withDeadline($, raw, detail === "full" ? FULL_DEADLINE_MS : LIVE_DEADLINE_MS);
  } catch (err) {
    if (myEpoch !== epoch) return null;
    if (mySeq >= appliedSeq) {
      failures += 1;
      const errMsg = sanitizeText(err?.message ?? String(err), 140);
      // A thrown call can mean the transport dropped: look the server up again next time.
      await writeConnection($, { status: "unknown", server: null });
      await patchFreshness($, {
        status: "error",
        lastAttemptAt: startedAt,
        error: errMsg,
      });
      if (failures === 1) {
        await recordHookFault($, { kind: "poll_error", message: errMsg, at: startedAt });
      }
    }
    return null;
  }
  if (res === TIMED_OUT) {
    if (myEpoch === epoch) holdUntilSettled($, detail, raw);
  }
  if (myEpoch !== epoch) return null;
  if (res === TIMED_OUT) {
    if (mySeq >= appliedSeq) {
      failures += 1;
      await patchFreshness($, {
        status: "timed_out",
        lastAttemptAt: startedAt,
        error: "Refresh timed out",
      });
      if (failures === 1) {
        await recordHookFault($, {
          kind: "poll_timeout",
          message: `agy_status (${detail}) timed out`,
          at: startedAt,
        });
      }
    }
    return null;
  }
  const structured = res?.isError ? null : extractStructuredContent(res);
  if (!structured) {
    if (mySeq >= appliedSeq) {
      failures += 1;
      const errMsg = res?.isError
        ? sanitizeText(extractTextFromResult(res) || "agy_status returned an error", 140)
        : describeUnrecognizedStatus(res);
      await patchFreshness($, {
        status: "error",
        lastAttemptAt: startedAt,
        error: errMsg,
      });
      if (failures === 1) {
        await recordHookFault($, { kind: "poll_error", message: errMsg, at: startedAt });
      }
    }
    return null;
  }
  failures = 0;
  const isNewest = mySeq > appliedSeq;
  if (isNewest) appliedSeq = mySeq;
  const prev = await readSnapshot($);
  const merged = mergeSnapshot(prev, structured, detail, isNewest);
  await writeSnapshot($, merged);
  if (isNewest) {
    await updateEvents($, (ev) => foldEvents(ev, structured));
    await stampUnknownCalls($, structured, startedAt);
    await settleStopRequest($, structured);
    // Output loading must not hold the status poll open.
    void maybeRefreshOutput($, structured);
  }
  const finishedAt = await $.clock.now();
  if (myEpoch !== epoch) return null;
  // Keep response receipt time for refresh-age display, while using the request's
  // start time as the conservative observation bound for classifying dispatched runs.
  await patchFreshness($, {
    status: "ok",
    lastSuccessAt: finishedAt,
    ...(isNewest ? { observedAt: startedAt } : {}),
    error: null,
  });
  return merged;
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
      scheduledDelay = delay;
      timer = $.clock.after(delay, () => {
        void tick($, fallbackServer ?? wakeServer);
      });
    }
  } finally {
    if (myGen === pollGen) {
      ticking = false;
      if (wakePending && !stoppedByUser && !timer) {
        wakePending = false;
        scheduledDelay = 250;
        timer = $.clock.after(250, () => {
          void tick($, fallbackServer ?? wakeServer);
        });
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
  scheduledDelay = 250;
  timer = $.clock.after(250, () => {
    void tick($, fallbackServer ?? wakeServer);
  });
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
    let res;
    const raw = $.mcp.call(server, "get_run", {
      run_id: runId,
      include_output: mode === "output",
    });
    rawAttached = true;
    raw.then(releaseFlight, releaseFlight);
    try {
      res = await withDeadline($, raw, RUN_DEADLINE_MS);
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
    const text = extractTextFromResult(res);
    const header = parseNonceHeader(text);
    // get_run marks failed runs isError but still returns their record.
    if (!header || header.runId !== runId) {
      if (myToken !== detailToken) return false;
      return await fail(sanitizeText(text || "get_run returned no record", 140));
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
    }
    // If an Output load was superseded by Inspect for the same run, preserve its
    // freshly fetched output so Inspect does not drop it back to null.
    if (myToken !== detailToken) {
      if (mode === "output" && output && myEpoch === epoch) {
        const cur = await readRunDetail($);
        if (cur && cur.runId === runId && myEpoch === epoch) {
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
      ...(header.cwd ? { cwd: header.cwd } : {}),
      ...(header.error ? { error: header.error } : {}),
      ...(header.finishedReason ? { finishedReason: header.finishedReason } : {}),
      ...(header.title ? { title: header.title } : {}),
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
  const outputLoadToken = mode === "output" ? { runId, epoch: myEpoch } : null;
  activeOutputLoad = outputLoadToken;
  try {
    const prev = await readRunDetail($);
    const startedAt = await $.clock.now();
    if (myToken !== detailToken || myEpoch !== epoch) return false;
    await writeRunDetail($, {
      runId,
      mode,
      status: "loading",
      fetchedAt: startedAt,
      ...(prev && prev.runId === runId
        ? {
            ...(prev.files === undefined ? {} : { files: prev.files }),
            ...(prev.output === undefined ? {} : { output: prev.output }),
          }
        : {}),
    });
    // Wait for any active or timed-out raw get_run call to settle so only the
    // latest requested load (keeping record vs output distinct) runs next.
    while (detailInFlight) {
      await detailInFlight;
      if (myToken !== detailToken || myEpoch !== epoch) return false;
    }
    const ok = await executeRunDetail($, runId, mode, myToken, myEpoch, prev, startedAt);
    if (outputLoadToken && activeOutputLoad === outputLoadToken) activeOutputLoad = null;
    if (ok && mode === "output" && myToken === detailToken && myEpoch === epoch) {
      void drainQueuedOutputRefresh($, myEpoch, runId);
    }
    return ok;
  } finally {
    if (outputLoadToken && activeOutputLoad === outputLoadToken) activeOutputLoad = null;
  }
}
