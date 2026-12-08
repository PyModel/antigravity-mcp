import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { renderAccountQuota, type AccountQuota } from "./account-quota.js";
import { probeCapabilities, type Capabilities } from "./capabilities.js";
import { probeConfinement, unavailableConfinement, type Confinement } from "./confine.js";
import { loadConfig, timeoutFor, type Config } from "./config.js";
import { FileCooldownStore } from "./cooldown-store.js";
import { FilePreferenceStore } from "./preferences.js";
import {
  Delegator,
  ModelNotChosenError,
  NotRepeatedError,
  treeMovedWarning,
  type Delegation,
} from "./delegation.js";
import { redact, redactDeep } from "./egress.js";
import { AgyFailure, InvalidRequestError } from "./failure.js";
import { removeLogDir, sweepStaleLogs, truncate } from "./runner.js";
import { EFFORTS, ModelRegistry, listModels } from "./models.js";
import { CooldownRegistry, QuotaError } from "./quota.js";
import { COUNCIL_SLOTS, type FanoutLeg } from "./routing.js";
import { z } from "zod";
import { ROUTING_ARGS, TOOLS, type ToolDef } from "./tools.js";
import { SERVER_NAME, SERVER_TITLE } from "./identity.js";
import {
  defaultSkillTargets,
  formatSkillsStatusLine,
  inspectInstalledSkills,
} from "./skills-status.js";
import { UpdateMonitor, formatUpdateStatusLine } from "./update.js";
import { UPSTREAM_AGY_RELEASE_URL, UPSTREAM_AGY_VERSION } from "./upstream-agy.js";

export { SERVER_NAME, SERVER_TITLE } from "./identity.js";

const SET_MODEL_ARGS = z.object({
  model: z.string().min(1).optional(),
  effort: z.enum(EFFORTS).optional(),
});

/**
 * Read from package.json rather than restated here, so the handshake cannot
 * advertise a version the package does not have. `../package.json` resolves to
 * the package root from both `src/` and the bundled `dist/`, and npm always
 * ships package.json regardless of the `files` array.
 */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

/** Protocol revisions served over stdio via `serveStdio`. */
export const SUPPORTED_PROTOCOL_LABEL = "MCP 2026-07-28 (stateless + MRTR) & 2025-11-25";

/**
 * Static cache hints emitted on MCP 2026-07-28 responses (the SDK strips them
 * automatically on 2025-era connections). Tool definitions are immutable for
 * the lifetime of a server process.
 */
export const SERVER_CACHE_HINTS = {
  "tools/list": { ttlMs: 300_000, cacheScope: "public" as const },
  "server/discover": { ttlMs: 300_000, cacheScope: "public" as const },
};

export type ToolResponse = CallToolResult | InputRequiredResult;

interface LegacyHandlerExtra {
  signal?: AbortSignal;
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; message?: string };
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

function signalOf(ctx: HandlerContext | undefined): AbortSignal | undefined {
  return ctx?.mcpReq?.signal ?? ctx?.signal;
}

function progressTokenOf(ctx: HandlerContext | undefined): string | number | undefined {
  return ctx?.mcpReq?._meta?.progressToken ?? ctx?._meta?.progressToken;
}

function notifyProgressOf(
  ctx: HandlerContext | undefined,
):
  | ((params: {
      progressToken: string | number;
      progress: number;
      message?: string;
    }) => Promise<void>)
  | undefined {
  const notify = ctx?.mcpReq?.notify;
  if (notify) return (params) => notify({ method: "notifications/progress", params });
  const send = ctx?.sendNotification;
  if (send) return (params) => send({ method: "notifications/progress", params });
  return undefined;
}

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
        ? d.readOnly.mode === "strict"
          ? "read-only: enforced, writes blocked outside agy state/temp"
          : "read-only: enforced, workspace writes blocked"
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

