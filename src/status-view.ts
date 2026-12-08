import { randomBytes } from "node:crypto";
import type { AccountQuota } from "./account-quota.js";
import type { DelegatorStatus } from "./delegation.js";
import { redactDeep } from "./egress.js";
import { SERVER_NAME } from "./identity.js";
import type {
  AgyStatusStructured,
  CompletedRunRecord,
  LiveRunSnapshot,
  SetModelStructured,
} from "./live-runs.js";
import type { ModelInfo } from "./models.js";
import type { ModelPreference } from "./preferences.js";
import { COUNCIL_SLOTS, type FanoutLeg } from "./routing.js";
import { UPSTREAM_AGY_VERSION } from "./upstream-agy.js";

export { failureText, renderDelegation, renderFanout, structuredOf } from "./render.js";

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
      [SERVER_NAME]: payload,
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
): string {
  const lines = [
    `server: ${SERVER_NAME} ${version} | agy ${status.agyVersion}`,
    `runs: ${status.inFlight} in flight, ${status.queued} queued | tokens: ${status.spent}${status.budget !== undefined ? `/${status.budget}` : ""} | warm: ${status.warm.resident}`,
  ];
  for (const run of activeRuns) {
    const elapsedSec = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
    lines.push(
      `  active: ${run.tool} [${run.model ?? "routing"} · ${run.state} · step ${run.stepIndex} · ${run.tokens} tok · ${elapsedSec}s]${run.preview ? ` ${run.preview}` : ""}`,
    );
  }
  return `[${SERVER_NAME} ${nonce}] live status\n${lines.join("\n")}`;
}

const MAX_STRUCTURED_STATUS_BYTES = 48_000;
const MAX_STRUCTURED_MODELS = 40;

/**
 * Bounds serialized `agy_status` `structuredContent` below host MCP text caps
 * (~64-100 KB) so clients that serialize `structuredContent` into `content[0]`
 * never truncate the JSON and break parsing.
 */
function capStatusStructured(payload: AgyStatusStructured): AgyStatusStructured {
  if (JSON.stringify(payload).length <= MAX_STRUCTURED_STATUS_BYTES) return payload;
  const out: AgyStatusStructured = { ...payload };
  if (Array.isArray(out.models) && out.models.length > MAX_STRUCTURED_MODELS) {
    const prefId = out.preference?.model;
    const kept = out.models.slice(0, MAX_STRUCTURED_MODELS);
    if (prefId && !kept.some((m) => m.id === prefId)) {
      const prefModel = out.models.find((m) => m.id === prefId);
      if (prefModel) kept[kept.length - 1] = prefModel;
    }
    out.models = kept;
  }
  if (JSON.stringify(out).length <= MAX_STRUCTURED_STATUS_BYTES) return out;
  if (out.recentRuns.length > 0) {
    let recent = [...out.recentRuns];
    while (
      recent.length > 1 &&
      JSON.stringify({ ...out, recentRuns: recent }).length > MAX_STRUCTURED_STATUS_BYTES
    ) {
      recent = recent.slice(0, Math.max(1, Math.floor(recent.length / 2)));
    }
    out.recentRuns = recent;
  }
  if (JSON.stringify(out).length <= MAX_STRUCTURED_STATUS_BYTES) return out;
  if (Array.isArray(out.agents) && out.agents.length > 20) out.agents = out.agents.slice(0, 20);
  if (out.recentRuns.length > 0 && JSON.stringify(out).length > MAX_STRUCTURED_STATUS_BYTES) {
    out.recentRuns = [];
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
  agents?: string[];
  updateLine?: string;
  skillsLine?: string;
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
    spend: {
      totalTokens: input.status.spent,
      budgetTokens: input.status.budget ?? null,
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
