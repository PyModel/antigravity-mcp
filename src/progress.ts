import type { ServerContext } from "@modelcontextprotocol/server";
import { redact } from "./egress.js";
import { sanitizeUiText } from "./live-runs.js";
import type { RunProgress } from "./runner.js";

export interface LegacyHandlerExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}

/**
 * Narrow request context accepted by tool handlers (v2 `ServerContext`, plus a
 * minimal legacy shape so unit tests can invoke handlers with just the fields
 * they exercise).
 */
export interface HandlerContext extends LegacyHandlerExtra {
  mcpReq?: Partial<ServerContext["mcpReq"]>;
}

export function signalOf(ctx: HandlerContext | undefined): AbortSignal | undefined {
  return ctx?.mcpReq?.signal ?? ctx?.signal;
}

export function progressTokenOf(ctx: HandlerContext | undefined): string | number | undefined {
  return ctx?.mcpReq?._meta?.progressToken ?? ctx?._meta?.progressToken;
}

export function notifyProgressOf(
  ctx: HandlerContext | undefined,
):
  | ((params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    }) => Promise<void>)
  | undefined {
  const notify = ctx?.mcpReq?.notify;
  if (notify) return (params) => notify({ method: "notifications/progress", params });
  const send = ctx?.sendNotification;
  if (send) return (params) => send({ method: "notifications/progress", params });
  return undefined;
}

const DEFAULT_HEARTBEAT_MS = 15_000;
const MAX_PROGRESS_MESSAGE_CHARS = 200;

/**
 * Scrubs credential-shaped strings *before* slicing to the 200-char notification
 * budget. Redacting after a fixed tail slice allowed secrets (such as PEM blocks
 * or long tokens) straddling the slice cut point to leak unredacted.
 */
export function scrubProgressText(raw: string, scrub: boolean): string {
  const safe = scrub ? redact(raw).text : raw;
  return sanitizeUiText(safe);
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(tokens);
}

export interface ProgressNotificationUpdate extends RunProgress {
  model?: string;
  legLabel?: string;
  completedLegs?: number;
  totalLegs?: number;
}

export function progressReporter(
  ctx: HandlerContext | undefined,
  scrub: boolean,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  meta: { tool?: string; model?: string } = {},
):
  | {
      onProgress: (p: ProgressNotificationUpdate) => void;
      stop: () => void;
    }
  | undefined {
  const token = progressTokenOf(ctx);
  const send = notifyProgressOf(ctx);
  if (token === undefined || !send) return undefined;

  const startedAt = Date.now();
  let last = 0;
  let lastSentAt = startedAt;
  let sequence = 0;
  let latestModel: string | undefined;
  let latestStepType = "";
  let latestTokens = 0;
  let latestCacheRead = 0;

  // The token belongs to one request. Once its response is sent (including a
  // background or wait_sec detach while the run goes on), the request is
  // cancelled, or the transport has gone, the client no longer knows the token:
  // a later notification for it is a protocol error that Claude Code answers by
  // dropping the stdio connection. Every one of those ends the reporter for good.
  let stopped = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const signal = signalOf(ctx);
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (heartbeat) clearInterval(heartbeat);
    signal?.removeEventListener("abort", stop);
  };

  const emit = (message: string, total?: number) => {
    if (stopped) return;
    lastSentAt = Date.now();
    // Redact the complete outgoing message (including provider stepType/model/leg labels)
    // *before* slicing to 200 chars so no secret straddling a slice boundary leaks.
    const safe = scrubProgressText(message, scrub);
    const clipped =
      safe.length > MAX_PROGRESS_MESSAGE_CHARS
        ? `${safe.slice(0, MAX_PROGRESS_MESSAGE_CHARS - 1)}…`
        : safe;
    // A rejected send means the transport is closed or closing; the stdio
    // transport has no transient per-message failure worth retrying. Stop rather
    // than keep writing into a dead pipe every second, and never throw: losing
    // progress must not take the server or the run down.
    send({
      progressToken: token,
      // Provider step indices restart on another leg and warm updates use
      // zero. MCP progress must increase for the whole request token.
      progress: ++sequence,
      ...(total !== undefined ? { total } : {}),
      message: clipped,
    }).catch(stop);
  };

  // Keep progress-resetting hosts (e.g. Pi's 60s default tool timeout) alive while
  // agy is thinking, running a command, or waiting in the admission queue.
  heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          // Allow 10% timer jitter so a 1ms-early interval callback does not skip a full period.
          if (Date.now() - lastSentAt >= Math.floor(heartbeatMs * 0.9)) {
            if (!latestModel && !latestStepType && latestTokens === 0 && latestCacheRead === 0) {
              emit("agy running...");
              return;
            }
            const elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
            const parts = [
              latestModel ?? meta.model ?? meta.tool,
              latestStepType || undefined,
              latestTokens > 0 ? `${formatTokenCount(latestTokens)} tok` : undefined,
              latestCacheRead > 0 ? `${formatTokenCount(latestCacheRead)} cache` : undefined,
              `${elapsedSec}s`,
            ].filter(Boolean);
            emit(`agy [${parts.join(" · ")}]: running...`);
          }
        }, heartbeatMs)
      : undefined;
  heartbeat?.unref?.();
  if (signal?.aborted) stop();
  else signal?.addEventListener("abort", stop, { once: true });

  return {
    onProgress: (p) => {
      if (stopped) return;
      if (p.model) latestModel = p.model;
      if (p.stepType) latestStepType = p.stepType;
      if (p.tokens > 0) latestTokens = p.tokens;
      if (p.usage?.cacheReadTokens) latestCacheRead = p.usage.cacheReadTokens;
      // One notification per second is enough to keep a client from idling out.
      const now = Date.now();
      if (now - last < 1000) return;
      last = now;
      const tags: string[] = [];
      if (p.legLabel) {
        tags.push(
          p.totalLegs !== undefined && p.completedLegs !== undefined
            ? `${p.legLabel} (${p.completedLegs}/${p.totalLegs})`
            : p.legLabel,
        );
      }
      if (p.model) tags.push(p.model);
      if (p.stepIndex > 0) tags.push(`step ${p.stepIndex}`);
      if (p.stepType) tags.push(p.stepType);
      if (p.tokens > 0) tags.push(`${formatTokenCount(p.tokens)} tok`);
      if (p.usage?.cacheReadTokens) tags.push(`${formatTokenCount(p.usage.cacheReadTokens)} cache`);
      const prefix = scrubProgressText(
        tags.length ? `agy [${tags.join(" · ")}]: ` : `agy ${p.stepType}: `,
        scrub,
      );
      const bodyBudget = Math.max(24, MAX_PROGRESS_MESSAGE_CHARS - prefix.length - 1);
      const cleaned = scrubProgressText(p.text, scrub);
      const tail = cleaned.length > bodyBudget ? `…${cleaned.slice(-(bodyBudget - 1))}` : cleaned;
      emit(`${prefix} ${tail}`);
    },
    stop,
  };
}
