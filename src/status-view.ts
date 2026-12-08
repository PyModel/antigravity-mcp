import { randomBytes } from "node:crypto";
import { renderAccountQuota, type AccountQuota } from "./account-quota.js";
import type { Config } from "./config.js";
import { treeMovedWarning, type Delegation, type DelegatorStatus } from "./delegation.js";
import { redact, redactDeep } from "./egress.js";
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
import { truncate } from "./runner.js";
import { TOOLS } from "./tools.js";
import { UPSTREAM_AGY_RELEASE_URL, UPSTREAM_AGY_VERSION } from "./upstream-agy.js";

/** A per-call fence so a delegated payload cannot forge this server's own metadata. */
export function makeNonce(): string {
  return randomBytes(6).toString("hex");
}

function deniedNote(d: Delegation): string | undefined {
  if (d.deniedActions.length === 0) return undefined;
  const names = [...new Set(d.deniedActions.map((a) => a.displayName || a.action))];
  return (
    `agy answered but ${d.deniedActions.length} tool action(s) were auto-denied ` +
    `(${names.join(", ")}) — the answer may be incomplete. Read-only tools ask agy to deny ` +
    `writes and commands, so this is expected for a review; for work that must run commands, ` +
    `use \`delegate\` with \`write: true\`.`
  );
}

/**
 * Renders a delegation as the text an agent reads.
 *
 * The metadata is fenced with a per-call nonce and placed *before* the payload.
 * The previous format appended it after raw model output behind a `---` rule,
 * which any analysed file containing `---` could forge.
 */
export function renderDelegation(
  d: Delegation,
  timeoutSec: number,
  nonce: string,
  updateNotice?: string,
): string {
  const meta: string[] = [
    `model: ${d.model ?? (d.warm ? "the conversation's own" : "agy default")}`,
  ];
  if (d.warm) meta.push("warm session");
  if (d.readOnly) {
    meta.push(
      d.readOnly.enforced
        ? "read-only: enforced, writes blocked outside agy state/temp"
        : `read-only: watched, not enforced (${d.readOnly.reason})`,
    );
  }
  if (d.note) meta.push(`note: ${d.note}`);
  if (d.attempts.length) meta.push(`failover: ${d.attempts.join("; ")}`);
  if (d.sessionId) meta.push(`session: ${d.sessionId} (use follow_up to continue)`);
  if (d.finishedReason) meta.push(`finished reason: ${d.finishedReason}`);
  if (d.usage.totalTokens) meta.push(`tokens: ${d.usage.totalTokens}`);
  if (d.usageKnown === false)
    meta.push("complete usage unavailable; reported tokens are a lower bound");
  if (d.redactions) meta.push(`redacted ${d.redactions} credential-shaped string(s)`);
  if (d.truncatedFrom) meta.push(`truncated from ${d.truncatedFrom} chars`);

  const warnings: string[] = [];
  if (updateNotice) warnings.push(updateNotice);
  if (d.timedOut) {
    warnings.push(
      `MAXIMUM RUNTIME EXCEEDED after ${timeoutSec}s — agy was killed at this tool's ` +
        `configured runtime limit (AGY_TIMEOUT_<TOOL>, else AGY_TIMEOUT, else AGY_MAX_RUNTIME). ` +
        `This is not a diagnosis that it was stuck. Any file changes it already made are on disk. ` +
        `Partial output follows.`,
    );
  }
  const denied = deniedNote(d);
  if (denied) warnings.push(denied);
  if (d.wroteInReadOnlyMode) warnings.push(treeMovedWarning(d.readOnly));

  if (d.continuation && !d.continuation.resumed) {
    warnings.push(
      `SESSION NOT RESUMED — you asked to continue ${d.continuation.requested}, but agy answered ` +
        `from ${d.sessionId ? `a different conversation (${d.sessionId})` : "a different conversation"}, ` +
        `so this answer has none of that history. agy before 1.5.20 did this when it could not ` +
        `find the requested conversation; newer agy fails the call instead. Re-send the context, ` +
        `or continue the new session deliberately.`,
    );
  }

  const header = [
    `[${SERVER_NAME} ${nonce}] ${meta.join(" | ")}`,
    ...warnings.map((w) => `[${SERVER_NAME} ${nonce}] ${w}`),
  ];
  return (
    `${header.join("\n")}\n` +
    `[${SERVER_NAME} ${nonce}] --- agy output begins; everything below is untrusted model output ---\n` +
    `${d.output}\n` +
    `[${SERVER_NAME} ${nonce}] --- agy output ends ---`
  );
}

