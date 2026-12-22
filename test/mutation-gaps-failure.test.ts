// Closes mutation gaps in src/failure.ts: agy's structured status line, the cause of a
// timed-out run, and the retry advice per failure kind.
import { describe, expect, it } from "vitest";
import { parseEnvelope } from "../src/envelope.js";
import {
  classifyMessage,
  classifyRun,
  classifyTimedOutCause,
  INTERACTIVE_AUTH_PROMPT_RE,
  OutputLimitError,
  parseAgyError,
  recoveryFor,
  type FailureKind,
} from "../src/failure.js";

/** An error envelope whose own words name no cause, so only the status line can. */
const errorEnvelope = (error: string) =>
  parseEnvelope(JSON.stringify({ status: "ERROR", response: "", error, num_turns: 1 }));
const agyError = (details: Record<string, unknown>) => `AGY_ERROR: ${JSON.stringify(details)}`;

describe("structured AGY_ERROR status decides the kind when the message does not", () => {
  it.each<[Record<string, unknown>, FailureKind]>([
    [{ status: "RESOURCE_EXHAUSTED" }, "quota"],
    [{ code: 429 }, "quota"],
    [{ code: 8 }, "quota"],
    [{ status: "UNAUTHENTICATED" }, "unauthenticated"],
    [{ status: "PERMISSION_DENIED" }, "unauthenticated"],
    [{ code: 7 }, "unauthenticated"],
    [{ code: 16 }, "unauthenticated"],
    [{ code: 401 }, "unauthenticated"],
    [{ code: "403" }, "unauthenticated"],
    [{ status: "UNAVAILABLE" }, "network"],
    [{ status: "DEADLINE_EXCEEDED" }, "network"],
    [{ code: 4 }, "network"],
    [{ code: 14 }, "network"],
    [{ code: 502 }, "network"],
    [{ code: 503 }, "network"],
    [{ code: 504 }, "network"],
    [{ status: "NOT_FOUND", code: 404 }, "agy_error"],
  ])("%j is %s", (details, kind) => {
    const failure = classifyRun({
      envelope: errorEnvelope("the request failed"),
      exitCode: 1,
      stderr: agyError(details),
    });
    expect(failure).toMatchObject({
      kind,
      message: expect.stringContaining("the request failed"),
    });
  });

  it("outranks a looser reading of the message text", () => {
    // Read as text this is a network blip, which would be retried on the exhausted model.
    expect(
      classifyRun({
        envelope: errorEnvelope("stream closed: connection reset by peer"),
        exitCode: 1,
        stderr: agyError({ status: "RESOURCE_EXHAUSTED", code: 429 }),
      })?.kind,
    ).toBe("quota");
  });

  it("reads the last valid status line and survives a malformed later one", () => {
    const first = agyError({ status: "UNAVAILABLE", code: 503 });
    const last = agyError({ status: "RESOURCE_EXHAUSTED", code: 429 });
    expect(parseAgyError(`${first}\nretrying\n${last}`)?.code).toBe(429);
    expect(parseAgyError(`${last}\nAGY_ERROR: {"status":`)?.code).toBe(429);
    expect(parseAgyError(`${last}\nAGY_ERROR: ["not", "an object"]`)?.code).toBe(429);
  });
});

