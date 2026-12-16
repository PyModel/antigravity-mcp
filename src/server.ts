import { fileURLToPath } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
} from "@modelcontextprotocol/server";
import { probeCapabilities, type Capabilities } from "./capabilities.js";
import { probeConfinement, unavailableConfinement, type Confinement } from "./confine.js";
import { loadConfig, timeoutFor, type Config } from "./config.js";
import { cacheDir, FileCooldownStore, legacyCacheDir } from "./cooldown-store.js";
import { configDir, FilePreferenceStore, legacyConfigDir } from "./preferences.js";
import { Delegator } from "./delegation.js";
import { ModelNotChosenError } from "./delegation-types.js";
import { redactDeep } from "./egress.js";
import { InvalidRequestError } from "./failure.js";
import { join } from "node:path";
import { FileFaultLog, faultsFile, type FaultLog } from "./fault-log.js";
import { completedFromRunRecord } from "./live-runs.js";
import { reapStaleChildren } from "./stale-reaper.js";
import { removeLogDir, sweepStaleLogs } from "./runner-args.js";
import { ModelRegistry, listModels } from "./models.js";
import { CooldownRegistry } from "./quota.js";
import { FileRunStore, isTerminalState, runsDir, type RunRecord } from "./run-store.js";
import { formatToolFailureResponse, makeFailedToolResult } from "./server-errors.js";
import {
  CANCEL_RUN_SCHEMA,
  STEER_RUN_SCHEMA,
  GET_RUN_SCHEMA,
  LIST_RUNS_SCHEMA,
  ROUTING_ARGS,
  SET_MODEL_SCHEMA,
  STATUS_SCHEMA,
  TOOLS,
  type ToolDef,
} from "./tools.js";
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_TITLE } from "./identity.js";
import { BRIDGE_VERSION, VersionDriftMonitor } from "./bridge-identity.js";
import {
  defaultSkillTargets,
  formatSkillsStatusLine,
  inspectInstalledSkills,
} from "./skills-status.js";
import { UpdateMonitor, formatUpdateStatusLine } from "./update.js";
import { progressReporter, signalOf, type HandlerContext } from "./progress.js";
import {
  failureStructuredOfRecord,
  renderCancelResult,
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
  "server/discover": { ttlMs: 300_000, cacheScope: "public" as const },
};

export type ToolResponse = CallToolResult | InputRequiredResult;

/**
 * Resolves a default workspace `cwd` from the client's MCP `roots/list` on
 * legacy 2025-11-25 connections when the client advertises `roots` capability.
 * On stateless MCP 2026-07-28 connections, push `roots/list` is unsupported and
 * omitted `cwd` falls back to `process.cwd()`.
 */
function makeDefaultCwdResolver(server: McpServer): () => Promise<string> {
  let cached: string | null | undefined;
  try {
    server.server.setNotificationHandler("notifications/roots/list_changed", () => {
      cached = undefined;
    });
  } catch {
    // Older/custom server shims may not wire notification handlers.
  }
  return async () => {
    if (cached !== undefined) return cached ?? process.cwd();
    const caps = server.server.getClientCapabilities();
    if (!caps?.roots) return process.cwd();
    try {
      const result = await server.server.listRoots(undefined, { timeout: 2_000 });
      const firstFile = result.roots.find((r) => r.uri.startsWith("file://"));
      cached = firstFile ? fileURLToPath(firstFile.uri) : null;
      return cached ?? process.cwd();
    } catch {
      return process.cwd();
    }
  };
}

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
  inspectSkills?: () => string | undefined;
  defaultCwd?: () => Promise<string>;
  heartbeatMs?: number;
  faultLog?: FaultLog;
}

