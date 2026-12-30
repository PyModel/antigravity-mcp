import { realpathSync, statSync } from "node:fs";
import { isAbsolute, parse } from "node:path";
import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { inputRequired, inputResponse, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { assertWithinRoots, redact } from "../egress.js";
import { signalOf } from "../progress.js";
import { registerCommit } from "./commit.js";
import { registerLocal } from "./local.js";
import { registerForge } from "./forge.js";
import { registerServices } from "./services.js";
import { objectives, question, answer, type Goal } from "./panel.js";

export function trustedWorkspace(path: string, roots: string[]) {
  if (!isAbsolute(path)) throw new Error("Absolute directory required.");
  const root = realpathSync(path);
  assertWithinRoots([root], roots);
  if (root === parse(root).root || !statSync(root).isDirectory())
    throw new Error("Invalid workspace.");
  return root;
}

interface Definition {
  name: string;
  label: string;
  description: string;
  parameters: object;
  execute(
    id: string,
    args: { action: string },
    signal: AbortSignal | undefined,
    update: undefined,
    ctx: {
      cwd: string;
      hasUI: boolean;
      ui: { confirm(title: string, message: string): Promise<boolean> };
    },
  ): Promise<{ content: { type: "text"; text: string }[] }>;
}

class NeedsApproval {
  constructor(
    readonly key: string,
    readonly message: string,
  ) {}
}

function failure(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

// This is only installed by the workspace subcommand. Never share a project root,
// service credentials or an interactive approval between daemon connections.
export function workspaceTools(cwd: string) {
  const tools: Definition[] = [];
  function registerTool(tool: Definition) {
    tools.push(tool);
  }
  configureTools(registerTool);
  return (server: McpServer, era: "modern" | "legacy") => {
    for (const tool of tools) install(server, cwd, era, tool);
    if (process.env.PI_OFFLINE !== "1") registerConsultation(server, era);
  };
}

function install(server: McpServer, cwd: string, era: "modern" | "legacy", tool: Definition) {
  const schema = z.fromJSONSchema(tool.parameters as Parameters<typeof z.fromJSONSchema>[0]);
  // Hints describe the most powerful action in each family. Approval stays in the handler.
  const readOnly = tool.name === "project_history" || tool.name === "project_symbols";
  const remote = tool.name === "project_forge" || tool.name.startsWith("agy_");
  // Replacing a note shows both 8,192-character drafts, JSON escaping and both file lists.
  const previewLimit = tool.name === "project_notes" ? 64 * 1024 : 16000;
  server.registerTool(
    tool.name,
    {
      title: tool.label,
      annotations: {
        readOnlyHint: readOnly || tool.name === "agy_search",
        destructiveHint: !readOnly && tool.name !== "agy_search" && tool.name !== "project_commit",
        idempotentHint: readOnly,
        openWorldHint: remote || tool.name === "project_commit",
      },
      description: tool.description,
      inputSchema: schema,
    },
    async (args, ctx) => {
      const signal = signalOf(ctx);
      try {
        if (trustedWorkspace(cwd, [cwd]) !== cwd) return failure("Workspace moved.");
      } catch {
        return failure("Workspace unavailable.");
      }
      const confirm = async (title: string, preview: string) => {
        const message = stripVTControlCharacters(title + "\n" + preview);
        if (message.length > previewLimit)
          throw new Error("Approval preview is too large. Reduce the change and try again.");
        if (redact(message).count)
          throw new Error("Cannot display this request safely for review.");
        // Match approval to the exact preview even when the client changes arguments on retry.
        const key = createHash("sha256")
          .update(JSON.stringify([cwd, tool.name, args, message]))
          .digest("hex");
        if (era === "modern") {
          const reply = inputResponse(ctx.mcpReq.inputResponses, key);
          if (reply.kind === "missing") throw new NeedsApproval(key, message);
          return (
            reply.kind === "elicit" && reply.action === "accept" && reply.content?.approve === true
          );
        }
        const reply = await server.server.elicitInput(
          { mode: "form", message, requestedSchema: approval },
          { signal },
        );
        return reply.action === "accept" && reply.content?.approve === true;
      };
      try {
        const result = await tool.execute(
          tool.name,
          args as { action: string },
          signal,
          undefined,
          {
            cwd,
            hasUI:
              era === "modern" || Boolean(server.server.getClientCapabilities()?.elicitation?.form),
            ui: { confirm },
          },
        );
        return { content: result.content };
      } catch (error) {
        if (error instanceof NeedsApproval)
          return inputRequired({
            inputRequests: {
              [error.key]: inputRequired.elicit({
                mode: "form",
                message: error.message,
                requestedSchema: approval,
              }),
            },
          });
        return failure(
          error instanceof Error && error.constructor === Error && !("code" in error)
            ? redact(error.message).text.slice(0, 512)
            : "Workspace operation failed or cancelled.",
        );
      }
    },
  );
}

function configureTools(registerTool: (tool: Definition) => void) {
  registerLocal({ registerTool });
  registerCommit({
    registerTool(tool) {
      registerTool({
        ...tool,
        async execute(id, args, signal, update, ctx) {
          return tool.execute(
            id,
            args as unknown as { subject: string; body?: string },
            signal,
            update,
            {
              ...ctx,
              isProjectTrusted: () => trustedWorkspace(ctx.cwd, [ctx.cwd]) === ctx.cwd,
              ui: { ...ctx.ui, editor: async (_, draft) => draft },
            },
          );
        },
      });
    },
  });
  registerServices({ registerTool });
  registerForge({ registerTool });
  // The dedicated stdio process must not pass service credentials to Git hooks or agy.
  for (const key of [
    "AGY_PI_REPO_TOKEN",
    "AGY_PI_TASKS_TOKEN",
    "AGY_PI_CHAT_TOKEN",
    "AGY_PI_SUPPORT_TOKEN",
    "AGY_PI_SEARCH_TOKEN",
  ])
    delete process.env[key];
}

const approval = {
  type: "object" as const,
  properties: {
    approve: { type: "boolean" as const, title: "Approve this action?", default: false },
  },
  required: ["approve"],
};

const modelHint = z.string().regex(/^[\w./:@-]{1,128}$/);

function registerConsultation(server: McpServer, era: "legacy" | "modern") {
  server.registerTool(
    "model_consult",
    {
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
      description:
        "Ask the client's sampling model for a fresh, tool-free opinion on supplied text. Send only material approved for sharing. Use models to collect up to four independent opinions. Model selection is a hint.",
      inputSchema: z.object({
        objective: z.enum(objectives),
        text: z.string().trim().min(1).max(32000),
        model: modelHint.optional(),
        models: z.array(modelHint).min(1).max(4).optional(),
      }),
    },
    async ({ objective, text, model, models }, ctx) => {
      try {
        if (models && (model || new Set(models).size !== models.length))
          return failure("Supply one model or a list of distinct model hints.");
        const prompt = question(objective as Goal, text);
        const requests = (models ?? [model]).map((name) => {
          const params = {
            messages: [{ role: "user" as const, content: { type: "text" as const, text: prompt } }],
            ...(name ? { modelPreferences: { hints: [{ name }] } } : {}),
            includeContext: "none" as const,
            maxTokens: 2048,
          };
          const key = createHash("sha256").update(JSON.stringify(params)).digest("hex");
          return { key, params, reply: inputResponse(ctx.mcpReq.inputResponses, key) };
        });
        if (era === "modern" && requests.every((r) => r.reply.kind === "missing"))
          return inputRequired({
            inputRequests: Object.fromEntries(
              requests.map(({ key, params }) => [key, inputRequired.createMessage(params)]),
            ),
          });
        const signal = signalOf(ctx);
        const replies = await Promise.all(
          requests.map(async ({ params, reply }) => {
            try {
              const result =
                era === "legacy"
                  ? await server.server.createMessage(params, { signal, timeout: 120000 })
                  : reply.kind === "sampling"
                    ? reply.result
                    : undefined;
              if (
                !result ||
                result.role !== "assistant" ||
                Array.isArray(result.content) ||
                result.content.type !== "text"
              )
                return null;
              return { model: answer(result.model), text: answer(result.content.text) };
            } catch {
              return null;
            }
          }),
        );
        signal?.throwIfAborted();
        if (replies.every((r) => !r))
          return failure("Expected a text response. Check client sampling.");
        return {
          content: [{ type: "text", text: models ? JSON.stringify(replies) : replies[0]!.text }],
        };
      } catch {
        return failure("Check the text for secrets and enable sampling in your client.");
      }
    },
  );
}
