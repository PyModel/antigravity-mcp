import { randomBytes } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { AccountQuota } from "./account-quota.js";
import { formatQueueBlocker } from "./concurrency.js";
import type { DaemonRuntimeSummary } from "./daemon-protocol.js";
import type { Delegator, DelegatorStatus } from "./delegation.js";
import { sessionDrainNote, type ClientSession } from "./delegation-types.js";
import { redactDeep } from "./egress.js";
import { classifyMessage } from "./failure.js";
import type { FaultEntry, FaultLog } from "./fault-log.js";
import { SERVER_NAME } from "./identity.js";
import { bridgeMeta, bridgeStatusLine } from "./bridge-identity.js";
import type {
  AgyStatusStructured,
  CompletedRunRecord,
  LiveRunSnapshot,
  SetModelStructured,
} from "./live-runs.js";
import type { ModelInfo, ModelListError } from "./models.js";
import type { ModelPreference } from "./preferences.js";
import { formatTokenCount } from "./progress.js";
import { renderStatus } from "./render.js";
import { loginStatusLine } from "./render-status.js";
import { COUNCIL_SLOTS, type FanoutLeg } from "./routing.js";
import { UPSTREAM_AGY_VERSION } from "./upstream-agy.js";

export type LoginStatus = NonNullable<AgyStatusStructured["login"]>;

function authFailureRunsText(failures: number): string {
  return failures === 1
    ? "the last run failed authentication"
    : `the last ${failures} runs failed authentication`;
}

/** Derives sign-in status from signals already gathered by status/delegation (zero extra spawns). */
export function deriveLoginStatus(input: {
  status: DelegatorStatus;
  models?: ModelInfo[] | null;
  modelsError?: ModelListError;
  quota?: AccountQuota | null;
}): LoginStatus | undefined {
  const hasModels = Boolean(input.models && input.models.length > 0);
  const hasQuota = input.quota?.available === true;
  const hasPositive = hasModels || hasQuota;

  const modelsAuthReason =
    input.modelsError?.kind === "unauthenticated" ? input.modelsError.message : undefined;
  const quotaAuthReason =
    input.quota &&
    !input.quota.available &&
    classifyMessage(input.quota.reason) === "unauthenticated"
      ? input.quota.reason
      : undefined;
  const upstreamAuthFailures =
    input.status.upstream?.kind === "unauthenticated" ? input.status.upstream.failures : undefined;
  const hasNegative =
    modelsAuthReason !== undefined ||
    quotaAuthReason !== undefined ||
    upstreamAuthFailures !== undefined;

  if (hasPositive && hasNegative) {
    if (hasModels) {
      if (upstreamAuthFailures !== undefined) {
        return {
          status: "unknown",
          reason: `Models are available, but ${authFailureRunsText(upstreamAuthFailures)}.`,
        };
      }
      if (quotaAuthReason !== undefined) {
        return {
          status: "unknown",
          reason: "Models are available, but account quota failed authentication.",
        };
      }
      return {
        status: "unknown",
        reason: "Models are available, but listing models failed authentication.",
      };
    }
    if (upstreamAuthFailures !== undefined) {
      return {
        status: "unknown",
        reason: `Account quota is available, but ${authFailureRunsText(upstreamAuthFailures)}.`,
      };
    }
    return {
      status: "unknown",
      reason: "Account quota is available, but listing models failed authentication.",
    };
  }
  if (hasPositive) return { status: "authenticated" };
  if (modelsAuthReason !== undefined) {
    return { status: "unauthenticated", reason: modelsAuthReason };
  }
  if (quotaAuthReason !== undefined) {
    return { status: "unauthenticated", reason: quotaAuthReason };
  }
  if (upstreamAuthFailures !== undefined) {
    const runs = authFailureRunsText(upstreamAuthFailures);
    return {
      status: "unknown",
      reason: `${runs[0]!.toUpperCase()}${runs.slice(1)}.`,
    };
  }
  if (input.status.notInstalled) {
    return { status: "unknown", reason: "agy is not installed" };
  }
  if (input.modelsError) {
    return { status: "unknown", reason: input.modelsError.message };
  }
  if (input.quota && !input.quota.available && /timed?\s*out|timeout/i.test(input.quota.reason)) {
    return { status: "unknown", reason: input.quota.reason };
  }
  return undefined;
}

