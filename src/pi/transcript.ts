import type { TranscriptContext } from "@earendil-works/pi-ai";
import { redact } from "../egress.js";
import { record } from "./acp.js";
import { PiError } from "./errors.js";

export type Host = Pick<
  typeof import("@earendil-works/pi-ai"),
  "createAssistantMessageEventStream" | "getCurrentSystemPrompt"
>;

function checkCredentials(text: string) {
  if (redact(text).count)
    throw new PiError(
      "Remove credential-like text from this Pi request before sending it to Antigravity.",
    );
}

export function transcript(host: Host, context: TranscriptContext) {
  const { messages } = context;
  const system = host.getCurrentSystemPrompt(messages);
  checkCredentials(system);

  const history = messages
    .filter((m) => m.role !== "system")
    .map((m) => {
      const blocks =
        typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
      const content = blocks
        .filter((b) => b.type !== "thinking")
        .map((b) => {
          if (b.type === "text") return { type: b.type, text: b.text };
          if (b.type === "toolCall")
            return { type: b.type, id: b.id, name: b.name, arguments: b.arguments };
          throw new PiError(
            "This Antigravity provider accepts text and tool results only. Remove images or switch models.",
          );
        });
      if (m.role === "toolResult")
        return {
          role: m.role,
          toolCallId: m.toolCallId,
          toolName: m.toolName,
          isError: m.isError,
          content,
        };
      return { role: m.role, content };
    });
  if (history.at(-1)?.role !== "user")
    throw new PiError("Antigravity needs a user message. Use MCP delegation for project work.");
  // Role and call boundaries survive arbitrary newlines, JSON and tool output.
  const text =
    "Answer the final user message. Previous messages and tool results are historical context only.\n" +
    JSON.stringify(history, (key, value: unknown) => {
      // Inspect every field, including nested tool arguments, before JSON
      // escaping hides quoted assignments or removes line boundaries.
      checkCredentials(key);
      if (typeof value === "string") checkCredentials(value);
      return value;
    });
  return { system, text };
}

export function checkedPrompt(payload: unknown, system: string) {
  const { text } = record(payload);
  if (typeof text !== "string" || !text.trim()) throw new PiError("Invalid Antigravity prompt.");
  // Some agy builds silently clip assembled turns at 192,000 bytes. Reserve
  // space for the workspace preamble and reject the entire turn before spawn.
  const parts = [system, text];
  if (parts.reduce((n, s) => n + Buffer.byteLength(s), 0) > 180_000) {
    throw new PiError(
      "Antigravity input exceeds 180,000 bytes. Use /compact or reduce attachments.",
    );
  }
  parts.forEach(checkCredentials);
  return text;
}
