import * as ai from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { checkedPrompt, transcript } from "../src/pi/transcript.js";

describe("Pi transcript validation", () => {
  it("rejects an image in a historical tool result even when the final user message is text", () => {
    const context = ai.normalizeContext({
      messages: [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "render",
          isError: false,
          timestamp: 1,
          content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
        },
        { role: "user", content: "What did the tool find?", timestamp: 2 },
      ],
    });
    expect(() => transcript(ai, context)).toThrow(/Remove images/);
  });

  it("does not turn a trailing tool result into a new user request", () => {
    const context = ai.normalizeContext({
      messages: [
        { role: "user", content: "Check the result", timestamp: 1 },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "read",
          isError: false,
          timestamp: 2,
          content: [{ type: "text", text: "tool output" }],
        },
      ],
    });
    expect(() => transcript(ai, context)).toThrow(/needs a user message/);
  });
});

describe("Pi prompt validation after a payload hook", () => {
  it("accepts exactly 180,000 UTF-8 bytes across the system text and payload", () => {
    const system = "é";
    const text = "é".repeat(89_999);
    expect(checkedPrompt({ text }, system)).toBe(text);
    expect(() => checkedPrompt({ text: text + "x" }, system)).toThrow(/exceeds 180,000 bytes/);
  });

  it.each([{ text: " \n\t" }, { text: 123 }, {}])("rejects an unusable payload (%#)", (payload) => {
    expect(() => checkedPrompt(payload, "")).toThrow(/Invalid Antigravity prompt/);
  });

  it("rejects credential-like content added by a payload hook without echoing it", () => {
    const token = "ghp_" + "a".repeat(36);
    expect(() => checkedPrompt({ text: token }, "")).toThrow(
      "Remove credential-like text from this Pi request before sending it to Antigravity.",
    );
  });
});