/** A per-call fence so a delegated payload cannot forge this server's own metadata. */
export function makeNonce(): string {
  return randomBytes(6).toString("hex");
}

/**
 * Compact opportunistic `_meta["claude/plugins"]` telemetry payload (<= 8 KiB)
 * attached to delegation results. Model never reads `_meta`; Claude Code mods
 * can consume it if plugin-meta forwarding is enabled, while falling back to
 * `agy_status({ detail: "live" })` + nonce-verified headers otherwise.
 */
export function buildDelegationPluginMeta(
  record: CompletedRunRecord,
  redactEnabled: boolean,
): Record<string, unknown> {
  const payload = redactEnabled ? redactDeep(record).value : record;
  return {
    "claude/plugins": {
      [SERVER_NAME]: { ...(payload as Record<string, unknown>), bridge: bridgeMeta() },
    },
  };
}

export function fanoutLegs(args: Record<string, unknown>): FanoutLeg[] {
  const tasks = Array.isArray(args.tasks) ? (args.tasks as string[]) : [];
  const models = Array.isArray(args.models) ? (args.models as string[]) : [];
  if (tasks.length) {
    return tasks.map((prompt, i) => ({ prompt, label: `task ${i + 1}` }));
  }
  if (models.length) return models.map((model) => ({ model, label: model }));
  if (typeof args.model === "string") return [{ model: args.model, label: args.model }];
  return COUNCIL_SLOTS.map((slot) => ({
    label: slot.label,
    selectors: slot.selectors,
    automatic: true,
  }));
}

export function renderLiveStatus(
  version: string,
  status: DelegatorStatus,
  activeRuns: LiveRunSnapshot[],
  nonce: string,
  extraLines: readonly string[] = [],
  login?: LoginStatus,
): string {
  const loginLine = loginStatusLine(login);
  const lines = [
    `server: ${SERVER_NAME} ${version} | agy ${status.agyVersion}`,
    ...extraLines,
    ...(status.drain?.draining
      ? [
          status.drain.safeToUpdate
            ? "drain mode: ON - SAFE TO UPDATE (0 in flight, 0 queued)"
            : `drain mode: ON - waiting for ${status.drain.inFlight} in flight, ${status.drain.queued} queued`,
          ...sessionDrainNote(status.drain),
        ]
      : []),
    ...(loginLine ? [loginLine] : []),
    `runs: ${status.inFlight} in flight, ${status.queued} queued | tokens: ${status.spent}${status.budget !== undefined ? `/${status.budget}` : ""} | warm: ${status.warm.resident}`,
  ];
  const now = Date.now();
  const queuedBlockers = new Map(
    status.activeRuns.queued
      .filter((q) => q.queueBlocker)
      .map((q) => [q.runId, formatQueueBlocker(q.queueBlocker!)]),
  );
  for (const run of activeRuns) {
    const timing =
      run.state === "queued"
        ? `queued ${Math.max(0, Math.round((now - run.startedAt) / 1000))}s`
        : `run ${Math.max(0, Math.round((now - (run.runningAt ?? run.startedAt)) / 1000))}s`;
    const blocker = run.state === "queued" ? queuedBlockers.get(run.runId) : undefined;
    const cache = run.usage?.cacheReadTokens
      ? ` · ${formatTokenCount(run.usage.cacheReadTokens)} cache`
      : "";
    lines.push(
      `  active: ${run.tool} [${run.model ?? "routing"} · ${run.state} · step ${run.stepIndex} · ${run.tokens} tok${cache} · ${timing}${blocker ? ` · ${blocker}` : ""}]${run.preview ? ` ${run.preview}` : ""}`,
    );
  }
  return `[${SERVER_NAME} ${nonce}] live status\n${lines.join("\n")}`;
}