export function createToolHandler(
  tool: ToolDef,
  cfg: Config,
  delegator: Delegator,
  options: ToolHandlerOptions = {},
): (args: Record<string, unknown>, ctx?: HandlerContext) => Promise<ToolResponse> {
  const canElicit = options.canElicit ?? (() => false);
  /** A replayed run that did not succeed answers as an error, like the first reply. */
  const unsuccessful = (rec: RunRecord): boolean =>
    isTerminalState(rec.state) && rec.state !== "completed";
  const failed = (text: string, delegationFailed = true): CallToolResult =>
    makeFailedToolResult(cfg, text, delegationFailed);
  /** One-time header notices: a different version on disk first, then an npm update. */
  const headerNotice = (): string | undefined =>
    [options.versionDrift?.consumeHeaderNotice(), options.updateMonitor?.consumeHeaderNotice()]
      .filter(Boolean)
      .join("; ") || undefined;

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
        try {
          if (parsed.run_ids?.length) {
            const anyRes = await delegator.getRunsAny(parsed.run_ids, {
              waitSec: parsed.wait_sec ?? 0,
              signal: signalOf(ctx),
            });
            const allUnsuccessful = anyRes.items.every((it) => unsuccessful(it.record));
            return {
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
            };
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
          progress?.stop();
        }
      }
      if (tool.kind === "list_runs") {
        const parsed = LIST_RUNS_SCHEMA.parse(args);
        const records = delegator.listRuns({
          state: parsed.state,
          limit: parsed.limit,
          cwd: parsed.cwd,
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
          const result = delegator.steerRun(parsed.run_id, parsed.message, mode);
          return {
            content: [{ type: "text", text: renderSteerResult(result, nonce) }],
            ...(result.accepted ? {} : { isError: true }),
          };
        }
        const broadcast = delegator.steerRuns(
          {
            ...(parsed.run_ids ? { runIds: parsed.run_ids } : {}),
            ...(parsed.all_active ? { allActive: true } : {}),
          },
          parsed.message,
          mode,
        );
        return {
          content: [{ type: "text", text: renderSteerBroadcast(broadcast, nonce) }],
          structuredContent: structuredSteerBroadcast(broadcast),
          ...(broadcast.total > 0 && broadcast.accepted === 0 ? { isError: true } : {}),
        };
      }
      if (tool.kind === "cancel_run") {
        const parsed = CANCEL_RUN_SCHEMA.parse(args);
        if (typeof parsed.drain === "boolean") delegator.setDraining(parsed.drain);
        const wantsCancel = Boolean(parsed.run_id || parsed.all_queued || parsed.all);
        const result = wantsCancel
          ? await delegator.cancelRun({
              runId: parsed.run_id,
              allQueued: parsed.all_queued,
              all: parsed.all,
            })
          : { cancelled: [], alreadyFinished: [], otherProcess: [], notFound: [] };
        const drain = typeof parsed.drain === "boolean" ? delegator.drainState() : undefined;
        return {
          content: [{ type: "text", text: renderCancelResult(result, nonce, drain) }],
          structuredContent: {
            ...(wantsCancel ? { outcomes: structuredCancelOutcomes(result) } : {}),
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
        };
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
      const cwd = routing.cwd ?? (options.defaultCwd ? await options.defaultCwd() : process.cwd());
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
        timeoutSec,
        ...(signal ? { signal } : {}),
        ...(progress ? { onProgress: progress.onProgress } : {}),
      };

      try {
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
            }),
          );
          if (outcome.kind === "input") return outcome.result;
          const fanout = outcome.value;
          const updateNotice = headerNotice();
          if (fanout.kind === "detached") {
            return {
              content: [
                {
                  type: "text",
                  text: renderDetachedRun(fanout.record, nonce, {
                    deduplicated: fanout.deduplicated,
                    updateNotice,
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
                      updateNotice,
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
          const text = renderFanout(results, timeoutSec, nonce, cfg, updateNotice, fanout.runId);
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
          }),
        );
        if (outcome.kind === "input") return outcome.result;
        const dispatch = outcome.value;
        const updateNotice = headerNotice();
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
                  updateNotice,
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
                    updateNotice,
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
        return {
          content: [
            { type: "text", text: renderDelegation(delegation, timeoutSec, nonce, updateNotice) },
          ],
          ...(structured ? { structuredContent: structured } : {}),
          ...(meta ? { _meta: meta } : {}),
          isError: delegation.timedOut || undefined,
        };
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

export interface ServerRuntime {
  createMcpServer(era?: "modern" | "legacy"): McpServer;
  shutdown(): void;
  readonly updateMonitor: UpdateMonitor;
}

export function createServerRuntime(
  env: Record<string, string | undefined> = process.env,
): ServerRuntime {
  const cfg = loadConfig(env);
  const faultLog = new FileFaultLog(faultsFile(env));
  const runStore = new FileRunStore(cfg.runStoreDir ?? runsDir(env), {
    retentionHours: cfg.runRetentionHours,
    onSaveError: (code) =>
      faultLog.record({
        category: "store_write_error",
        component: "run-store",
        version: VERSION,
        summary: `run records could not be saved (${code})`,
        code,
      }),
  });
  void Promise.resolve().then(() => {
    sweepStaleLogs();
    reapStaleChildren(runStore, {
      onReaped: (rec, pid) =>
        faultLog.record({
          category: "orphan_reaped",
          component: "reaper",
          version: VERSION,
          summary: `reaped orphaned agy child pid ${pid} from ${rec.runId}`,
        }),
    });
  });

  let activeDelegator: Delegator | undefined;
  let stopped = false;

  const updateMonitor = new UpdateMonitor({
    currentVersion: VERSION,
    cooldownHours: cfg.updateCooldownHours,
    updateCheckMode: cfg.updateCheck,
    env,
    onError: (reason) =>
      faultLog.record({
        category: "update_check_error",
        component: "update",
        version: VERSION,
        summary: reason,
      }),
  });

  const confineMode = cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace";
  const ready: Promise<Delegator> = Promise.all([
    probeCapabilities(cfg.agyPath),
    cfg.readOnlyEnforcement === "off"
      ? Promise.resolve(unavailableConfinement("AGY_READ_ONLY_ENFORCEMENT is off"))
      : probeConfinement(process.platform, undefined, confineMode),
  ]).then(([caps, confinement]) => {
    if (!confinement.available && cfg.readOnlyEnforcement !== "off") {
      console.error(
        `${SERVER_NAME}: read-only runs cannot be confined here (${confinement.reason}); ` +
          (cfg.readOnlyEnforcement === "require" || cfg.readOnlyEnforcement === "strict"
            ? `AGY_READ_ONLY_ENFORCEMENT=${cfg.readOnlyEnforcement}, so read-only tools will refuse to run.`
            : "they will be watched, not enforced."),
      );
    }
    if (caps.version.startsWith("unknown")) {
      console.error(
        `${SERVER_NAME}: could not probe "${cfg.agyPath}" (${caps.version}). ` +
          `Delegation will run in a degraded mode with no JSON envelope, no denied-action ` +
          `reporting and no structured output. Check AGY_PATH, or install the Antigravity CLI.`,
      );
      faultLog.record({
        category: caps.notInstalled ? "not_installed" : "degraded_probe",
        component: "server",
        version: VERSION,
        summary: `startup capability probe degraded (${caps.version})`,
      });
    } else if (caps.missing.length) {
      console.error(
        `${SERVER_NAME}: agy ${caps.version} does not support ${caps.missing.join(", ")}; ` +
          `those features are disabled for this session.`,
      );
    }
    const delegator = makeDelegatorInstance(cfg, caps, confinement, env, { runStore, faultLog });
    activeDelegator = delegator;
    if (stopped) delegator.shutdown();
    return delegator;
  });

  let unregisterShutdown: () => void = () => {};
  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    unregisterShutdown();
    updateMonitor.stop();
    activeDelegator?.shutdown();
    removeLogDir();
  };
  unregisterShutdown = installShutdown(shutdown);

  const versionDrift = new VersionDriftMonitor();
  const inspectSkills = () =>
    formatSkillsStatusLine(inspectInstalledSkills(VERSION, defaultSkillTargets(env)), VERSION);

  return {
    shutdown,
    updateMonitor,
    createMcpServer: (era?: "modern" | "legacy") => {
      const server = createMcpServerWithTools(cfg, ready, {
        updateMonitor,
        versionDrift,
        inspectSkills,
        faultLog,
      });
      if (era === "modern") {
        setImmediate(() => {
          if (!stopped) updateMonitor.start();
        });
      } else {
        server.server.oninitialized = () => {
          if (!stopped) updateMonitor.start();
        };
      }
      return server;
    },
  };
}

export async function createServer(): Promise<McpServer> {
  return createServerRuntime().createMcpServer();
}

const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export function installShutdown(stop: () => void, proc: NodeJS.Process = process): () => void {
  let done = false;
  const run = (): void => {
    if (done) return;
    done = true;
    try {
      stop();
    } catch {
      // Shutdown must never itself throw on the way out.
    }
  };
  const handlers: Array<[(typeof SHUTDOWN_SIGNALS)[number], () => void]> = [];
  proc.once("exit", run);
  for (const sig of SHUTDOWN_SIGNALS) {
    const handler = () => {
      run();
      proc.removeListener(sig, handler);
      try {
        proc.kill(proc.pid, sig);
      } catch {
        // Windows libuv cannot re-raise every signal (e.g. SIGHUP throws
        // ENOSYS); exit cleanly rather than turning shutdown into an uncaught error.
        proc.exit(1);
      }
    };
    handlers.push([sig, handler]);
    proc.once(sig, handler);
  }
  return () => {
    proc.removeListener("exit", run);
    for (const [sig, handler] of handlers) {
      proc.removeListener(sig, handler);
    }
  };
}

export interface BuildServerOptions {
  updateMonitor?: UpdateMonitor;
  versionDrift?: VersionDriftMonitor;
  inspectSkills?: () => string | undefined;
  env?: Record<string, string | undefined>;
  faultLog?: FaultLog;
}

function makeDelegatorInstance(
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement,
  env: Record<string, string | undefined> = process.env,
  shared?: { runStore?: FileRunStore; faultLog?: FaultLog },
): Delegator {
  return new Delegator(
    cfg,
    new ModelRegistry(() => listModels(cfg.agyPath)),
    caps,
    {
      confinement,
      cooldowns: new CooldownRegistry(new FileCooldownStore(cacheDir(env), legacyCacheDir(env))),
      // A separate directory: the hold is not a model, so it never shows as a cooldown.
      upstreamStore: new FileCooldownStore(join(cacheDir(env), "upstream")),
      preferences: new FilePreferenceStore(configDir(env), legacyConfigDir(env)),
      runStore:
        shared?.runStore ??
        new FileRunStore(cfg.runStoreDir ?? runsDir(env), {
          retentionHours: cfg.runRetentionHours,
        }),
      reprobeCapabilities: () => probeCapabilities(cfg.agyPath),
      ...(shared?.faultLog ? { faultLog: shared.faultLog } : {}),
    },
    env,
  );
}

function clientCapabilitiesFor(
  server: McpServer,
  ctx?: HandlerContext,
): ClientCapabilities | undefined {
  const envelope = ctx?.mcpReq?.envelope as Record<string, unknown> | undefined;
  const modern = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  return modern ?? server.server.getClientCapabilities();
}

function createMcpServerWithTools(
  cfg: Config,
  delegatorOrReady: Delegator | Promise<Delegator>,
  options: BuildServerOptions,
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: SERVER_TITLE, version: VERSION },
    { cacheHints: SERVER_CACHE_HINTS, instructions: SERVER_INSTRUCTIONS },
  );
  const canElicit = (ctx?: HandlerContext): boolean =>
    Boolean(clientCapabilitiesFor(server, ctx)?.elicitation?.form);
  const defaultCwd = makeDefaultCwdResolver(server);
  const handlerOpts: ToolHandlerOptions = {
    canElicit,
    updateMonitor: options.updateMonitor,
    ...(options.versionDrift ? { versionDrift: options.versionDrift } : {}),
    inspectSkills: options.inspectSkills,
    defaultCwd,
    faultLog: options.faultLog,
  };
  for (const tool of TOOLS) {
    const meta = {
      description: tool.description,
      inputSchema: tool.schema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: tool.annotations,
    };
    if (delegatorOrReady instanceof Promise) {
      const handlerReady = delegatorOrReady.then((d) =>
        createToolHandler(tool, cfg, d, handlerOpts),
      );
      server.registerTool(tool.name, meta, async (args, ctx) =>
        (await handlerReady)(args as Record<string, unknown>, ctx),
      );
    } else {
      const handler = createToolHandler(tool, cfg, delegatorOrReady, handlerOpts);
      server.registerTool(tool.name, meta, (args, ctx) =>
        handler(args as Record<string, unknown>, ctx),
      );
    }
  }
  return server;
}

export function buildServer(
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement = unavailableConfinement("write confinement was not set up"),
  options: BuildServerOptions = {},
): McpServer {
  const delegator = makeDelegatorInstance(cfg, caps, confinement, options.env);
  const unregisterShutdown = installShutdown(() => {
    delegator.shutdown();
    removeLogDir();
  });
  const server = createMcpServerWithTools(cfg, delegator, options);
  server.server.onclose = () => {
    unregisterShutdown();
    delegator.shutdown();
  };
  return server;
}
