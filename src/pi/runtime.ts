import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  Provider,
  StreamOptions,
  SimpleStreamOptions,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { redact } from "../egress.js";
import { checkShutdown } from "./shutdown.js";
import { loginHome } from "./workspace.js";
import { withSession, record } from "./acp.js";
import { catalog, select } from "./catalog.js";
import { PiError, PiCleanupError, recoveryMessage, type CleanupIssue } from "./errors.js";
import { checkedPrompt, transcript, type Host } from "./transcript.js";

export { recoveryMessage, redact };
export { assertWithinRoots } from "../egress.js";
export { parseRoots } from "../config.js";
export { registerCommit } from "./commit.js";
export { registerLocal } from "./local.js";
export { registerForge } from "./forge.js";
export { registerServices } from "./services.js";
export { panel, question, objectives } from "./panel.js";
export { withSignIn } from "./login.js";

const label = "Antigravity";
const id = "antigravity";

function deadline(parent: AbortSignal | undefined, timeout: number) {
  const timer = AbortSignal.timeout(timeout);
  return parent ? AbortSignal.any([timer, parent]) : timer;
}

function diagnostic(error: unknown, signal: AbortSignal) {
  if (error instanceof PiCleanupError) return error.message;
  // Pi classifies "timed out" as safe to replay. A sent turn can already
  // have used quota, even if the caller never received a terminal response.
  if (signal.aborted) return "Antigravity reached the request deadline or was cancelled.";
  return error instanceof PiError
    ? error.message
    : "Antigravity failed. Check agy acp, the dedicated login and the Pi provider configuration.";
}

/** Roam may publish these fixed recovery instructions, but no other CLI or system errors. */
export function cleanupWarning(error: unknown, previous: readonly CleanupIssue[] = []) {
  if (!(error instanceof PiCleanupError)) return undefined;
  const issues = [...new Set([...previous, ...error.issues])];
  return { issues, message: recoveryMessage(issues) };
}

/** Check the shared login without starting an ACP process or modifying the profile. */
export function shutdownWarning(previous: readonly CleanupIssue[] = []) {
  try {
    checkShutdown(loginHome(process.env));
  } catch (error) {
    return (
      cleanupWarning(error, previous) ??
      cleanupWarning(new PiCleanupError(["inspection"]), previous)
    );
  }
}

export async function discoverModels(parent?: AbortSignal): Promise<Model<Api>[]> {
  const signal = deadline(parent, 15_000);
  try {
    return await withSession("", signal, async ({ inventory }) => {
      const rows = catalog(inventory);
      if (!rows.length)
        throw new PiError(
          "Antigravity returned no supported models. Check the dedicated agy login.",
        );
      return rows;
    });
  } catch (error) {
    if (error instanceof PiCleanupError) throw error;
    throw new PiError(diagnostic(error, signal));
  }
}

