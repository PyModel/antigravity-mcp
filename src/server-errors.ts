import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Config } from "./config.js";
import type { Delegator } from "./delegation.js";
import { NotRepeatedError } from "./delegation-types.js";
import { AgyFailure, InvalidRequestError, recoveryFor } from "./failure.js";
import type { FaultLog } from "./fault-log.js";
import { SERVER_NAME } from "./identity.js";
import { QuotaError } from "./quota.js";
import {
  failureText,
  unconfirmedStopAdvice,
  renderDroppedSteeringLines,
  renderSeatbeltDenialLines,
  renderWriteSummaryLines,
} from "./render.js";
import type { SeatbeltDenial, WriteSummary } from "./run-store.js";
import { buildDelegationPluginMeta } from "./status-view.js";
import { headerSafe, type SteerRecord } from "./steering.js";

/** Builds a failed MCP tool result, appending strict-mode guidance when configured. */
export function makeFailedToolResult(
  cfg: Config,
  text: string,
  delegationFailed = true,
): CallToolResult {
  return {
    content: [
      {
        type: "text",
        text:
          cfg.onFailure === "strict" && delegationFailed
            ? text +
              `\n\n[${SERVER_NAME} strict mode] Delegation failed. Do NOT perform this work yourself ` +
              "in the main context - report the failure to the user and let them decide how to proceed."
            : text,
      },
    ],
    isError: true,
  };
}

/**
 * Copies the reply's text into its structured data. Some hosts, such as OpenCode's Code Mode, give
 * their model only `structuredContent` when a reply has one, and the text holds the answer and the error.
 * A finished JSON answer already is the structured data, so it is not sent twice.
 */
export function withRecordText(reply: CallToolResult): CallToolResult {
  const structured = reply.structuredContent as Record<string, unknown> | undefined;
  if (!structured || (!reply.isError && "result" in structured)) return reply;
  const text = reply.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return { ...reply, structuredContent: { ...structured, record_text: text.join("\n") } };
}

/** Formats any tool-handler error into a nonce-fenced, structured MCP error payload. */
export function formatToolFailureResponse(params: FailureParams): CallToolResult {
  return withRecordText(failureResponse(params));
}

interface FailureParams {
  err: unknown;
  cfg: Config;
  delegator: Delegator;
  nonce: string;
  version: string;
  faultLog?: FaultLog;
}

