import path from "node:path";
import {
  inputRequired,
  inputResponse,
  type CallToolResult,
  type InputRequiredResult,
} from "@modelcontextprotocol/server";
import { timeoutFor, type Config } from "./config.js";
import type { DaemonRuntimeSummary } from "./daemon-protocol.js";
import type { Delegator } from "./delegation.js";
import { ModelNotChosenError, type ClientSession } from "./delegation-types.js";
import { redactDeep } from "./egress.js";
import { InvalidRequestError } from "./failure.js";
import type { FaultLog } from "./fault-log.js";
import { completedFromRunRecord } from "./live-runs.js";
import { isTerminalState, PROCESS_BOOT_ID, type RunRecord } from "./run-store.js";
import {
  formatToolFailureResponse,
  makeFailedToolResult,
  withRecordText,
} from "./server-errors.js";
import {
  CANCEL_RUN_SCHEMA,
  STEER_RUN_SCHEMA,
  GET_RUN_SCHEMA,
  LIST_RUNS_SCHEMA,
  ROUTING_ARGS,
  SET_MODEL_SCHEMA,
  STATUS_SCHEMA,
  type ToolDef,
} from "./tools.js";
import { SERVER_NAME } from "./identity.js";
import { BRIDGE_VERSION, type VersionDriftMonitor } from "./bridge-identity.js";
import { type UpdateMonitor, formatUpdateStatusLine } from "./update.js";
import { progressReporter, signalOf, type HandlerContext } from "./progress.js";
import {
  failureStructuredOfRecord,
  renderBulkResumeResult,
  renderCancelResult,
  structuredBulkResumeResult,
  structuredCancelOutcomes,
  renderSteerBroadcast,
  renderSteerResult,
  renderDelegation,
  renderDetachedRun,
  renderFanout,
  renderRunAny,
  renderRunList,
  renderRunRecord,
  structuredOf,
  structuredOfRecord,
  structuredRunAny,
  structuredRunSummary,
  structuredSteerBroadcast,
} from "./render.js";
import {
  buildDelegationPluginMeta,
  buildSetModelStructured,
  fanoutLegs,
  handleStatusTool,
  makeNonce,
} from "./status-view.js";

/** The version this process loaded at startup, read from package.json. */
export const VERSION: string = BRIDGE_VERSION;

export const SUPPORTED_PROTOCOL_LABEL = "MCP 2026-07-28 (stateless + MRTR) & 2025-11-25";

export const SERVER_CACHE_HINTS = {
  "tools/list": { ttlMs: 300_000, cacheScope: "public" as const },
  "resources/templates/list": { ttlMs: 300_000, cacheScope: "public" as const },
  "server/discover": { ttlMs: 300_000, cacheScope: "public" as const },
};

export type ToolResponse = CallToolResult | InputRequiredResult;

/** Key identifying the model-selection form inside MRTR `inputRequests` / `inputResponses`. */
export const MODEL_ELICIT_KEY = "model";

async function buildModelElicitation(
  delegator: Delegator,
): Promise<{ input: InputRequiredResult } | { error: string }> {
  const [suggested, available] = await Promise.all([
    delegator.defaultChoice(),
    delegator.availableModels(),
  ]);
  const choices = available?.map((m) => ({ const: m.id, title: m.name })) ?? [];
  if (choices.length === 0) {
    return { error: "Cannot choose a model until agy models can be read. Nothing was dispatched." };
  }
  const defaultModel = suggested?.model;
  return {
    input: inputRequired({
      inputRequests: {
        [MODEL_ELICIT_KEY]: inputRequired.elicit({
          mode: "form",
          message:
            (defaultModel
              ? `Proceed with the default — ${defaultModel} — or choose a listed variant? `
              : "Choose a listed model variant. ") +
            "The model ID includes its tier. This choice is saved for this machine.",
          requestedSchema: {
            type: "object",
            properties: {
              model: {
                type: "string",
                title: "Model",
                oneOf: choices,
                ...(defaultModel ? { default: defaultModel } : {}),
              },
            },
            required: ["model"],
          },
        }),
      },
    }),
  };
}

async function applyModelElicitationResponse(
  delegator: Delegator,
  ctx: HandlerContext | undefined,
): Promise<"missing" | { ok: true } | { ok: false; error: string }> {
  const view = inputResponse(ctx?.mcpReq?.inputResponses, MODEL_ELICIT_KEY);
  if (view.kind !== "elicit") return "missing";
  if (view.action !== "accept") {
    return {
      ok: false,
      error:
        `The user ${view.action === "decline" ? "declined" : "cancelled"} the model choice, so ` +
        "nothing was delegated. Ask them what they want, then call `set_model`, or set " +
        "AGY_ASK_MODEL=false.",
    };
  }
  const suggested = await delegator.defaultChoice();
  const defaultModel = suggested?.model;
  const content = (view.content ?? {}) as Record<string, unknown>;
  const model = typeof content.model === "string" && content.model ? content.model : defaultModel;
  if (!model) return { ok: false, error: "No model was selected; nothing was dispatched." };
  await delegator.setPreference(model === defaultModel ? undefined : model, undefined);
  return { ok: true };
}

