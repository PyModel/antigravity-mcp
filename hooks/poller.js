/**
 * Single-flight MCP telemetry poller and server-discovery controller.
 *
 * - Resolves the active Antigravity MCP server handle via `$.mcp.connect("antigravity")`,
 *   falling back to an observed server name when the user runs a manual setup.
 * - Polls read-only `agy_status({ detail: "live" })` (zero subprocess spawns)
 *   only while runs are active locally or on the server (bridging 2-minute
 *   auto-backgrounded runs without leaking idle timers).
 * - Immediately pauses on `session.stop` so post-Esc background calls never
 *   trigger "stopped · type a message to continue" toasts.
 */
import { extractStructuredContent, formatElapsed, formatTokens, sanitizeText } from "./parser.js";
import {
  readActiveCalls,
  readConnection,
  readSnapshot,
  writeConnection,
  writeLastError,
  writeSnapshot,
} from "./state.js";

const POLL_INTERVAL_MS = 1000;
const MAX_EMPTY_POLLS = 3;

let pollTimer = null;
let pollInFlight = false;
let emptyPolls = 0;
let stoppedByUser = false;

export function clearStopPause() {
  stoppedByUser = false;
}

export function stopPoller($) {
  if (pollTimer) {
    pollTimer.cancel();
    pollTimer = null;
  }
  emptyPolls = 0;
  try {
    $.ui.status(undefined);
  } catch {
    // Ignore on headless/unattached surfaces.
  }
}

export function pauseForStop($) {
  stoppedByUser = true;
  stopPoller($);
}

/**
 * Resolves the MCP server handle `$.mcp.call` expects (`plugin:antigravity-mcp:antigravity`
 * or an existing manually configured server name).
 */
export async function resolveServer($, fallbackServer = null) {
  const current = await readConnection($);
  if (current.status === "connected" && current.server) return current.server;
  try {
    const conn = await $.mcp.connect("antigravity");
    if (conn && conn.isConnected && conn.server) {
      await writeConnection($, { status: "connected", server: conn.server });
      return conn.server;
    }
    if (fallbackServer) {
      await writeConnection($, { status: "connected", server: fallbackServer });
      return fallbackServer;
    }
    await writeConnection($, {
      status: "unavailable",
      server: null,
      ...(conn?.reason ? { reason: sanitizeText(conn.reason, 40) } : {}),
      ...(conn?.message ? { message: sanitizeText(conn.message, 160) } : {}),
    });
    return null;
  } catch (err) {
    if (fallbackServer) {
      await writeConnection($, { status: "connected", server: fallbackServer });
      return fallbackServer;
    }
    await writeConnection($, {
      status: "unavailable",
      server: null,
      reason: "failed",
      message: sanitizeText(err?.message ?? String(err), 160),
    });
    return null;
  }
}

function formatPinnedStatus(snapshot, activeCalls, now) {
  const runs = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  if (runs.length > 0) {
    const top = runs[0];
    const parts = [top.model ?? top.tool];
    if (top.fanout) {
      parts.push(`${top.fanout.completed}/${top.fanout.total} legs`);
    } else if (top.stepIndex > 0) {
      parts.push(`step ${top.stepIndex}`);
    } else {
      parts.push(top.state);
    }
    if (top.tokens > 0) parts.push(`${formatTokens(top.tokens)} tok`);
    parts.push(formatElapsed(now - top.startedAt));
    const extra = runs.length > 1 ? ` (+${runs.length - 1})` : "";
    return `agy: ${parts.join(" · ")}${extra}`;
  }
  const local = Object.values(activeCalls ?? {});
  if (local.length > 0) {
    const first = local[0];
    const model = first.requestedModel ?? first.tool;
    const elapsed = formatElapsed(now - first.startedAt);
    const extra = local.length > 1 ? ` (+${local.length - 1})` : "";
    return `agy: ${model} · running · ${elapsed}${extra}`;
  }
  return undefined;
}

/**
 * Fetches `agy_status` (read-only). Uses `detail: "live"` for zero-spawn
 * background polls and `detail: "full"` for explicit user pane refreshes.
 */
export async function fetchStatusSnapshot($, opts = {}) {
  const detail = opts.detail === "full" ? "full" : "live";
  const forceRefresh = opts.forceRefresh === true;
  if (detail === "live" && (stoppedByUser || pollInFlight)) return null;

  const server = await resolveServer($, opts.fallbackServer ?? null);
  if (!server) return null;

  if (detail === "live") pollInFlight = true;
  try {
    const args =
      detail === "full"
        ? { detail: "full", ...(forceRefresh ? { force_refresh: true } : {}) }
        : { detail: "live" };
    const result = await $.mcp.call(server, "agy_status", args);
    if (result?.isError) {
      await writeLastError($, "agy_status returned an error");
      return null;
    }
    const structured = extractStructuredContent(result);
    if (!structured) return null;

    // Preserve previously fetched full fields (quota/models/routes/agents) when
    // a lightweight live poll updates activeRuns/recentRuns/spend/cooldowns.
    const prev = await readSnapshot($);
    const merged =
      detail === "live" && prev && typeof prev === "object"
        ? {
            ...prev,
            ...structured,
            quota: structured.quota ?? prev.quota ?? null,
            models: structured.models ?? prev.models,
            routes: structured.routes ?? prev.routes,
            agents: structured.agents ?? prev.agents,
            skillsLine: structured.skillsLine ?? prev.skillsLine,
          }
        : structured;
    await writeSnapshot($, merged);
    await writeLastError($, null);
    return merged;
  } catch (err) {
    await writeLastError($, sanitizeText(err?.message ?? String(err), 140));
    return null;
  } finally {
    if (detail === "live") pollInFlight = false;
  }
}

export function startPoller($, fallbackServer = null) {
  stoppedByUser = false;
  emptyPolls = 0;
  if (pollTimer) return;

  pollTimer = $.clock.every(POLL_INTERVAL_MS, async () => {
    if (stoppedByUser) {
      stopPoller($);
      return;
    }
    const snapshot = await fetchStatusSnapshot($, { detail: "live", fallbackServer });
    const activeCalls = await readActiveCalls($);
    const localCount = Object.keys(activeCalls).length;
    const serverRuns = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns.length : 0;
    const now = await $.clock.now();
    const statusLine = formatPinnedStatus(snapshot, activeCalls, now);
    try {
      $.ui.status(statusLine);
    } catch {
      // Headless surfaces ignore status updates.
    }

    if (localCount === 0 && serverRuns === 0) {
      emptyPolls += 1;
      if (emptyPolls >= MAX_EMPTY_POLLS) {
        stopPoller($);
      }
    } else {
      emptyPolls = 0;
    }
  });
}

/**
 * User-initiated model preference change (invoked strictly from an interactive
 * button press or explicit `/antigravity` command — never from background hooks).
 */
export async function switchDefaultModel($, modelId) {
  const server = await resolveServer($);
  if (!server) {
    await writeLastError($, "Antigravity MCP server is not connected");
    return false;
  }
  try {
    const res = await $.mcp.call(server, "set_model", { model: modelId });
    if (res?.isError) {
      await writeLastError($, `set_model rejected "${sanitizeText(modelId, 60)}"`);
      return false;
    }
    await fetchStatusSnapshot($, { detail: "full" });
    $.ui.toast(`Antigravity default model set to ${sanitizeText(modelId, 60)}`);
    return true;
  } catch (err) {
    await writeLastError($, sanitizeText(err?.message ?? String(err), 140));
    return false;
  }
}