function failureResponse(params: FailureParams): CallToolResult {
  const { err, cfg, delegator, nonce, version, faultLog } = params;
  const failed = (text: string, delegationFailed = true) =>
    makeFailedToolResult(cfg, text, delegationFailed);

  const rawErr = err as Error & {
    runId?: string;
    treeKillUnconfirmed?: boolean;
    writeSummary?: WriteSummary;
    seatbeltDenials?: SeatbeltDenial[];
    steering?: SteerRecord[];
  };
  const rawMsg = rawErr && typeof rawErr.message === "string" ? rawErr.message : String(err);
  const msg = failureText(rawMsg, cfg).text;
  const invalid = err instanceof InvalidRequestError || err instanceof z.ZodError;
  const cause = err instanceof NotRepeatedError ? err.cause : err;
  // An agy failure or quota error: the only causes with a reason, session and usage.
  const agyCause = cause instanceof AgyFailure || cause instanceof QuotaError ? cause : undefined;
  const reason = agyCause instanceof QuotaError ? "quota" : agyCause?.kind;
  const runTag = rawErr.runId ? ` | run: ${headerSafe(rawErr.runId, 120)}` : "";
  const writeLines = rawErr.writeSummary
    ? renderWriteSummaryLines(rawErr.writeSummary, 40, false, cfg.redact)
        .map((l) => `[${SERVER_NAME} ${nonce}] ${l}`)
        .join("\n")
    : "";
  const denialLines = rawErr.seatbeltDenials?.length
    ? renderSeatbeltDenialLines(rawErr.seatbeltDenials, cfg.redact)
        .map((l) => `[${SERVER_NAME} ${nonce}] ${l}`)
        .join("\n")
    : "";
  const steerLines = renderDroppedSteeringLines(rawErr.steering, nonce).join("\n");
  const session = reason === "session_not_found" ? undefined : agyCause?.conversationId;
  const unconfirmed =
    rawErr.treeKillUnconfirmed ||
    (cause as { treeKillUnconfirmed?: boolean } | undefined)?.treeKillUnconfirmed;
  const recovery = unconfirmed
    ? { retryable: false, started: true, next: unconfirmedStopAdvice }
    : agyCause && reason
      ? recoveryFor(reason, {
          ...(session ? { sessionId: session } : {}),
          ...(agyCause.finishedReason ? { finishedReason: agyCause.finishedReason } : {}),
          replayRefused: err instanceof NotRepeatedError,
        })
      : undefined;
  const recoveryFields = recovery
    ? {
        ...(unconfirmed ? { stop_confirmed: false } : {}),
        retryable: recovery.retryable,
        started: recovery.started,
        next_action: recovery.next,
      }
    : {};
  const nextLine = recovery
    ? `\n[${SERVER_NAME} ${nonce}] next: ${headerSafe(recovery.next, 400)}`
    : "";
  if (reason === "unauthenticated" || reason === "empty_response" || reason === "not_installed") {
    faultLog?.record({
      category: reason,
      component: "runner",
      version,
      summary: msg.split(/\r?\n/)[0] || reason,
      code: reason,
    });
  }
  const failedRec = rawErr.runId
    ? delegator.recentRuns(15).find((r) => r.runId === rawErr.runId)
    : undefined;
  const errMeta = failedRec ? buildDelegationPluginMeta(failedRec, cfg.redact) : undefined;
  if (
    agyCause &&
    (agyCause.partialOutput || session || rawErr.writeSummary || rawErr.seatbeltDenials?.length)
  ) {
    const partial = failureText(agyCause.partialOutput ?? "", cfg);
    const safeSession = session ? ` | session: ${headerSafe(session, 160)}` : "";
    const safeFinished = agyCause.finishedReason
      ? ` | finished reason: ${headerSafe(agyCause.finishedReason, 160)}`
      : "";
    return {
      ...failed(
        `${msg}${nextLine}\n[${SERVER_NAME} ${nonce}] incomplete response${runTag}${safeSession}${safeFinished}\n` +
          `${denialLines ? `${denialLines}\n` : ""}` +
          `${writeLines ? `${writeLines}\n` : ""}` +
          `${steerLines ? `${steerLines}\n` : ""}` +
          `${partial.from !== undefined ? `[${SERVER_NAME} ${nonce}] partial output truncated from ${partial.from} chars\n` : ""}` +
          `[${SERVER_NAME} ${nonce}] --- untrusted partial output begins ---\n${partial.text}\n` +
          `[${SERVER_NAME} ${nonce}] --- untrusted partial output ends ---`,
        !invalid,
      ),
      ...(errMeta ? { _meta: errMeta } : {}),
      structuredContent: {
        complete: false,
        // Why the run is incomplete; finished_reason keeps agy's own value.
        reason,
        ...(rawErr.runId ? { run_id: rawErr.runId } : {}),
        ...(session ? { session_id: session } : {}),
        ...(agyCause.finishedReason ? { finished_reason: agyCause.finishedReason } : {}),
        ...(partial.from !== undefined ? { partial_truncated_from: partial.from } : {}),
        ...(agyCause.structuredOutput !== undefined
          ? { partial_result: agyCause.structuredOutput }
          : {}),
        ...(agyCause.usage ? { reported_usage: agyCause.usage } : {}),
        ...(rawErr.writeSummary ? { write_summary: rawErr.writeSummary } : {}),
        ...(rawErr.seatbeltDenials?.length ? { seatbelt_denials: rawErr.seatbeltDenials } : {}),
        ...(rawErr.steering?.length ? { steering: rawErr.steering } : {}),
        usage_known: agyCause.usageKnown !== false,
        ...recoveryFields,
      },
    };
  }
  const extraLines = [denialLines, writeLines, steerLines].filter(Boolean).join("\n");
  const bare = failed(`${msg}${nextLine}${extraLines ? `\n${extraLines}` : ""}`, !invalid);
  // A failure with nothing partial still tells a caller why, e.g. unauthenticated.
  if (agyCause) {
    return {
      ...bare,
      ...(errMeta ? { _meta: errMeta } : {}),
      structuredContent: {
        complete: false,
        reason,
        ...(rawErr.runId ? { run_id: rawErr.runId } : {}),
        ...(agyCause.finishedReason ? { finished_reason: agyCause.finishedReason } : {}),
        ...(rawErr.steering?.length ? { steering: rawErr.steering } : {}),
        ...(agyCause.usage ? { reported_usage: agyCause.usage } : {}),
        usage_known: agyCause.usageKnown !== false,
        ...recoveryFields,
      },
    };
  }
  const extraStructured =
    rawErr.steering?.length || unconfirmed
      ? {
          structuredContent: {
            complete: false,
            ...(rawErr.runId ? { run_id: rawErr.runId } : {}),
            ...recoveryFields,
            steering: rawErr.steering,
          },
        }
      : {};
  return { ...bare, ...(errMeta ? { _meta: errMeta } : {}), ...extraStructured };
}