const MAX_STRUCTURED_STATUS_BYTES = 48_000;
const MAX_STRUCTURED_MODELS = 40;

function jsonByteLength(payload: unknown): number {
  return Buffer.byteLength(JSON.stringify(payload), "utf8");
}

function trimModelList(
  models: NonNullable<AgyStatusStructured["models"]>,
  limit: number,
  prefId: string | undefined,
): NonNullable<AgyStatusStructured["models"]> {
  if (models.length <= limit) return models;
  if (limit <= 0) return [];
  const kept = models.slice(0, limit);
  if (prefId && !kept.some((m) => m.id === prefId)) {
    const prefModel = models.find((m) => m.id === prefId);
    if (prefModel) kept[kept.length - 1] = prefModel;
  }
  return kept;
}

/**
 * Bounds serialized `agy_status` `structuredContent` below host MCP text caps
 * (~64-100 KB) by UTF-8 byte length so clients that serialize `structuredContent`
 * into `content[0]` never truncate the JSON and break parsing.
 */
function capStatusStructured(payload: AgyStatusStructured): AgyStatusStructured {
  if (jsonByteLength(payload) <= MAX_STRUCTURED_STATUS_BYTES) return payload;
  const out: AgyStatusStructured = { ...payload };
  const prefId = out.preference?.model;
  if (Array.isArray(out.models) && out.models.length > MAX_STRUCTURED_MODELS) {
    out.models = trimModelList(out.models, MAX_STRUCTURED_MODELS, prefId);
  }
  if (jsonByteLength(out) <= MAX_STRUCTURED_STATUS_BYTES) return out;
  if (out.recentRuns.length > 0) {
    let recent = [...out.recentRuns];
    while (
      recent.length > 1 &&
      jsonByteLength({ ...out, recentRuns: recent }) > MAX_STRUCTURED_STATUS_BYTES
    ) {
      recent = recent.slice(0, Math.max(1, Math.floor(recent.length / 2)));
    }
    out.recentRuns = recent;
  }
  if (jsonByteLength(out) <= MAX_STRUCTURED_STATUS_BYTES) return out;
  if (Array.isArray(out.agents) && out.agents.length > 20) out.agents = out.agents.slice(0, 20);
  if (out.recentRuns.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    out.recentRuns = [];
  }
  if (jsonByteLength(out) <= MAX_STRUCTURED_STATUS_BYTES) return out;
  if (Array.isArray(out.agents) && out.agents.length > 0) out.agents = [];
  if (out.routes !== undefined && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    delete out.routes;
  }
  if (out.skillsLine !== undefined && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    delete out.skillsLine;
  }
  if (out.updateLine !== undefined && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    delete out.updateLine;
  }
  if (out.faults !== undefined && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    delete out.faults;
  }
  if (out.spend.byModel.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    let byModel = [...out.spend.byModel].sort((a, b) => b.totalTokens - a.totalTokens);
    while (byModel.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
      byModel = byModel.length === 1 ? [] : byModel.slice(0, Math.floor(byModel.length / 2));
      out.spend = { ...out.spend, byModel };
    }
  }
  if (out.warm.keys.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    out.warm = { ...out.warm, keys: [] };
  }
  if (out.cooldowns.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    out.cooldowns = [];
  }
  if (Array.isArray(out.models) && out.models.length > 1) {
    let limit = out.models.length;
    while (limit > 1 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
      limit = Math.max(1, Math.floor(limit / 2));
      out.models = trimModelList(out.models, limit, prefId);
    }
  }
  if (out.activeRuns.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    out.activeRuns = out.activeRuns.map((r) => ({ ...r, preview: "" }));
  }
  if (
    Array.isArray(out.models) &&
    out.models.length > 0 &&
    jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES
  ) {
    out.models = prefId
      ? out.models
          .filter((m) => m.id === prefId)
          .map((m) => ({ id: m.id, name: m.id, ...(m.effort ? { effort: m.effort } : {}) }))
      : [];
  }
  if (out.quota !== null && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    out.quota = null;
  }
  // The queue has no default depth, so the run list alone can pass the cap.
  // Keep running runs first and say how many were left out; `server.inFlight`
  // and `server.queued` still carry the totals.
  if (out.activeRuns.length > 0 && jsonByteLength(out) > MAX_STRUCTURED_STATUS_BYTES) {
    const ordered = [
      ...out.activeRuns.filter((r) => r.state === "running"),
      ...out.activeRuns.filter((r) => r.state !== "running"),
    ];
    let keep = ordered.length;
    const fits = (n: number) =>
      jsonByteLength({
        ...out,
        activeRuns: ordered.slice(0, n),
        activeRunsOmitted: ordered.length - n,
      }) <= MAX_STRUCTURED_STATUS_BYTES;
    while (keep > 0 && !fits(keep)) keep = Math.floor(keep / 2);
    out.activeRuns = ordered.slice(0, keep);
    out.activeRunsOmitted = ordered.length - keep;
  }
  return out;
}

