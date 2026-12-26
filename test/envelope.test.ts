import { describe, it, expect } from "vitest";
import { parseEnvelope, parseStreamEvents } from "../src/envelope.js";
import { DENIED_ENVELOPE, ERROR_ENVELOPE, SUCCESS_ENVELOPE, STREAM_NDJSON } from "./fixtures.js";

describe("parseEnvelope", () => {
  it("reads the fields a caller decides on", () => {
    const env = parseEnvelope(SUCCESS_ENVELOPE)!;
    expect(env).toMatchObject({
      conversationId: "2c324c36-e9e0-4c15-9202-2097d9d83d35",
      status: "SUCCESS",
      response: "OK\n",
      numTurns: 1,
      deniedActions: [],
    });
    expect(env.usage.totalTokens).toBe(8205);
  });

  it("surfaces denied actions from a run that still reported SUCCESS", () => {
    const env = parseEnvelope(DENIED_ENVELOPE)!;
    expect(env.status).toBe("SUCCESS");
    expect(env.response).not.toBe("");
    expect(env.deniedActions).toEqual([{ action: "command", displayName: "RunCommand" }]);
  });

  it("finds the envelope even though agy prints human error text before it", () => {
    const env = parseEnvelope(ERROR_ENVELOPE)!;
    expect(env.status).toBe("ERROR");
    expect(env.error).toMatch(/invalid model selection/);
    expect(env.conversationId).toBeUndefined(); // agy sends "", not a real id
  });

  it("returns null for text-mode output so the caller can degrade", () => {
    expect(parseEnvelope("just a plain answer\n")).toBeNull();
    expect(parseEnvelope("")).toBeNull();
  });

  it("ignores JSON that is not an envelope", () => {
    expect(parseEnvelope('{"hello":"world"}')).toBeNull();
    expect(parseEnvelope('{"event":"result","result":"nope"}')).toBeNull();
  });

  it("reads the envelope out of a stream-json result event", () => {
    const env = parseEnvelope(STREAM_NDJSON)!;
    expect(env).toMatchObject({
      conversationId: "48b2bbd8-f9b2-404f-9883-d58c7b0e6d0f",
      status: "SUCCESS",
      response: "OK\n",
    });
    expect(env.usage.totalTokens).toBe(8130);
  });
});

describe("parseStreamEvents", () => {
  it("tracks a duplicate result across a split without counting a partial record twice", () => {
    const cut = Math.floor(SUCCESS_ENVELOPE.length / 2);
    const first = parseStreamEvents(SUCCESS_ENVELOPE.slice(0, cut));
    expect(first).toMatchObject({ malformed: false, duplicateResult: false, envelope: null });
    const next = parseStreamEvents(first.rest + SUCCESS_ENVELOPE.slice(cut), false, first);
    expect(next).toMatchObject({
      malformed: false,
      duplicateResult: false,
      envelope: { usageKnown: true },
    });
    const repeated = parseStreamEvents(STREAM_NDJSON, true, next);
    expect(repeated).toMatchObject({
      malformed: true,
      duplicateResult: true,
      envelope: { usageKnown: false, usage: { totalTokens: 8205 } },
    });
    expect(parseStreamEvents("\n", true, repeated)).toMatchObject({
      malformed: true,
      duplicateResult: true,
    });
  });

  it("accepts the same result twice and a tool's own status line, but no replay after them", () => {
    const stray = JSON.stringify({ status: "ok" });
    for (const stream of [
      [SUCCESS_ENVELOPE.trim(), SUCCESS_ENVELOPE.trim()],
      [stray, SUCCESS_ENVELOPE.trim()],
      [SUCCESS_ENVELOPE.trim(), stray],
    ]) {
      expect(parseStreamEvents(stream.join("\n"), true)).toMatchObject({
        malformed: true,
        duplicateResult: false,
        envelope: { status: "SUCCESS", response: "OK\n", usageKnown: true },
      });
    }
  });

  it("distinguishes omitted usage from a malformed turn count or explicit usage", () => {
    const base = { status: "ERROR", num_turns: 0 };
    const parse = (result: object) =>
      parseStreamEvents(JSON.stringify({ event: "result", result }), true);
    expect(parse(base)).toMatchObject({ malformed: false, envelope: { usageKnown: false } });
    expect(parse({ ...base, usage: { total_tokens: "55" } }).malformed).toBe(true);
    expect(parse({ ...base, num_turns: "0" }).malformed).toBe(true);
  });

  it("keeps prior work when a blank terminal error is flushed at EOF", () => {
    const first = parseStreamEvents(
      JSON.stringify({
        status: "SUCCESS",
        conversation_id: "worked",
        response: "partial answer",
        num_turns: 2,
        denied_actions: [{ action: "write", display_name: "Write" }],
        structured_output: { saved: true },
      }) + "\n",
    );
    const terminal = JSON.stringify({
      event: "result",
      result: { status: "ERROR", error: "HTTP 429", response: "  ", num_turns: 0 },
    });
    const buffered = parseStreamEvents(terminal, false, first);
    expect(buffered).toMatchObject({ rest: terminal, duplicateResult: false });
    expect(parseStreamEvents(buffered.rest, true, buffered)).toMatchObject({
      rest: "",
      duplicateResult: true,
      malformed: true,
      envelope: {
        status: "ERROR",
        error: "HTTP 429",
        conversationId: "worked",
        response: "partial answer",
        numTurns: 2,
        deniedActions: [{ action: "write", displayName: "Write" }],
        structuredOutput: { saved: true },
      },
    });
  });

  it("decodes init, step and result events and holds back a partial line", () => {
    const { events, rest } = parseStreamEvents(STREAM_NDJSON + '{"event":"par');
    expect(rest).toBe('{"event":"par');
    expect(events.map((e) => e.kind)).toEqual(["init", "step", "step", "step", "result"]);

    const init = events[0]!;
    if (init.kind !== "init") throw new Error("expected init");
    expect(init.permissionMode).toBe("request-review");
    expect(init.tools).toContain("run_command");

    const result = events.at(-1)!;
    if (result.kind !== "result") throw new Error("expected result");
    expect(result.envelope.response).toBe("OK\n");
  });

  it("accumulates text deltas across step events", () => {
    const { events } = parseStreamEvents(STREAM_NDJSON);
    const text = events
      .filter((e) => e.kind === "step")
      .map((e) => (e.kind === "step" ? e.textDelta : ""))
      .join("");
    expect(text).toBe("OK\n");
  });
});