export interface ToolHandlerOptions {
  canElicit?: (ctx?: HandlerContext) => boolean;
  updateMonitor?: UpdateMonitor;
  /** Announces a different bridge version installed on disk (`AG-20`). */
  versionDrift?: VersionDriftMonitor;
  /** Optional per-connection notice consumer for multiplexed daemon clients (`AG-21`). */
  consumeHeaderNotice?: () => string | undefined;
  /** Optional one-time stale bundled-skills notice for direct stdio connections. */
  consumeSkillsNotice?: () => string | undefined;
  inspectSkills?: () => string | undefined;
  defaultCwd?: () => Promise<string>;
  /** Explicit relative paths use the launch directory, even if MCP roots supply an omitted cwd. */
  clientCwd?: string;
  heartbeatMs?: number;
  faultLog?: FaultLog;
  /** Per-connection delegation depth reported by a daemon proxy client (`AG-21`). */
  clientDepth?: number;
  /** The host session behind this connection; absent when the server has only one. */
  client?: ClientSession;
  /** Returns true when a daemon client disconnected without sending notifications/cancelled (`AG-21`). */
  keepAliveOnDisconnect?: () => boolean;
  /** Live daemon summary surfaced in `agy_status` (`AG-21`). */
  daemonInfo?: () => DaemonRuntimeSummary;
}