export function buildStatusStructured(input: {
  detail: "live" | "full";
  version: string;
  protocolLabel: string;
  status: DelegatorStatus;
  activeRuns: LiveRunSnapshot[];
  recentRuns: CompletedRunRecord[];
  quota: AccountQuota | null;
  routes?: { tool: string; models: string[]; error?: string }[];
  models?: ModelInfo[] | null;
  modelsError?: string;
  login?: LoginStatus;
  faults?: FaultEntry[];
  agents?: string[];
  updateLine?: string;
  skillsLine?: string;
  daemon?: DaemonRuntimeSummary;
  now?: number;
}): AgyStatusStructured {
  return capStatusStructured({
    schemaVersion: 1,
    detail: input.detail,
    capturedAt: input.now ?? Date.now(),
    server: {
      name: SERVER_NAME,
      version: input.version,
      protocol: input.protocolLabel,
      agyVersion: input.status.agyVersion,
      upstreamAgyVersion: UPSTREAM_AGY_VERSION,
      missingFlags: input.status.missingFlags,
      features: ["client_ref", "run_title"],
    },
    preference: input.status.preference
      ? {
          model: input.status.preference.model,
          ...(input.status.preference.effort ? { effort: input.status.preference.effort } : {}),
          ...(input.status.preference.setAt ? { setAt: input.status.preference.setAt } : {}),
        }
      : null,
    askModel: input.status.askModel,
    concurrency: {
      inFlight: input.status.inFlight,
      queued: input.status.queued,
      depth: input.status.depth,
    },
    ...(input.status.upstream ? { upstream: { ...input.status.upstream } } : {}),
    ...(input.status.drain?.draining
      ? {
          drain: {
            draining: true,
            ...(input.status.drain.since !== undefined ? { since: input.status.drain.since } : {}),
            inFlight: input.status.drain.inFlight,
            queued: input.status.drain.queued,
            safeToUpdate: input.status.drain.safeToUpdate,
          },
        }
      : {}),
    ...(input.daemon
      ? {
          daemon: {
            mode: input.daemon.mode,
            pid: input.daemon.pid,
            bootId: input.daemon.bootId,
            clients: input.daemon.clients,
            idleSec: input.daemon.idleSec,
            startedAt: input.daemon.startedAt,
            ...(input.daemon.pendingRestart ? { pendingRestart: true } : {}),
          },
        }
      : {}),
    spend: {
      totalTokens: input.status.spent,
      budgetTokens: input.status.budget ?? null,
      byBridge: input.status.bridgeSpend.map((row) => ({ ...row })),
      ...(input.status.burnRate ? { burnRate: { ...input.status.burnRate } } : {}),
      byModel: input.status.usage.map((row) => ({
        model: row.model,
        runs: row.runs,
        unknownRuns: row.unknownRuns,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        thinkingTokens: row.thinkingTokens,
        cacheReadTokens: row.cacheReadTokens,
        totalTokens: row.totalTokens,
      })),
    },
    warm: {
      resident: input.status.warm.resident,
      keys: [...input.status.warm.keys],
    },
    readOnly: {
      policy: input.status.readOnly.policy,
      enforced: input.status.readOnly.enforced,
      ...(input.status.readOnly.mode ? { mode: input.status.readOnly.mode } : {}),
      ...(input.status.readOnly.reason ? { reason: input.status.readOnly.reason } : {}),
    },
    cooldowns: input.status.cooldowns.map((c) => ({
      model: c.model,
      secondsLeft: c.secondsLeft,
    })),
    activeRuns: input.activeRuns,
    recentRuns: input.recentRuns,
    quota: input.quota,
    ...(input.routes !== undefined ? { routes: input.routes } : {}),
    ...(input.models !== undefined
      ? {
          models: input.models
            ? input.models.map((m) => ({
                id: m.id,
                name: m.name,
                ...(m.effort ? { effort: m.effort } : {}),
              }))
            : null,
        }
      : {}),
    ...(input.modelsError ? { modelsError: input.modelsError } : {}),
    ...(input.login ? { login: input.login } : {}),
    ...(input.status.runStore && input.status.runStore.failedWrites > 0
      ? {
          runStore: {
            failedWrites: input.status.runStore.failedWrites,
            ...(input.status.runStore.lastError
              ? { lastError: input.status.runStore.lastError }
              : {}),
            ...(input.status.runStore.lastFailedAt !== undefined
              ? { lastFailedAt: input.status.runStore.lastFailedAt }
              : {}),
          },
        }
      : {}),
    ...(input.faults && input.faults.length > 0 ? { faults: input.faults } : {}),
    ...(input.agents !== undefined ? { agents: [...input.agents] } : {}),
    ...(input.updateLine ? { updateLine: input.updateLine } : {}),
    ...(input.skillsLine ? { skillsLine: input.skillsLine } : {}),
  });
}