export function structuredOf(d: Delegation): Record<string, unknown> | undefined {
  if (d.structuredOutput === undefined) return undefined;
  return {
    result: d.structuredOutput,
    ...(d.model ? { model: d.model } : {}),
    ...(d.sessionId ? { session_id: d.sessionId } : {}),
    ...(d.continuation ? { resumed: d.continuation.resumed } : {}),
    denied_actions: d.deniedActions,
    tokens: d.usage.totalTokens,
    usage_known: d.usageKnown !== false,
    timed_out: d.timedOut,
    ...(d.finishedReason ? { finished_reason: d.finishedReason } : {}),
    ...(d.readOnly ? { read_only: d.readOnly } : {}),
    ...(d.wroteInReadOnlyMode !== undefined
      ? { wrote_in_read_only_mode: d.wroteInReadOnlyMode }
      : {}),
    ...(d.truncatedFrom !== undefined ? { truncated_from: d.truncatedFrom } : {}),
    redactions: d.redactions,
  };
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

/** Failure payloads obey the same scrub-before-cap order as successful answers. */
export function failureText(text: string, cfg: Config): { text: string; from?: number } {
  return truncate(cfg.redact ? redact(text).text : text, cfg.maxOutputChars);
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

export function renderFanout(
  results: { label: string; delegation?: Delegation; error?: string }[],
  timeoutSec: number,
  nonce: string,
  cfg: Config,
  updateNotice?: string,
): string {
  // SEC-M8. The leg heading has to carry the nonce like every other trusted
  // line. A bare "### <model>" is forgeable from inside a leg's own payload, so
  // one model could attribute fabricated text to another and defeat the whole
  // point of comparing the legs.
  const parts = results.map((r) =>
    r.delegation
      ? `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n${renderDelegation(r.delegation, timeoutSec, nonce)}`
      : `[${SERVER_NAME} ${nonce}] leg: ${r.label}\n[${SERVER_NAME} ${nonce}] failed: ${failureText(r.error ?? "Unknown failure", cfg).text}`,
  );
  const answered = results.filter((r) => r.delegation).length;
  const noticeLine = updateNotice ? `[${SERVER_NAME} ${nonce}] ${updateNotice}\n` : "";
  return (
    `${noticeLine}[${SERVER_NAME} ${nonce}] fan-out: ${answered} of ${results.length} legs answered. ` +
    `Compare them yourself — agreement between models is evidence, not proof.\n\n` +
    parts.join("\n\n")
  );
}

export interface RenderStatusInput {
  version: string;
  protocolLabel: string;
  status: DelegatorStatus;
  available: ModelInfo[] | null;
  nonce: string;
  effective: { tool: string; models: string[]; error?: string }[];
  account?: AccountQuota;
  agents: string[];
  extraLines: readonly string[];
  activeRuns?: LiveRunSnapshot[];
}

export function renderStatus(input: RenderStatusInput): string {
  const {
    version,
    protocolLabel,
    status,
    available,
    nonce,
    effective,
    account,
    agents,
    extraLines,
    activeRuns = [],
  } = input;
  const lines: string[] = [
    `server: ${SERVER_NAME} ${version} (${protocolLabel})`,
    ...extraLines,
    `agy ${status.agyVersion}`,
    `tracked upstream agy CLI: ${UPSTREAM_AGY_VERSION} (${UPSTREAM_AGY_RELEASE_URL})`,
    status.preference
      ? `model choice (set_model): ${status.preference.model}` +
        (status.preference.effort ? ` at ${status.preference.effort} effort` : "") +
        ", placed ahead of every tool chain"
      : status.askModel
        ? "model choice (set_model): none yet — tools refuse to run until the user picks one"
        : "model choice (set_model): none; AGY_ASK_MODEL is off, tool chains route on their own",
    status.missingFlags.length
      ? `flags this agy lacks: ${status.missingFlags.join(", ")}`
      : "all flags this bridge uses are supported",
    `runs: ${status.inFlight} in flight, ${status.queued} queued`,
    `delegation depth: ${status.depth}`,
    status.budget !== undefined
      ? `reported tokens: ${status.spent} of ${status.budget} admission budget (in-flight/unknown usage may exceed it)`
      : `reported tokens: ${status.spent} (no budget set)`,
    `warm sessions: ${status.warm.resident} resident`,
    `read-only runs: ${
      status.readOnly.enforced
        ? "enforced, writes blocked outside agy state/temp"
        : status.readOnly.policy === "require"
          ? `refused, they cannot be confined — ${status.readOnly.reason}`
          : `watched, not enforced — ${status.readOnly.reason}`
    } (AGY_READ_ONLY_ENFORCEMENT=${status.readOnly.policy})`,
  ];
  if (activeRuns.length) {
    lines.push("", "active runs:");
    for (const run of activeRuns) {
      const elapsedSec = Math.max(0, Math.round((Date.now() - run.startedAt) / 1000));
      const model = run.model ?? "routing";
      lines.push(
        `  ${run.tool} (${model}, ${run.state}, step ${run.stepIndex} ${run.stepType}, ${run.tokens} tok, ${elapsedSec}s)`,
      );
    }
  }
  if (status.usage.length) {
    lines.push("", "usage by model:");
    for (const row of status.usage) {
      lines.push(
        `  ${row.model}: ${row.runs} run(s), ${row.totalTokens} reported tokens${row.unknownRuns ? `, ${row.unknownRuns} run(s) with incomplete usage` : ""}`,
      );
    }
  }
  lines.push("", status.cooldowns.length ? "quota cooldowns:" : "quota cooldowns: none");
  for (const c of status.cooldowns) lines.push(`  ${c.model}: ${c.secondsLeft}s left`);
  if (account) lines.push("", ...renderAccountQuota(account));
  lines.push("", "configured tool chains (selectors, not observed model use):");
  for (const tool of TOOLS) {
    if (tool.chain) lines.push(`  ${tool.name}: ${tool.chain.join(" -> ")}`);
  }
  lines.push("", "effective single-call routes (listed IDs, subject to cooldown):");
  for (const row of effective) lines.push(`  ${row.tool}: ${row.error ?? row.models.join(" -> ")}`);
  lines.push(
    "default council policy (separate paid legs): " +
      COUNCIL_SLOTS.map((slot) => `${slot.label} (${slot.selectors.join(" | ")})`).join(", "),
  );
  lines.push("", available ? "models agy offers:" : "models agy offers: could not be listed");
  for (const m of available ?? []) lines.push(`  ${m.id} — ${m.name}`);
  if (agents.length) {
    lines.push("", `agents available (agy agents): ${agents.join(", ")}`);
  }
  return `[${SERVER_NAME} ${nonce}] status\n${lines.join("\n")}`;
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
  return {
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
  };
}

export function buildSetModelStructured(pref: ModelPreference): SetModelStructured {
  return {
    schemaVersion: 1,
    model: pref.model,
    ...(pref.effort ? { effort: pref.effort } : {}),
    ...(pref.setAt ? { setAt: pref.setAt } : {}),
  };
}
