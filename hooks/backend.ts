/**
 * Backend adapter: the mod's one door to the Antigravity MCP server.
 *
 * Everything the monitor knows about a run comes through here or through the
 * poll loop in `hooks/poller.js`, which uses the same read-only calls. The
 * only write the mod ever sends is a stop request, and only on a person's
 * press; it never starts, retries, steers or re-models work.
 *
 * No drawing and no view state: this module answers "what did the server
 * say", and the renderer decides what to show.
 */
import type { EngineInterface, McpToolResult } from "claude-code";
import { extractTextFromResult, sanitizeText, structuredCandidates } from "./parser.js";
import { TIMED_OUT, withDeadline } from "./deadline.ts";
import { currentEpoch, resolveServer } from "./poller.js";
import { recordHookFault } from "./state.js";

/** How long a stop request may take before the monitor stops waiting for it. */
export const STOP_DEADLINE_MS = 15_000;

export type StopOutcome = { ok: true } | { ok: false; error: string };

function stopResult(res: McpToolResult, runId: string): StopOutcome {
  const unknown = { ok: false, error: "Stop unconfirmed. Check the run before retrying." } as const;
  const text = extractTextFromResult(res);
  const body = text.replace(/^\[antigravity-mcp [^\]]+\] cancel_run\r?\n/, "");
  for (const data of structuredCandidates(res)) {
    if (!Array.isArray(data.outcomes)) continue;
    const matches = data.outcomes.filter((o) => o?.run_id === runId);
    if (matches.length !== 1) return unknown;
    switch (matches[0].status) {
      case "pending":
      case "cancelled":
        return res.isError ? unknown : { ok: true };
      case "already_finished":
        return { ok: false, error: "Run already finished. Refresh for its final status." };
      case "other_process":
        return {
          ok: false,
          error: "Another bridge owns this run. Stop it from the session that started it.",
        };
      case "not_found":
        return { ok: false, error: "Run not found. Refresh the run list." };
      case "unconfirmed":
        return {
          ok: false,
          error: "Stop unconfirmed. Check for active worker processes and partial changes.",
        };
      default:
        return unknown;
    }
  }
  if (
    res?.isError ||
    /^(?:not cancelled:|not found:|already finished |no matching |unconfirmed)/i.test(body)
  ) {
    const reason = body.trimStart().startsWith("{")
      ? ""
      : sanitizeText(body.split(/\r?\n/)[0], 180);
    return { ok: false, error: reason || "The bridge refused the stop request." };
  }
  // Legacy bridges use a text-only receipt with one line per accepted run.
  if (
    body === "cancel requested" ||
    (body.startsWith("cancelled (") &&
      body.split(/\r?\n/).some((line) => line.startsWith("  " + runId + " (was ")))
  )
    return { ok: true };
  return unknown;
}

/**
 * Asks the bridge to stop one run (`cancel_run`). The answer says whether the
 * request was accepted, never that the run has stopped: the monitor keeps
 * showing `Stopping…` until a later status snapshot reports the outcome.
 */
export async function requestStopRun($: EngineInterface, runId: string): Promise<StopOutcome> {
  if (typeof runId !== "string" || !runId) return { ok: false, error: "no run selected" };
  const session = currentEpoch();
  const deadline = (await $.clock.now()) + STOP_DEADLINE_MS;
  const server = await resolveServer($, null, session);
  const remaining = deadline - (await $.clock.now());
  if (session !== currentEpoch()) return { ok: false, error: "Session changed before Stop." };
  if (remaining <= 0) return { ok: false, error: "Stop timed out before dispatch." };
  if (!server) return { ok: false, error: "Antigravity MCP server is not connected" };
  let res: McpToolResult | typeof TIMED_OUT;
  try {
    res = await withDeadline($, $.mcp.call(server, "cancel_run", { run_id: runId }), remaining);
  } catch (err) {
    const message = sanitizeText(err instanceof Error ? err.message : String(err), 140);
    await recordHookFault($, { kind: "stop_error", message });
    return { ok: false, error: message || "the stop request failed" };
  }
  if (res === TIMED_OUT) {
    const message = "the stop request timed out";
    await recordHookFault($, { kind: "stop_timeout", message });
    return { ok: false, error: message };
  }
  return stopResult(res, runId);
}