function structuredOf(d: Delegation): Record<string, unknown> | undefined {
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

const DEFAULT_HEARTBEAT_MS = 15_000;

function progressReporter(
  ctx: HandlerContext | undefined,
  scrub: boolean,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
):
  | {
      onProgress: (p: { text: string; stepIndex: number; stepType: string }) => void;
      stop: () => void;
    }
  | undefined {
  const token = progressTokenOf(ctx);
  const send = notifyProgressOf(ctx);
  if (token === undefined || !send) return undefined;
  let last = 0;
  let lastSentAt = Date.now();
  let sequence = 0;
  const emit = (message: string) => {
    lastSentAt = Date.now();
    // A client that has gone away rejects this; that must not take the server down.
    send({
      progressToken: token,
      // Provider step indices restart on another leg and warm updates use
      // zero. MCP progress must increase for the whole request token.
      progress: ++sequence,
      // Redact a bounded tail before slicing: avoids O(N^2) scanning of huge streams
      // while still preventing raw secrets from reaching progress notifications.
      message: (scrub ? redact(message).text : message).slice(-200),
    }).catch(() => {});
  };
  // Keep progress-resetting hosts (e.g. Pi's 60s default tool timeout) alive while
  // agy is thinking, running a command, or waiting in the admission queue.
  const heartbeat =
    heartbeatMs > 0
      ? setInterval(() => {
          // Allow 10% timer jitter so a 1ms-early interval callback does not skip a full period.
          if (Date.now() - lastSentAt >= Math.floor(heartbeatMs * 0.9)) emit("agy running...");
        }, heartbeatMs)
      : undefined;
  heartbeat?.unref?.();
  return {
    onProgress: (p) => {
      // One notification per second is enough to keep a client from idling out.
      const now = Date.now();
      if (now - last < 1000) return;
      last = now;
      emit(`agy ${p.stepType}: ${p.text.slice(-1024)}`);
    },
    stop: () => {
      if (heartbeat) clearInterval(heartbeat);
    },
  };
}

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

function renderStatus(
  status: ReturnType<Delegator["status"]>,
  available: { id: string; name: string }[] | null,
  nonce: string,
  effective: Awaited<ReturnType<Delegator["effectiveRoutes"]>> = [],
  account?: AccountQuota,
  agents: string[] = [],
  extraLines: readonly string[] = [],
): string {
  const lines: string[] = [
    `server: ${SERVER_NAME} ${VERSION} (${SUPPORTED_PROTOCOL_LABEL})`,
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
        ? status.readOnly.mode === "strict"
          ? "enforced, writes blocked outside agy state/temp"
          : "enforced, workspace writes blocked"
        : status.readOnly.policy === "require" || status.readOnly.policy === "strict"
          ? `refused, they cannot be confined — ${status.readOnly.reason}`
          : `watched, not enforced — ${status.readOnly.reason}`
    } (AGY_READ_ONLY_ENFORCEMENT=${status.readOnly.policy})`,
  ];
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

/** Failure payloads obey the same scrub-before-cap order as successful answers. */
function failureText(text: string, cfg: Config): { text: string; from?: number } {
  return truncate(cfg.redact ? redact(text).text : text, cfg.maxOutputChars);
}

function fanoutLegs(args: Record<string, unknown>): FanoutLeg[] {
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

function renderFanout(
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

/** Key identifying the model-selection form inside MRTR `inputRequests` / `inputResponses`. */
export const MODEL_ELICIT_KEY = "model";

/**
 * Builds the 2026-07-28 multi-round-trip `input_required` elicitation prompt
 * for first-run model selection.
 *
 * On 2026-07-28 connections the client fulfils the form and retries the tool
 * call carrying `ctx.mcpReq.inputResponses`; on 2025-era connections the SDK's
 * legacy shim intercepts this return value, issues `elicitation/create` over
 * the live session, and re-enters the handler identically.
 */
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

/**
 * Consumes a retried MRTR elicitation response for model selection.
 * Returns `null` once the preference is saved, or an error string if the user
 * declined/cancelled or supplied no usable model.
 */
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
  // Accepting the proposed default uses the same setter as a bare set_model.
  await delegator.setPreference(model === defaultModel ? undefined : model, undefined);
  return { ok: true };
}

export interface ToolHandlerOptions {
  /** Whether the calling client declared form-elicitation support for this request. */
  canElicit?: (ctx?: HandlerContext) => boolean;
  updateMonitor?: UpdateMonitor;
  inspectSkills?: () => string | undefined;
  defaultCwd?: () => Promise<string>;
  heartbeatMs?: number;
}

export function createToolHandler(
  tool: ToolDef,
  cfg: Config,
  delegator: Delegator,
  options: ToolHandlerOptions = {},
): (args: Record<string, unknown>, ctx?: HandlerContext) => Promise<ToolResponse> {
  const timeoutSec = timeoutFor(cfg, tool.name);
  const canElicit = options.canElicit ?? (() => false);
  /**
   * `delegationFailed` is false for a call that was never delegated because the
   * call itself was unusable. Strict mode's "do not do this work yourself"
   * belongs to a failed delegation; on a bad path or argument it told the agent
   * to give up on work it only had to ask for correctly.
   */
  const failed = (text: string, delegationFailed = true): CallToolResult => ({
    content: [
      {
        type: "text",
        text:
          cfg.onFailure === "strict" && delegationFailed
            ? text +
              `\n\n[${SERVER_NAME} strict mode] Delegation failed. Do NOT perform this work yourself ` +
              "in the main context — report the failure to the user and let them decide how to proceed."
            : text,
      },
    ],
    isError: true,
  });

  const handle = async (
    args: Record<string, unknown>,
    ctx?: HandlerContext,
  ): Promise<ToolResponse> => {
    const nonce = makeNonce();

    const gated = async <T>(
      delegate: () => Promise<T>,
    ): Promise<{ kind: "done"; value: T } | { kind: "input"; result: InputRequiredResult }> => {
      // Process any retried MRTR elicitation response BEFORE attempting delegation so a
      // concurrent `set_model` save can neither bypass a user decline/cancel nor discard
      // their explicit selection.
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
        const [available, account, agents] = await Promise.all([
          delegator.availableModels(),
          delegator.accountQuota(),
          delegator.availableAgents(),
        ]);
        const extraLines: string[] = [];
        if (options.updateMonitor) {
          extraLines.push(formatUpdateStatusLine(options.updateMonitor.status));
        }
        const skillsLine = options.inspectSkills?.();
        if (skillsLine) extraLines.push(skillsLine);
        return {
          content: [
            {
              type: "text",
              text: renderStatus(
                delegator.status(),
                available,
                nonce,
                await delegator.effectiveRoutes(),
                account,
                agents,
                extraLines,
              ),
            },
          ],
        };
      }
      if (tool.kind === "configure") {
        const choice = SET_MODEL_ARGS.parse(args);
        const pref = await delegator.setPreference(choice.model, choice.effort);
        return {
          content: [
            {
              type: "text",
              text:
                `[${SERVER_NAME} ${nonce}] model set to ${pref.model}` +
                (pref.effort ? ` at ${pref.effort} effort` : "") +
                ". Saved for this machine; every tool routes to it first from now on.",
            },
          ],
        };
      }

      const routing = ROUTING_ARGS.parse(args);
      const progress = progressReporter(ctx, cfg.redact, options.heartbeatMs);
      const signal = signalOf(ctx);
      const cwd = routing.cwd ?? (options.defaultCwd ? await options.defaultCwd() : process.cwd());
      const base = {
        tool,
        args,
        cwd,
        ...(routing.dirs?.length ? { dirs: routing.dirs } : {}),
        ...(routing.session_id ? { conversationId: routing.session_id } : {}),
        ...(routing.model ? { model: routing.model } : {}),
        ...(routing.effort ? { effort: routing.effort } : {}),
        ...(routing.schema ? { jsonSchema: routing.schema } : {}),
        ...(routing.slash_commands !== undefined ? { slashCommands: routing.slash_commands } : {}),
        ...(routing.agent ? { agent: routing.agent } : {}),
        ...(routing.project ? { project: routing.project } : {}),
        ...(routing.remote_agent !== undefined ? { remoteAgent: routing.remote_agent } : {}),
        ...(routing.write !== undefined ? { write: routing.write } : {}),
        ...(routing.sandbox !== undefined ? { sandbox: routing.sandbox } : {}),
        timeoutSec,
        ...(signal ? { signal } : {}),
        ...(progress ? { onProgress: progress.onProgress } : {}),
      };

      try {
        if (tool.kind === "fanout") {
          // Also validate direct handler calls before any leg is prepared.
          tool.schema.parse(args);
          const modelsChosen = Array.isArray(args.models) && args.models.length > 0;
          const outcome = await gated(() =>
            delegator.runMany(base, fanoutLegs(args), { modelsChosen }),
          );
          if (outcome.kind === "input") return outcome.result;
          const results = outcome.value;
          const updateNotice = options.updateMonitor?.consumeHeaderNotice();
          const text = renderFanout(results, timeoutSec, nonce, cfg, updateNotice);
          // A leg that timed out answered with a fragment; if that is all there
          // is, the fan-out failed, just as a single timed-out delegation does.
          if (results.every((r) => r.error || r.delegation?.timedOut)) return failed(text);
          return { content: [{ type: "text", text }] };
        }

        const outcome = await gated(() => delegator.run(base));
        if (outcome.kind === "input") return outcome.result;
        const delegation = outcome.value;
        const structured = structuredOf(delegation);
        const updateNotice = options.updateMonitor?.consumeHeaderNotice();
        return {
          content: [
            { type: "text", text: renderDelegation(delegation, timeoutSec, nonce, updateNotice) },
          ],
          ...(structured ? { structuredContent: structured } : {}),
          isError: delegation.timedOut || undefined,
        };
      } finally {
        progress?.stop();
      }
    } catch (err) {
      // Error text is a return path like any other: AgyFailure carries agy's
      // stderr and the envelope's error string through verbatim.
      const msg = failureText((err as Error).message, cfg).text;
      const invalid = err instanceof InvalidRequestError || err instanceof z.ZodError;
      const cause = err instanceof NotRepeatedError ? err.cause : err;
      if (
        (cause instanceof AgyFailure || cause instanceof QuotaError) &&
        (cause.partialOutput || cause.conversationId)
      ) {
        const partial = failureText(cause.partialOutput ?? "", cfg);
        return {
          ...failed(
            `${msg}\n[${SERVER_NAME} ${nonce}] incomplete response${cause.conversationId ? ` | session: ${cause.conversationId}` : ""}` +
              `${cause.finishedReason ? ` | finished reason: ${cause.finishedReason}` : ""}\n` +
              `${partial.from !== undefined ? `[${SERVER_NAME} ${nonce}] partial output truncated from ${partial.from} chars\n` : ""}` +
              `[${SERVER_NAME} ${nonce}] --- untrusted partial output begins ---\n${partial.text}\n` +
              `[${SERVER_NAME} ${nonce}] --- untrusted partial output ends ---`,
            !invalid,
          ),
          structuredContent: {
            complete: false,
            ...(cause.conversationId ? { session_id: cause.conversationId } : {}),
            ...(cause.finishedReason ? { finished_reason: cause.finishedReason } : {}),
            ...(partial.from !== undefined ? { partial_truncated_from: partial.from } : {}),
            ...(cause.structuredOutput !== undefined
              ? { partial_result: cause.structuredOutput }
              : {}),
            ...(cause.usage ? { reported_usage: cause.usage } : {}),
            usage_known: cause.usageKnown !== false,
          },
        };
      }
      return failed(msg, !invalid);
    }
  };
  // One final egress boundary covers success metadata, denied actions, status,
  // single errors, partial council errors, and all structured results alike.
  return async (args, ctx) => {
    const response = await handle(args, ctx);
    // InputRequiredResult carries only server-authored schema & model list.
    if ("resultType" in response && response.resultType === "input_required") return response;
    return cfg.redact ? (redactDeep(response).value as CallToolResult) : response;
  };
}

export interface ServerRuntime {
  createMcpServer(era?: "modern" | "legacy"): McpServer;
  shutdown(): void;
  readonly updateMonitor: UpdateMonitor;
}

/**
 * Starts background environment probes immediately and returns a factory that
 * builds McpServer instances without delaying MCP discovery or `initialize`.
 */
export function createServerRuntime(
  env: Record<string, string | undefined> = process.env,
): ServerRuntime {
  const cfg = loadConfig(env);
  // Sweep stale logs asynchronously so scanning os.tmpdir() never blocks handshake.
  void Promise.resolve().then(() => sweepStaleLogs());

  let activeDelegator: Delegator | undefined;
  let stopped = false;

  const updateMonitor = new UpdateMonitor({
    currentVersion: VERSION,
    cooldownHours: cfg.updateCooldownHours,
    updateCheckMode: cfg.updateCheck,
    env,
  });

  const ready: Promise<Delegator> = Promise.all([
    probeCapabilities(cfg.agyPath),
    cfg.readOnlyEnforcement === "off"
      ? Promise.resolve(unavailableConfinement("AGY_READ_ONLY_ENFORCEMENT is off"))
      : probeConfinement(
          undefined,
          undefined,
          cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace",
        ),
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
    } else if (caps.missing.length) {
      console.error(
        `${SERVER_NAME}: agy ${caps.version} does not support ${caps.missing.join(", ")}; ` +
          `those features are disabled for this session.`,
      );
    }
    const delegator = makeDelegatorInstance(cfg, caps, confinement);
    activeDelegator = delegator;
    if (stopped) delegator.shutdown();
    return delegator;
  });

  const shutdown = () => {
    if (stopped) return;
    stopped = true;
    updateMonitor.stop();
    activeDelegator?.shutdown();
    removeLogDir();
  };
  installShutdown(shutdown);

  const inspectSkills = () =>
    formatSkillsStatusLine(inspectInstalledSkills(VERSION, defaultSkillTargets(env)), VERSION);

  return {
    shutdown,
    updateMonitor,
    createMcpServer: (era?: "modern" | "legacy") => {
      const server = createMcpServerWithTools(cfg, ready, { updateMonitor, inspectSkills });
      // Start the background npm check only after the client connects:
      // - 2025-11-25 legacy era: after `notifications/initialized` completes.
      // - 2026-07-28 modern era: lazily after `serveStdio` invokes the factory on
      //   the first client message (`server/discover` or request), never before.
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

/** The ways this process can end that the bridge needs to clean up for. */
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/**
 * Runs `stop` once, on every ordinary way this process ends.
 *
 * The subtlety is that *adding* a signal listener suppresses Node's default
 * termination, so a handler that only cleans up would leave the bridge running
 * after a Ctrl-C. Rather than calling `process.exit` — which a library has no
 * business doing to its host, and which would fire under a test runner or an
 * embedder — the handler removes itself and re-raises the signal, letting the
 * default disposition apply with the correct exit status.
 *
 * `stop` must be synchronous: the `exit` path cannot await.
 */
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
      proc.kill(proc.pid, sig);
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
  inspectSkills?: () => string | undefined;
}

function makeDelegatorInstance(
  cfg: Config,
  caps: Capabilities,
  confinement: Confinement,
): Delegator {
  return new Delegator(cfg, new ModelRegistry(() => listModels(cfg.agyPath)), caps, {
    confinement,
    cooldowns: new CooldownRegistry(new FileCooldownStore()),
    preferences: new FilePreferenceStore(),
  });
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
    { cacheHints: SERVER_CACHE_HINTS },
  );
  // Check per-request client capabilities across both eras: `_meta` envelope on
  // 2026-07-28, and `initialize`-declared capabilities on 2025-11-25.
  const canElicit = (ctx?: HandlerContext): boolean =>
    Boolean(clientCapabilitiesFor(server, ctx)?.elicitation?.form);
  const defaultCwd = makeDefaultCwdResolver(server);
  const handlerOpts: ToolHandlerOptions = {
    canElicit,
    updateMonitor: options.updateMonitor,
    inspectSkills: options.inspectSkills,
    defaultCwd,
  };
  for (const tool of TOOLS) {
    const meta = {
      description: tool.description,
      inputSchema: tool.schema,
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
  const delegator = makeDelegatorInstance(cfg, caps, confinement);
  const unregisterShutdown = installShutdown(() => {
    delegator.shutdown();
    removeLogDir();
  });
  const server = createMcpServerWithTools(cfg, delegator, options);
  // Tear down only this instance's delegator and signal hooks on close so
  // serveStdio probe discard never aborts a shared process-level updateMonitor.
  server.server.onclose = () => {
    unregisterShutdown();
    delegator.shutdown();
  };
  return server;
}