export function createToolHandler(
  tool: ToolDef,
  cfg: Config,
  delegator: Delegator,
  options: ToolHandlerOptions = {},
): (args: Record<string, unknown>, ctx?: HandlerContext) => Promise<ToolResponse> {
  const resolveCwd = (cwd: string): string =>
    options.clientCwd && !path.isAbsolute(cwd) ? path.resolve(options.clientCwd, cwd) : cwd;
  const canElicit = options.canElicit ?? (() => false);
  const clientOpt = options.client ? { client: options.client } : {};
  /** A replayed run that did not succeed answers as an error, like the first reply. */
  const unsuccessful = (rec: RunRecord): boolean =>
    isTerminalState(rec.state) && rec.state !== "completed";
  const failed = (text: string, delegationFailed = true): CallToolResult =>
    makeFailedToolResult(cfg, text, delegationFailed);
  /** One-time header notices: a different version on disk first, then npm update and stale skills. */
  const headerNotice = (): string | undefined =>
    options.consumeHeaderNotice
      ? options.consumeHeaderNotice()
      : [
          options.versionDrift?.consumeHeaderNotice(),
          options.updateMonitor?.consumeHeaderNotice(),
          options.consumeSkillsNotice?.(),
        ]
          .filter(Boolean)
          .join("; ") || undefined;
  /** Determines persistence guidance from the actual owner of `rec`, not just the responding server. */
  const detachedHostOpts = (
    rec: RunRecord,
    ownedLocally: boolean,
  ): { daemonMode?: boolean; externalOwner?: boolean } => {
    const daemon = options.daemonInfo?.();
    if (ownedLocally) return { daemonMode: Boolean(daemon) };
    if (daemon && rec.bootId && rec.bootId === daemon.bootId) return { daemonMode: true };
    if (rec.bootId && rec.bootId === PROCESS_BOOT_ID) return { daemonMode: false };
    return { externalOwner: true };
  };

  const handle = async (
    args: Record<string, unknown>,
    ctx?: HandlerContext,
  ): Promise<ToolResponse> => {
    const nonce = makeNonce();

    const gated = async <T>(
      delegate: () => Promise<T>,
    ): Promise<{ kind: "done"; value: T } | { kind: "input"; result: InputRequiredResult }> => {
      const answered = await applyModelElicitationResponse(delegator, ctx);
      if (answered !== "missing") {
        if (!answered.ok) throw new Error(answered.error);
        return { kind: "done", value: await delegate() };
      }
      try {
        return { kind: "done", value: await delegate() };
      } catch (err) {
        if (!(err instanceof ModelNotChosenError)) throw err;
        if (!canElicit(ctx)) throw err;
        const prompt = await buildModelElicitation(delegator);
        if ("error" in prompt) throw new Error(prompt.error);
        return { kind: "input", result: prompt.input };
      }
    };

    try {
      if (tool.kind === "status") {
        const parsed = STATUS_SCHEMA.parse(args ?? {});
        const driftLine = options.versionDrift?.statusLine();
        const updateLine = options.updateMonitor
          ? formatUpdateStatusLine(options.updateMonitor.status)
          : undefined;
        return handleStatusTool({
          delegator,
          detail: parsed.detail ?? "full",
          forceRefresh: parsed.force_refresh === true,
          recentRunsLimit: parsed.recent_runs ?? 5,
          nonce,
          version: VERSION,
          protocolLabel: SUPPORTED_PROTOCOL_LABEL,
          ...(updateLine ? { updateLine } : {}),
          ...(driftLine ? { driftLine } : {}),
          ...(parsed.detail !== "live" && options.inspectSkills
            ? { skillsLine: options.inspectSkills() }
            : {}),
          ...(options.faultLog ? { faultLog: options.faultLog } : {}),
          ...(options.daemonInfo ? { daemon: options.daemonInfo() } : {}),
          ...clientOpt,
        });
      }
      if (tool.kind === "configure") {
        const choice = SET_MODEL_SCHEMA.parse(args);
        const pref = await delegator.setPreference(choice.model, choice.effort, {
          ...(choice.reviewer_model !== undefined ? { reviewerModel: choice.reviewer_model } : {}),
          ...(choice.reviewer_effort !== undefined
            ? { reviewerEffort: choice.reviewer_effort }
            : {}),
          ...(choice.tool_efforts !== undefined ? { toolEfforts: choice.tool_efforts } : {}),
        });
        const extras: string[] = [];
        if (pref.reviewerModel) {
          extras.push(
            `reviewer model: ${pref.reviewerModel}${pref.reviewerEffort ? ` (${pref.reviewerEffort})` : ""}`,
          );
        }
        if (pref.toolEfforts && Object.keys(pref.toolEfforts).length) {
          extras.push(
            `tool efforts: ${Object.entries(pref.toolEfforts)
              .map(([k, v]) => `${k}=${v}`)
              .join(", ")}`,
          );
        }
        return {
          content: [
            {
              type: "text",
              text:
                `[${SERVER_NAME} ${nonce}] model set to ${pref.model}` +
                (pref.effort ? ` at ${pref.effort} effort` : "") +
                (extras.length ? ` | ${extras.join(" | ")}` : "") +
                ". Saved for this machine; every tool routes to it first from now on.",
            },
          ],
          structuredContent: buildSetModelStructured(pref),
        };
      }
      if (tool.kind === "get_run") {
        const parsed = GET_RUN_SCHEMA.parse(args);
        const progress = progressReporter(ctx, cfg.redact, options.heartbeatMs);
        const watchedIds = new Set(parsed.run_ids ?? (parsed.run_id ? [parsed.run_id] : []));
        const unsubProgress =
          progress && (parsed.wait_sec ?? 0) > 0
            ? delegator.runEvents.subscribe((event) => {
                if (event.kind !== "run_progress" || !event.runId || !watchedIds.has(event.runId)) {
                  return;
                }
                progress.onProgress({
                  stepIndex: event.step ?? 0,
                  stepType: "running",
                  tokens: event.tokens ?? 0,
                  ...(event.cacheReadTokens !== undefined
                    ? {
                        usage: {
                          inputTokens: 0,
                          outputTokens: 0,
                          thinkingTokens: 0,
                          cacheReadTokens: event.cacheReadTokens,
                          totalTokens: event.tokens ?? 0,
                        },
                      }
                    : {}),
                  text: event.preview ?? "",
                  ...(event.model ? { model: event.model } : {}),
                });
              })
            : undefined;
        try {
          if (parsed.run_ids?.length) {
            const anyRes = await delegator.getRunsAny(parsed.run_ids, {
              waitSec: parsed.wait_sec ?? 0,
              signal: signalOf(ctx),
            });
            const allUnsuccessful = anyRes.items.every((it) => unsuccessful(it.record));
            return withRecordText({
              content: [
                {
                  type: "text",
                  text: renderRunAny(anyRes, nonce, {
                    includeOutput: parsed.include_output,
                    ...(parsed.wait_sec && parsed.wait_sec > 0
                      ? { waitedSec: parsed.wait_sec }
                      : {}),
                    redact: cfg.redact,
                  }),
                },
              ],
              structuredContent: structuredRunAny(anyRes),
              ...(allUnsuccessful ? { isError: true } : {}),
            });
          }
          const { record, queuePosition, queueBlocker, unsaved } = await delegator.getRun(
            parsed.run_id!,
            {
              waitSec: parsed.wait_sec ?? 0,
              signal: signalOf(ctx),
            },
          );
          const structured =
            (parsed.include_output !== false ? structuredOfRecord(record) : undefined) ??
            failureStructuredOfRecord(record);
          const text = renderRunRecord(record, nonce, {
            includeOutput: parsed.include_output,
            queuePosition,
            queueBlocker,
            ...(parsed.wait_sec && parsed.wait_sec > 0 ? { waitedSec: parsed.wait_sec } : {}),
            redact: cfg.redact,
            ...(unsaved ? { unsaved: true } : {}),
          });
          return {
            content: [{ type: "text", text }],
            ...(structured ? { structuredContent: { ...structured, record_text: text } } : {}),
            isError: unsuccessful(record) || undefined,
          };
        } finally {
          unsubProgress?.();
          progress?.stop();
        }
      }
      if (tool.kind === "list_runs") {
        const parsed = LIST_RUNS_SCHEMA.parse(args);
        const records = delegator.listRuns({
          state: parsed.state,
          limit: parsed.limit,
          cwd: parsed.cwd ? resolveCwd(parsed.cwd) : undefined,
          failureKind: parsed.failure_kind,
        });
        const runs = records.map(structuredRunSummary);
        return {
          content: [{ type: "text", text: renderRunList(records, nonce) }],
          structuredContent: { runs },
        };
      }
      if (tool.kind === "steer_run") {
        const parsed = STEER_RUN_SCHEMA.parse(args);
        const mode = parsed.mode ?? "append";
        if (parsed.run_id) {
          const result = delegator.steerRun(
            parsed.run_id,
            parsed.message,
            mode,
            options.clientDepth,
          );
          return {
            content: [{ type: "text", text: renderSteerResult(result, nonce) }],
            ...(result.accepted ? {} : { isError: true }),
          };
        }
        const broadcast = delegator.steerRuns(
          {
            ...(parsed.run_ids ? { runIds: parsed.run_ids } : {}),
            ...(parsed.all_active ? { allActive: true } : {}),
            ...clientOpt,
          },
          parsed.message,
          mode,
          options.clientDepth,
        );
        return withRecordText({
          content: [{ type: "text", text: renderSteerBroadcast(broadcast, nonce) }],
          structuredContent: structuredSteerBroadcast(broadcast),
          ...(broadcast.total > 0 && broadcast.accepted === 0 ? { isError: true } : {}),
        });
      }
      if (tool.kind === "cancel_run") {
        const parsed = CANCEL_RUN_SCHEMA.parse(args);
        if (typeof parsed.drain === "boolean") delegator.setDraining(parsed.drain, clientOpt);
        const wantsCancel = Boolean(parsed.run_id || parsed.all_queued || parsed.all);
        const result = wantsCancel
          ? await delegator.cancelRun({
              runId: parsed.run_id,
              allQueued: parsed.all_queued,
              all: parsed.all,
              pause: parsed.pause,
              ...clientOpt,
            })
          : { cancelled: [], alreadyFinished: [], otherProcess: [], notFound: [] };
        const drain =
          typeof parsed.drain === "boolean" ? delegator.drainState(options.client) : undefined;
        return withRecordText({
          content: [
            {
              type: "text",
              text: renderCancelResult(result, nonce, drain, cfg.redact),
            },
          ],
          structuredContent: {
            ...(wantsCancel ? { outcomes: structuredCancelOutcomes(result) } : {}),
            ...(result.paused?.length ? { paused_count: result.paused.length } : {}),
            ...(drain
              ? {
                  draining: drain.draining,
                  safe_to_update: drain.safeToUpdate,
                  in_flight: drain.inFlight,
                  queued: drain.queued,
                  ...(drain.since !== undefined ? { since: drain.since } : {}),
                  cancelled_count: result.cancelled.length,
                }
              : {}),
          },
        });
      }

      const routing = ROUTING_ARGS.parse(args);
      const timeoutSec = timeoutFor(cfg, tool.name, routing.timeout_sec);
      const progress = progressReporter(ctx, cfg.redact, options.heartbeatMs, {
        tool: tool.name,
        ...(routing.model ? { model: routing.model } : {}),
      });
      const signal = signalOf(ctx);
      // A replayed run another server still owns: wait for it as this call would
      // have waited for its own run (wait_sec, else the run timeout).
      const settleSaved = async (rec: RunRecord): Promise<RunRecord> =>
        isTerminalState(rec.state)
          ? rec
          : (await delegator.getRun(rec.runId, { waitSec: routing.wait_sec ?? timeoutSec, signal }))
              .record;
      const cwd = routing.cwd
        ? resolveCwd(routing.cwd)
        : options.defaultCwd
          ? await options.defaultCwd()
          : process.cwd();
      const writableDirs = [
        ...(routing.scratch_dir ? [routing.scratch_dir] : []),
        ...(routing.writable_dirs ?? []),
      ];
      const base = {
        tool,
        args,
        cwd,
        ...(routing.dirs?.length ? { dirs: routing.dirs } : {}),
        ...(routing.reference_dirs?.length ? { referenceDirs: routing.reference_dirs } : {}),
        ...(writableDirs.length ? { writableDirs } : {}),
        ...(routing.session_id ? { conversationId: routing.session_id } : {}),
        ...(routing.model ? { model: routing.model } : {}),
        ...(routing.effort ? { effort: routing.effort } : {}),
        ...(routing.exclude_model_family
          ? { excludeModelFamilies: [routing.exclude_model_family] }
          : {}),
        ...(routing.different_family_from_session
          ? { differentFamilyFromSession: routing.different_family_from_session }
          : {}),
        ...(routing.schema ? { jsonSchema: routing.schema } : {}),
        ...(routing.slash_commands !== undefined ? { slashCommands: routing.slash_commands } : {}),
        ...(routing.agent ? { agent: routing.agent } : {}),
        ...(routing.project ? { project: routing.project } : {}),
        ...(routing.remote_agent !== undefined ? { remoteAgent: routing.remote_agent } : {}),
        ...(routing.write !== undefined ? { write: routing.write } : {}),
        ...(routing.write_scope ? { writeScope: routing.write_scope } : {}),
        ...(routing.write_paths?.length ? { writePaths: routing.write_paths } : {}),
        ...(routing.write_profiles?.length ? { writeProfiles: routing.write_profiles } : {}),
        ...(routing.backup !== undefined ? { backup: routing.backup } : {}),
        ...(routing.on_write_conflict ? { onWriteConflict: routing.on_write_conflict } : {}),
        ...(routing.brief_precedence !== undefined
          ? { briefPrecedence: routing.brief_precedence }
          : {}),
        ...(routing.sandbox !== undefined ? { sandbox: routing.sandbox } : {}),
        ...(routing.priority ? { priority: routing.priority } : {}),
        ...(routing.max_tokens !== undefined ? { maxTokens: routing.max_tokens } : {}),
        ...(routing.max_cache_read_tokens !== undefined
          ? { maxCacheReadTokens: routing.max_cache_read_tokens }
          : {}),
        ...(routing.max_queue_wait_sec !== undefined
          ? { maxQueueWaitSec: routing.max_queue_wait_sec }
          : {}),
        ...(routing.after?.length ? { after: routing.after } : {}),
        ...(routing.idle_timeout_sec !== undefined
          ? { idleTimeoutSec: routing.idle_timeout_sec }
          : {}),
        ...(routing.wrap_up_sec !== undefined ? { wrapUpSec: routing.wrap_up_sec } : {}),
        ...(routing.idempotency_key ? { idempotencyKey: routing.idempotency_key } : {}),
        ...(routing.retry_failed !== undefined ? { retryFailed: routing.retry_failed } : {}),
        ...(routing.client_ref ? { clientRef: routing.client_ref } : {}),
        ...(routing.title ? { title: routing.title } : {}),
        ...(tool.kind !== "fanout" && routing.prompt_file
          ? { promptFile: routing.prompt_file }
          : {}),
        ...(tool.kind !== "fanout" && routing.output_path
          ? { outputPath: routing.output_path }
          : {}),
        ...(routing.allow_duplicate !== undefined
          ? { allowDuplicate: routing.allow_duplicate }
          : {}),
        ...(options.clientDepth !== undefined ? { depthOverride: options.clientDepth } : {}),
        ...clientOpt,
        timeoutSec,
        ...(signal ? { signal } : {}),
        ...(progress ? { onProgress: progress.onProgress } : {}),
      };

      try {
        if (
          tool.name === "follow_up" &&
          (args.resume_run_id !== undefined ||
            args.resume_run_ids !== undefined ||
            args.resume_state !== undefined)
        ) {
          const parsed = tool.schema.parse(args) as {
            resume_run_id?: string;
            resume_run_ids?: string[];
            resume_state?: "paused" | "interrupted" | "paused_or_interrupted";
            resume_mode?: "checkpoint" | "session";
            dry_run?: boolean;
            max_age_sec?: number;
            limit?: number;
            question?: string;
          };
          if (parsed.resume_run_ids?.length || parsed.resume_state) {
            if (!parsed.dry_run && parsed.resume_mode !== "session") {
              const modelGate = await gated(() => delegator.ensureModelSelected(routing.model));
              if (modelGate.kind === "input") return modelGate.result;
            }
            const bulk = await delegator.resumeRuns({
              ...(parsed.resume_run_ids ? { runIds: parsed.resume_run_ids } : {}),
              ...(parsed.resume_state ? { state: parsed.resume_state } : {}),
              ...(routing.cwd ? { cwd } : {}),
              ...(parsed.max_age_sec !== undefined ? { maxAgeSec: parsed.max_age_sec } : {}),
              ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
              ...(parsed.resume_mode ? { mode: parsed.resume_mode } : {}),
              ...(parsed.question ? { question: parsed.question } : {}),
              ...(routing.model ? { model: routing.model } : {}),
              ...(routing.effort ? { effort: routing.effort } : {}),
              ...(routing.exclude_model_family
                ? { excludeModelFamilies: [routing.exclude_model_family] }
                : {}),
              ...(routing.write !== undefined ? { write: routing.write } : {}),
              ...(routing.write_scope ? { writeScope: routing.write_scope } : {}),
              ...(routing.write_paths?.length ? { writePaths: routing.write_paths } : {}),
              ...(routing.write_profiles?.length ? { writeProfiles: routing.write_profiles } : {}),
              ...(routing.backup !== undefined ? { backup: routing.backup } : {}),
              ...(routing.brief_precedence !== undefined
                ? { briefPrecedence: routing.brief_precedence }
                : {}),
              dryRun: parsed.dry_run === true,
              ...(routing.timeout_sec !== undefined ? { timeoutSec: routing.timeout_sec } : {}),
              ...(routing.wrap_up_sec !== undefined ? { wrapUpSec: routing.wrap_up_sec } : {}),
              ...(routing.max_tokens !== undefined ? { maxTokens: routing.max_tokens } : {}),
              ...(routing.max_cache_read_tokens !== undefined
                ? { maxCacheReadTokens: routing.max_cache_read_tokens }
                : {}),
              ...(routing.idle_timeout_sec !== undefined
                ? { idleTimeoutSec: routing.idle_timeout_sec }
                : {}),
              ...(routing.priority ? { priority: routing.priority } : {}),
              ...(routing.allow_duplicate !== undefined
                ? { allowDuplicate: routing.allow_duplicate }
                : {}),
              ...(routing.client_ref ? { clientRef: routing.client_ref } : {}),
              ...(options.clientDepth !== undefined ? { depthOverride: options.clientDepth } : {}),
              ...clientOpt,
            });
            return withRecordText({
              content: [{ type: "text", text: renderBulkResumeResult(bulk, nonce, cfg.redact) }],
              structuredContent: structuredBulkResumeResult(bulk),
              ...(bulk.total > 0 && bulk.failed === bulk.total ? { isError: true } : {}),
            });
          }
          const outcome = await gated(() =>
            delegator.resumeRun({
              runId: parsed.resume_run_id!,
              ...(parsed.resume_mode ? { mode: parsed.resume_mode } : {}),
              ...(parsed.question ? { question: parsed.question } : {}),
              ...(routing.model ? { model: routing.model } : {}),
              ...(routing.effort ? { effort: routing.effort } : {}),
              ...(routing.exclude_model_family
                ? { excludeModelFamilies: [routing.exclude_model_family] }
                : {}),
              ...(routing.write !== undefined ? { write: routing.write } : {}),
              ...(routing.write_scope ? { writeScope: routing.write_scope } : {}),
              ...(routing.write_paths?.length ? { writePaths: routing.write_paths } : {}),
              ...(routing.write_profiles?.length ? { writeProfiles: routing.write_profiles } : {}),
              ...(routing.backup !== undefined ? { backup: routing.backup } : {}),
              ...(routing.brief_precedence !== undefined
                ? { briefPrecedence: routing.brief_precedence }
                : {}),
              ...(routing.timeout_sec !== undefined ? { timeoutSec: routing.timeout_sec } : {}),
              ...(routing.wrap_up_sec !== undefined ? { wrapUpSec: routing.wrap_up_sec } : {}),
              ...(routing.max_tokens !== undefined ? { maxTokens: routing.max_tokens } : {}),
              ...(routing.max_cache_read_tokens !== undefined
                ? { maxCacheReadTokens: routing.max_cache_read_tokens }
                : {}),
              ...(routing.idle_timeout_sec !== undefined
                ? { idleTimeoutSec: routing.idle_timeout_sec }
                : {}),
              ...(routing.priority ? { priority: routing.priority } : {}),
              ...(routing.background !== undefined ? { background: routing.background } : {}),
              ...(routing.wait_sec !== undefined ? { waitSec: routing.wait_sec } : {}),
              ...(routing.output_path ? { outputPath: routing.output_path } : {}),
              ...(routing.allow_duplicate !== undefined
                ? { allowDuplicate: routing.allow_duplicate }
                : {}),
              ...(routing.client_ref ? { clientRef: routing.client_ref } : {}),
              ...(routing.title ? { title: routing.title } : {}),
              ...(options.clientDepth !== undefined ? { depthOverride: options.clientDepth } : {}),
              ...clientOpt,
              ...(options.keepAliveOnDisconnect
                ? { keepAliveOnDisconnect: options.keepAliveOnDisconnect }
                : {}),
              ...(signal ? { signal } : {}),
              ...(progress ? { onProgress: progress.onProgress } : {}),
            }),
          );
          if (outcome.kind === "input") return outcome.result;
          const dispatch = outcome.value;
          if (dispatch.kind === "detached") {
            return {
              content: [
                {
                  type: "text",
                  text: renderDetachedRun(dispatch.record, nonce, {
                    queuePosition: dispatch.queuePosition,
                    queueLoad: dispatch.queueLoad,
                    queueBlocker: dispatch.queueBlocker,
                    deduplicated: dispatch.deduplicated,
                    updateNotice: headerNotice(),
                    ...detachedHostOpts(dispatch.record, true),
                    redact: cfg.redact,
                  }),
                },
              ],
            };
          }
          if (dispatch.kind === "saved") {
            const saved = routing.background ? dispatch.record : await settleSaved(dispatch.record);
            if (!isTerminalState(saved.state)) {
              return {
                content: [
                  {
                    type: "text",
                    text: renderDetachedRun(saved, nonce, {
                      deduplicated: true,
                      updateNotice: headerNotice(),
                      ...detachedHostOpts(saved, false),
                      redact: cfg.redact,
                    }),
                  },
                ],
              };
            }
            const structured = structuredOfRecord(saved) ?? failureStructuredOfRecord(saved);
            const savedRecord =
              delegator.recentRuns().find((r) => r.runId === saved.runId) ??
              completedFromRunRecord(saved);
            const text = renderRunRecord(saved, nonce, { deduplicated: true, redact: cfg.redact });
            const reply = unsuccessful(saved)
              ? failed(text)
              : { content: [{ type: "text" as const, text }] };
            return {
              ...reply,
              ...(structured ? { structuredContent: { ...structured, record_text: text } } : {}),
              _meta: buildDelegationPluginMeta(savedRecord, cfg.redact),
            };
          }
          const delegation = dispatch.delegation;
          const structured = structuredOf(delegation);
          const record = delegation.runId
            ? delegator.recentRuns(10).find((r) => r.runId === delegation.runId)
            : undefined;
          const meta = record ? buildDelegationPluginMeta(record, cfg.redact) : undefined;
          const effectiveTimeoutSec =
            (delegation.runId ? delegator.peekRun(delegation.runId)?.timeoutSec : undefined) ??
            timeoutSec;
          return withRecordText({
            content: [
              {
                type: "text",
                text: renderDelegation(
                  delegation,
                  effectiveTimeoutSec,
                  nonce,
                  headerNotice(),
                  cfg.redact,
                ),
              },
            ],
            ...(structured ? { structuredContent: structured } : {}),
            ...(meta ? { _meta: meta } : {}),
            isError: delegation.timedOut || undefined,
          });
        }
        if (tool.kind === "fanout") {
          if (routing.prompt_file || routing.output_path) {
            throw new InvalidRequestError(
              "delegate_many does not support `prompt_file` or `output_path`; use a single-run tool (e.g. `delegate`) instead.",
            );
          }
          tool.schema.parse(args);
          const modelsChosen = Array.isArray(args.models) && args.models.length > 0;
          const outcome = await gated(() =>
            delegator.runMany(base, fanoutLegs(args), {
              modelsChosen,
              background: routing.background,
              waitSec: routing.wait_sec,
              ...(options.keepAliveOnDisconnect
                ? { keepAliveOnDisconnect: options.keepAliveOnDisconnect }
                : {}),
            }),
          );
          if (outcome.kind === "input") return outcome.result;
          const fanout = outcome.value;
          if (fanout.kind === "detached") {
            return {
              content: [
                {
                  type: "text",
                  text: renderDetachedRun(fanout.record, nonce, {
                    deduplicated: fanout.deduplicated,
                    updateNotice: headerNotice(),
                    ...detachedHostOpts(fanout.record, true),
                    redact: cfg.redact,
                  }),
                },
              ],
            };
          }
          if (fanout.kind === "saved") {
            // Still running under another server sharing the run store: a caller that
            // asked to detach gets the run id and get_run instructions, and one that
            // waits waits for it, as a fresh call would, rather than a snapshot.
            const saved = routing.background ? fanout.record : await settleSaved(fanout.record);
            if (!isTerminalState(saved.state)) {
              return {
                content: [
                  {
                    type: "text",
                    text: renderDetachedRun(saved, nonce, {
                      deduplicated: true,
                      updateNotice: headerNotice(),
                      ...detachedHostOpts(saved, false),
                      redact: cfg.redact,
                    }),
                  },
                ],
              };
            }
            const savedRecord =
              delegator.recentRuns().find((r) => r.runId === saved.runId) ??
              completedFromRunRecord(saved);
            const text = renderRunRecord(saved, nonce, { deduplicated: true, redact: cfg.redact });
            const meta = buildDelegationPluginMeta(savedRecord, cfg.redact);
            // A replay of a run that did not succeed is an error, with the same
            // strict-mode instructions as the first reply.
            if (unsuccessful(saved))
              return {
                ...failed(text),
                structuredContent: { ...failureStructuredOfRecord(saved), record_text: text },
                _meta: meta,
              };
            return { content: [{ type: "text", text }], _meta: meta };
          }
          const results = fanout.results;
          const parentRecord = delegator.recentRuns().find((r) => r.runId === fanout.runId);
          const text = renderFanout(results, timeoutSec, nonce, cfg, headerNotice(), fanout.runId);
          const meta = parentRecord
            ? buildDelegationPluginMeta(parentRecord, cfg.redact)
            : undefined;
          if (results.every((r) => r.error || r.delegation?.timedOut)) return failed(text);
          return {
            content: [{ type: "text", text }],
            ...(meta ? { _meta: meta } : {}),
          };
        }

        const outcome = await gated(() =>
          delegator.dispatch(base, {
            background: routing.background,
            waitSec: routing.wait_sec,
            ...(options.keepAliveOnDisconnect
              ? { keepAliveOnDisconnect: options.keepAliveOnDisconnect }
              : {}),
          }),
        );
        if (outcome.kind === "input") return outcome.result;
        const dispatch = outcome.value;
        if (dispatch.kind === "detached") {
          return {
            content: [
              {
                type: "text",
                text: renderDetachedRun(dispatch.record, nonce, {
                  queuePosition: dispatch.queuePosition,
                  queueLoad: dispatch.queueLoad,
                  queueBlocker: dispatch.queueBlocker,
                  deduplicated: dispatch.deduplicated,
                  updateNotice: headerNotice(),
                  ...detachedHostOpts(dispatch.record, true),
                  redact: cfg.redact,
                }),
              },
            ],
          };
        }
        if (dispatch.kind === "saved") {
          const saved = routing.background ? dispatch.record : await settleSaved(dispatch.record);
          if (!isTerminalState(saved.state)) {
            return {
              content: [
                {
                  type: "text",
                  text: renderDetachedRun(saved, nonce, {
                    deduplicated: true,
                    updateNotice: headerNotice(),
                    ...detachedHostOpts(saved, false),
                    redact: cfg.redact,
                  }),
                },
              ],
            };
          }
          const structured = structuredOfRecord(saved) ?? failureStructuredOfRecord(saved);
          const savedRecord =
            delegator.recentRuns().find((r) => r.runId === saved.runId) ??
            completedFromRunRecord(saved);
          const text = renderRunRecord(saved, nonce, { deduplicated: true, redact: cfg.redact });
          const reply = unsuccessful(saved)
            ? failed(text)
            : { content: [{ type: "text" as const, text }] };
          return {
            ...reply,
            ...(structured ? { structuredContent: { ...structured, record_text: text } } : {}),
            _meta: buildDelegationPluginMeta(savedRecord, cfg.redact),
          };
        }

        const delegation = dispatch.delegation;
        const structured = structuredOf(delegation);
        const record = delegation.runId
          ? delegator.recentRuns(10).find((r) => r.runId === delegation.runId)
          : undefined;
        const meta = record ? buildDelegationPluginMeta(record, cfg.redact) : undefined;
        return withRecordText({
          content: [
            {
              type: "text",
              text: renderDelegation(delegation, timeoutSec, nonce, headerNotice(), cfg.redact),
            },
          ],
          ...(structured ? { structuredContent: structured } : {}),
          ...(meta ? { _meta: meta } : {}),
          isError: delegation.timedOut || undefined,
        });
      } finally {
        progress?.stop();
      }
    } catch (err) {
      return formatToolFailureResponse({
        err,
        cfg,
        delegator,
        nonce,
        version: VERSION,
        ...(options.faultLog ? { faultLog: options.faultLog } : {}),
      });
    }
  };

  return async (args, ctx) => {
    const response = await handle(args, ctx);
    if ("resultType" in response && response.resultType === "input_required") return response;
    return cfg.redact ? (redactDeep(response).value as CallToolResult) : response;
  };
}