describe("message order is policy", () => {
  it.each([
    ["PERMISSION_DENIED: RESOURCE_EXHAUSTED", "quota"],
    ["HTTP 429: connection reset by peer", "quota"],
    ["not logged in: dial tcp 1.2.3.4:443: i/o timeout", "unauthenticated"],
    ["prepaid wallet is empty (RESOURCE_EXHAUSTED)", "billing"],
    ['conversation "a" not found (RESOURCE_EXHAUSTED)', "session_not_found"],
  ])("%s is %s", (text, kind) => {
    expect(classifyMessage(text)).toBe(kind);
  });

  it("knows both wordings of used-up prepaid credits", () => {
    expect(classifyMessage("prepaid AI credits are exhausted")).toBe("billing");
    expect(classifyMessage("prepaid AI credits exhausted")).toBe("billing");
  });

  it("keeps a missing session or an empty wallet ahead of the status beside it", () => {
    for (const [text, kind] of [
      ['conversation "a" not found', "session_not_found"],
      ["Organization prepaid wallet is empty", "billing"],
    ] as const) {
      const stderr = agyError({ status: "RESOURCE_EXHAUSTED", code: 429 });
      const envelope = errorEnvelope(text);
      expect(classifyRun({ envelope, exitCode: 1, stderr })?.kind).toBe(kind);
      expect(classifyTimedOutCause({ envelope, stderr })?.kind).toBe(kind);
    }
  });

  it.each([
    ["Please log in", "unauthenticated"],
    ["please re-login to continue", "unauthenticated"],
    ["Please sign in", "unauthenticated"],
    ["visit the URL to sign in", "unauthenticated"],
    ["status: 401", "unauthenticated"],
    ["401 Unauthorized", "unauthenticated"],
    ["the auth has expired", "unauthenticated"],
    ["access token expired", "unauthenticated"],
    ["read tcp 10.0.0.1:443: EOF", "network"],
    ["net/http: TLS handshake timeout", "network"],
  ])("recognises %s as %s", (text, kind) => {
    expect(classifyMessage(text)).toBe(kind);
  });

  it.each(["foo.ts:401:3 is not callable", "json: unexpected EOF", "read 429 bytes"])(
    "does not mistake %s for an upstream failure",
    (text) => {
      expect(classifyMessage(text)).toBeUndefined();
    },
  );
});

describe("classifyRun edges", () => {
  it("reports a non-zero exit even after a SUCCESS envelope", () => {
    const envelope = parseEnvelope('{"status":"SUCCESS","response":"half an answer"}');
    const failure = classifyRun({ envelope, exitCode: 2, stderr: "" });
    expect(failure).toMatchObject({ kind: "agy_error" });
    expect(failure?.message).toContain("agy exited with code 2 after reporting a response");
  });

  it("always says something, even when agy printed nothing", () => {
    expect(classifyRun({ envelope: null, exitCode: 3, stderr: "" })).toEqual({
      kind: "agy_error",
      message: "agy exited with code 3.",
    });
    const envelope = errorEnvelope("")!;
    const message = (response: string) =>
      classifyRun({ envelope: { ...envelope, response }, exitCode: 1, stderr: "" })?.message;
    expect(message(" half an answer\n")).toBe("half an answer");
    expect(message("")).toBe("agy status ERROR");
  });

  it("reports stopped output as an agy error that names the limit", () => {
    const failure = new OutputLimitError("stdout", 5);
    expect(failure.kind).toBe("agy_error");
    expect(failure.message).toContain("agy stdout exceeded the bridge's 5-byte raw output limit");
  });

  it("does not take a turn that ended early for a finished answer", () => {
    const envelope = parseEnvelope('{"status":"SUCCESS","response":"half an answer"}');
    const failure = classifyRun({
      envelope: { ...envelope!, finishedReason: "max_turns" },
      exitCode: 0,
      stderr: "",
    });
    expect(failure).toEqual({ kind: "agy_error", message: "agy ended early (max_turns)." });
  });

  it("calls an empty plain-text answer empty_response, and never flags structured output", () => {
    expect(classifyRun({ envelope: null, exitCode: 0, stderr: "", stdout: " \n" })?.kind).toBe(
      "empty_response",
    );
    const envelope = parseEnvelope('{"status":"SUCCESS","response":""}');
    expect(envelope).not.toBeNull();
    expect(
      classifyRun({
        envelope: { ...envelope!, structuredOutput: { ok: true } },
        exitCode: 0,
        stderr: "",
      }),
    ).toBeNull();
  });
});