function usage(raw?: unknown): Usage {
  const source = raw == null ? {} : record(raw);
  const count = (key: string) => {
    const n = source[key];
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  const cacheRead = count("cachedReadTokens");
  const cacheWrite = count("cachedWriteTokens");
  const totalTokens = count("totalTokens");
  const reasoning = count("thoughtTokens");
  let input = count("inputTokens");
  let output = count("outputTokens");
  // Some ACP versions count cache in input and omit reasoning from output.
  // Adjust only if the total identifies that convention unambiguously.
  const cache = cacheRead + cacheWrite;
  if (totalTokens === input + output + reasoning && cache !== reasoning && input >= cache) {
    input -= cache;
    output += reasoning;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    ...(reasoning <= output && source.thoughtTokens !== undefined ? { reasoning } : {}),
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

interface Completion {
  text: string;
  reason: "stop" | "length";
  usage: Usage;
}

// Pi extensions can provide an asynchronous hook that has no signal of its
// own. A late hook resolution must never start an abandoned request.
async function interruptible(signal: AbortSignal, invoke: () => unknown) {
  signal.throwIfAborted();
  let abort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([cancelled, invoke()]);
  } finally {
    signal.removeEventListener("abort", abort!);
  }
}

// agy can send a warning as its entire end_turn with no generated tokens.
// Match complete diagnostic frames only. A quoted warning is valid output.
function checkNotices(text: string, raw: unknown) {
  const counts = raw == null ? {} : record(raw);
  if (
    counts.outputTokens ||
    counts.thoughtTokens ||
    !text.startsWith("\n⚠ ") ||
    !text.endsWith("\n")
  )
    return;
  const notices = text.trim().split(/\n+/);
  const quota =
    /^⚠ (?:Individual quota reached\. Please upgrade your subscription to increase your limits\.|You have exhausted your quota on this model\.|Your AI credits balance is too low to continue\.|Your organization's prepaid balance is insufficient\. Contact your administrator to add funds\.)(?: Resets in [0-9.dhms]+\.)?$/;
  const capacity =
    /^⚠ (?:API error \(attempt [1-9]\d*\): UNAVAILABLE \(code 503\): No capacity available for model [\w.-]+ on the server|NOT_FOUND \(code 404\): Requested entity was not found\.)$/;
  if (!notices.every((line) => quota.test(line) || capacity.test(line))) return;
  if (notices.some((line) => quota.test(line)))
    throw new PiError("Antigravity reported exhausted quota. Check the account before retrying.");
  throw new PiError("Antigravity could not serve this model. Refresh the available models.");
}

async function complete(
  host: Host,
  model: Model<Api>,
  context: TranscriptContext,
  options: SimpleStreamOptions,
  signal: AbortSignal,
): Promise<Completion> {
  signal.throwIfAborted();
  if (options.deferred) throw new PiError("Antigravity does not support deferred requests.");
  const request = transcript(host, context);
  const payload = { text: request.text };
  const override = options.onPayload
    ? await interruptible(signal, () => options.onPayload!(payload, model))
    : undefined;
  const { system } = request;
  const prompt = checkedPrompt(override === undefined ? payload : override, system);
  return withSession(system, signal, async (session) => {
    await select(session.inventory, model.id, options.reasoning, session.set);
    const chunks: string[] = [];
    const result = await session.prompt(prompt, {
      update(update) {
        if (update.sessionUpdate === "agent_message_chunk") {
          const content = record(update.content);
          if (content.type !== "text" || typeof content.text !== "string")
            throw new PiError("Unsupported Antigravity response content.");
          chunks.push(content.text);
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          throw new PiError("Tool use requires a separate MCP delegation.");
        }
      },
    });
    // A secret can straddle ACP frames. Never publish a prefix before both
    // the terminal state and redaction of the complete response are known.
    const text = redact(chunks.join("")).text;
    checkNotices(text, result.usage);
    const limited = result.stopReason === "max_tokens" || result.stopReason === "max_output_tokens";
    if (result.stopReason !== "end_turn" && !limited)
      throw new PiError("Antigravity did not finish the turn.");
    if (!text.trim()) throw new PiError("Antigravity completed without assistant text.");
    return {
      text,
      reason: limited ? "length" : "stop",
      usage: usage(result.usage),
    };
  });
}

function emit(stream: AssistantMessageEventStream, partial: AssistantMessage, result: Completion) {
  const { text, reason } = result;
  stream.push({ type: "start", partial });
  partial.usage = result.usage;
  if (!result.usage.totalTokens)
    partial.diagnostics = [{ type: "antigravity_usage_unavailable", timestamp: Date.now() }];
  if (text) {
    const block = { type: "text" as const, text: "" };
    partial.content.push(block);
    stream.push({ type: "text_start", contentIndex: 0, partial });
    block.text = text;
    stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial });
    stream.push({ type: "text_end", contentIndex: 0, content: text, partial });
  }
  partial.stopReason = reason;
  stream.push({ type: "done", reason, message: partial });
}

export function createProvider(host: Host, initial: Model<Api>[] = []): Provider {
  let rows = initial;
  const stream = (model: Model<Api>, context: TranscriptContext, options: StreamOptions = {}) => {
    const events = host.createAssistantMessageEventStream();
    const partial: AssistantMessage = {
      role: "assistant",
      api: model.api,
      model: model.id,
      provider: model.provider,
      content: [],
      timestamp: Date.now(),
      stopReason: "pending",
      usage: usage(),
    };
    const timeout = options.timeoutMs;
    const signal = deadline(
      options.signal,
      timeout && Number.isSafeInteger(timeout) && timeout > 0
        ? Math.min(timeout, 600_000)
        : 600_000,
    );
    async function generate() {
      try {
        const result = await complete(host, model, context, options, signal);
        signal.throwIfAborted();
        emit(events, partial, result);
      } catch (error) {
        partial.stopReason = options.signal?.aborted ? "aborted" : "error";
        partial.errorMessage = diagnostic(error, signal);
        events.push({ type: "error", reason: partial.stopReason, error: partial });
      } finally {
        events.end();
      }
    }
    void generate();
    return events;
  };
  return {
    id,
    name: label,
    chatApis: [id],
    auth: {
      apiKey: {
        name: "Local Antigravity CLI",
        resolve: async () => ({ auth: {}, source: "Local Antigravity CLI" }),
      },
    },
    getModels: () => rows,
    async refreshModels(ctx) {
      // Pi refreshes every registered provider in the background on startup.
      if (!ctx.allowNetwork || !ctx.force || process.env.PI_OFFLINE === "1") return;
      const next = await discoverModels(ctx.signal);
      ctx.signal.throwIfAborted();
      await ctx.publish({
        update: () => {
          rows = next;
        },
      });
    },
    stream,
    streamSimple: stream,
  };
}