export function buildSetModelStructured(pref: ModelPreference): SetModelStructured {
  return {
    schemaVersion: 1,
    model: pref.model,
    ...(pref.effort ? { effort: pref.effort } : {}),
    ...(pref.reviewerModel ? { reviewerModel: pref.reviewerModel } : {}),
    ...(pref.reviewerEffort ? { reviewerEffort: pref.reviewerEffort } : {}),
    ...(pref.toolEfforts ? { toolEfforts: { ...pref.toolEfforts } } : {}),
    ...(pref.setAt ? { setAt: pref.setAt } : {}),
  };
}

/** Handles `agy_status` for both zero-spawn `live` polling and full diagnostics probes. */
export async function handleStatusTool(input: {
  delegator: Delegator;
  detail: "live" | "full";
  forceRefresh: boolean;
  recentRunsLimit: number;
  nonce: string;
  version: string;
  protocolLabel: string;
  updateLine?: string;
  /** A different bridge version installed on disk (`AG-20`). */
  driftLine?: string;
  skillsLine?: string;
  faultLog?: FaultLog;
  daemon?: DaemonRuntimeSummary;
  client?: ClientSession;
}): Promise<CallToolResult> {
  const { delegator, detail, forceRefresh, recentRunsLimit, nonce, version, protocolLabel } = input;
  const observedAt = Date.now();
  const clientOpt = input.client ? { client: input.client } : {};
  const daemonLine = input.daemon
    ? `daemon: ${input.daemon.mode} pid ${input.daemon.pid} (${input.daemon.clients} client${input.daemon.clients === 1 ? "" : "s"}, idle ${input.daemon.idleSec}s${input.daemon.pendingRestart ? ", pending restart" : ""})`
    : undefined;
  const identityLines = [
    bridgeStatusLine(),
    ...(daemonLine ? [daemonLine] : []),
    ...(input.driftLine ? [input.driftLine] : []),
  ];
  const activeRuns = delegator.activeRuns();
  const recentRuns = delegator.recentRuns(recentRunsLimit);
  if (detail === "live") {
    const status = delegator.status({ includeRecent: false, ...clientOpt });
    const lastQuota = delegator.lastAccountQuota();
    const liveModelsErr = delegator.modelsLastError();
    const login = deriveLoginStatus({ status, modelsError: liveModelsErr, quota: lastQuota });
    const structured = buildStatusStructured({
      detail: "live",
      version,
      protocolLabel,
      status,
      activeRuns,
      recentRuns,
      quota: lastQuota,
      ...(liveModelsErr ? { modelsError: liveModelsErr.message } : {}),
      ...(login ? { login } : {}),
      now: observedAt,
      ...(input.daemon ? { daemon: input.daemon } : {}),
      ...(input.updateLine ? { updateLine: input.updateLine } : {}),
    });
    return {
      content: [
        {
          type: "text",
          text: renderLiveStatus(version, status, activeRuns, nonce, identityLines, login),
        },
      ],
      structuredContent: structured,
    };
  }
  if (forceRefresh) await delegator.maybeReprobeCapabilities(true);
  // Order matters: accountQuota(forceRefresh) invalidates the model registry
  // synchronously, so it starts before the one shared model-list read.
  const accountPromise = delegator.accountQuota(forceRefresh);
  const availableP = delegator.availableModels();
  const [available, account, agents, effective] = await Promise.all([
    availableP,
    accountPromise,
    delegator.availableAgents(forceRefresh),
    availableP.then((preloaded) => delegator.effectiveRoutes(preloaded)),
  ]);
  // Read status after accountQuota so reconciled cooldowns appear immediately.
  const fullStatus = delegator.status({ includeRecent: recentRunsLimit !== 0, ...clientOpt });
  const modelsErr = available === null ? delegator.modelsLastError() : undefined;
  if (modelsErr) {
    input.faultLog?.record({
      category: "model_list_error",
      component: "models",
      version,
      summary: modelsErr.message,
      ...(modelsErr.kind ? { code: modelsErr.kind } : {}),
    });
  }
  const login = deriveLoginStatus({
    status: fullStatus,
    models: available,
    modelsError: modelsErr,
    quota: account,
  });
  const delegatorFaults = delegator.recentFaults(10);
  const faults = delegatorFaults.length ? delegatorFaults : (input.faultLog?.recent(10) ?? []);
  const extraLines = [...identityLines, input.updateLine, input.skillsLine].filter(
    Boolean,
  ) as string[];
  const diag = {
    ...(modelsErr ? { modelsError: modelsErr.message } : {}),
    ...(login ? { login } : {}),
    ...(faults.length ? { faults } : {}),
  };
  const structured = buildStatusStructured({
    detail: "full",
    version,
    protocolLabel,
    status: fullStatus,
    activeRuns,
    recentRuns,
    quota: account,
    routes: effective,
    models: available,
    ...diag,
    agents,
    now: observedAt,
    ...(input.daemon ? { daemon: input.daemon } : {}),
    ...(input.updateLine ? { updateLine: input.updateLine } : {}),
    ...(input.skillsLine ? { skillsLine: input.skillsLine } : {}),
  });
  return {
    content: [
      {
        type: "text",
        text: renderStatus(
          fullStatus,
          available,
          nonce,
          version,
          protocolLabel,
          effective,
          account,
          agents,
          extraLines,
          diag,
        ),
      },
    ],
    structuredContent: structured,
  };
}