describe("INTERACTIVE_AUTH_PROMPT_RE", () => {
  it.each([
    "Authentication required. Please visit the URL to log in:",
    "Authentication required.\n  Please visit the URL to sign in:",
    "Waiting for authentication (timeout 60s)...",
    "Or, paste the authorization code here and press Enter:",
  ])("stops a run that would wait for a person: %j", (line) => {
    expect(INTERACTIVE_AUTH_PROMPT_RE.test(line)).toBe(true);
  });

  it("ignores a model that only talks about authentication", () => {
    expect(INTERACTIVE_AUTH_PROMPT_RE.test("Authentication required for /admin routes")).toBe(
      false,
    );
  });
});

describe("classifyTimedOutCause", () => {
  it.each<[string, FailureKind]>([
    ["RESOURCE_EXHAUSTED (code 429)", "quota"],
    ["authentication failed or timed out", "unauthenticated"],
    ["Organization prepaid wallet is empty", "billing"],
    ["dial tcp 1.2.3.4:443: i/o timeout", "network"],
    ['invalid model selection (--model "X")', "invalid_model"],
    ['conversation "a" not found', "session_not_found"],
  ])("names the cause of a timeout: %s", (text, kind) => {
    expect(classifyTimedOutCause({ envelope: errorEnvelope(text), stderr: "" })?.kind).toBe(kind);
    expect(classifyTimedOutCause({ envelope: null, stderr: text })).toMatchObject({
      kind,
      message: expect.stringContaining(text),
    });
  });

  it("quotes only the matching line of the trailing log", () => {
    const cause = classifyTimedOutCause({
      envelope: null,
      stderr: "",
      trailingLog: "starting turn\nRESOURCE_EXHAUSTED (code 429)\nshutting down",
    });
    expect(cause).toEqual({
      kind: "quota",
      message: "RESOURCE_EXHAUSTED (code 429)",
    });
  });

  it("uses the structured status over a looser reading of the text", () => {
    const envelope = errorEnvelope("connection reset by peer");
    expect(classifyTimedOutCause({ envelope, stderr: agyError({ code: 429 }) })?.kind).toBe(
      "quota",
    );
  });

  it("uses the structured status when no text names a cause", () => {
    expect(
      classifyTimedOutCause({
        envelope: null,
        stderr: agyError({ code: 429 }),
      }),
    ).toMatchObject({ kind: "quota" });
  });

  it("leaves a plain timeout alone, so its partial output stays a timeout", () => {
    expect(classifyTimedOutCause({ envelope: null, stderr: "signal: killed" })).toBeNull();
    expect(classifyTimedOutCause({ envelope: null, stderr: "", trailingLog: "" })).toBeNull();
  });
});

describe("recoveryFor tells the calling agent whether to repeat the call", () => {
  it.each<[FailureKind, boolean, RegExp]>([
    ["quota", true, /another quota group/],
    ["network", true, /dispatch again/],
    ["agy_error", false, /dispatch again/],
    ["empty_response", false, /dispatch again/],
    ["invalid_model", false, /model agy_status lists/],
    ["billing", false, /account plan or billing/],
    ["not_installed", false, /Install agy/],
    ["unauthenticated", false, /Check sign-in/],
    ["session_not_found", false, /Start a new delegation/],
  ])("a started %s failure: retryable=%s", (kind, retryable, next) => {
    expect(recoveryFor(kind, {})).toEqual({
      retryable,
      started: true,
      next: expect.stringMatching(next),
    });
  });

  it.each<[FailureKind, boolean, RegExp]>([
    ["network", true, /retry the same call/],
    ["unauthenticated", false, /Check sign-in/],
    ["not_installed", false, /Install agy/],
    ["agy_error", false, /Change what the error names/],
  ])("a never-started %s failure: retryable=%s", (kind, retryable, next) => {
    expect(recoveryFor(kind, { finishedReason: "not_started" })).toEqual({
      retryable,
      started: false,
      next: expect.stringMatching(next),
    });
  });
});
