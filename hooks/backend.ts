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
import type { EngineInterface } from "claude-code";
import { extractTextFromResult, sanitizeText } from "./parser.js";
import { resolveServer } from "./poller.js";
import { recordHookFault } from "./state.js";

/** How long a stop request may take before the monitor stops waiting for it. */
export const STOP_DEADLINE_MS = 15_000;

const TIMED_OUT = Symbol("timed-out");

export type StopOutcome = { ok: true } | { ok: false; error: string };

/** Races `promise` against a `$.clock.after` deadline, as the poll loop does. */
async function withDeadline($: EngineInterface, promise: Promise<unknown>, ms: number) {
  let resolveDeadline: (value: unknown) => void = () => {};
  const deadline = new Promise((resolve) => {
    resolveDeadline = resolve;
  });
  const handle = $.clock.after(ms, () => resolveDeadline(TIMED_OUT));
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    handle.cancel();
  }
}

/** The optional behaviours the connected bridge reports, or an empty list. */
export function serverFeatures(snapshot: Record<string, unknown> | null): string[] {
  const server = snapshot?.server as { features?: unknown } | undefined;
  return Array.isArray(server?.features)
    ? server.features.filter((f): f is string => typeof f === "string")
    : [];
}

export function supportsFeature(snapshot: Record<string, unknown> | null, name: string): boolean {
  return serverFeatures(snapshot).includes(name);
}

/**
 * Asks the bridge to stop one run (`cancel_run`). The answer says whether the
 * request was accepted, never that the run has stopped: the monitor keeps
 * showing `Stopping…` until a later status snapshot reports the outcome.
 */
export async function requestStopRun($: EngineInterface, runId: string): Promise<StopOutcome> {
  if (typeof runId !== "string" || !runId) return { ok: false, error: "no run selected" };
  const server = await resolveServer($);
  if (!server) return { ok: false, error: "Antigravity MCP server is not connected" };
  let res: unknown;
  try {
    res = await withDeadline(
      $,
      $.mcp.call(server, "cancel_run", { run_id: runId }),
      STOP_DEADLINE_MS,
    );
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
  const result = res as { isError?: boolean } | null;
  if (result?.isError) {
    const text = extractTextFromResult(res) || "the bridge refused the stop request";
    return { ok: false, error: sanitizeText(text.split(/\r?\n/)[0] ?? text, 140) };
  }
  return { ok: true };
}
