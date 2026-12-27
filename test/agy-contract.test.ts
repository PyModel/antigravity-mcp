import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  exhaustedGroupFor,
  groupSiblingsFor,
  parseAccountQuota,
  USAGE_MIN_VERSION,
  versionAtLeast,
} from "../src/account-quota.js";
import {
  parseAgents,
  parseFlags,
  parseVersion,
  probeCapabilities,
  WANTED_FLAGS,
} from "../src/capabilities.js";
import { loadConfig } from "../src/config.js";
import { parseEnvelope, parseStreamEvents } from "../src/envelope.js";
import {
  classifyRun,
  classifyTimedOutCause,
  loginSignalOf,
  parseAgyError,
} from "../src/failure.js";
import { ModelRegistry, parseListing } from "../src/models.js";
import { detectQuota } from "../src/quota.js";
import {
  COUNCIL_SLOTS,
  prepareFanoutLegs,
  resolveDefaultChoice,
  resolveRoute,
} from "../src/routing.js";
import { buildArgs } from "../src/runner-args.js";
import { StreamProgressTracker, usageDelta } from "../src/stream-progress.js";
import { TOOLS } from "../src/tools.js";
import { UPSTREAM_AGY_URL, UPSTREAM_AGY_VERSION } from "../src/upstream-agy.js";

/**
 * Recorded verbatim outputs from live `agy 1.5.26` captured on 2026-12-08.
 * Pinning these ensures CI catches any parser, routing, or classification drift
 * against real current Antigravity CLI behavior with zero live model calls.
 */
const AGY_1_5_26_VERSION = "1.5.26\n";

const AGY_1_5_26_HELP = `Usage of agy:
  --add-dir                       Add a directory to the workspace (repeatable) (default [])
  --agent                         Agent for the current CLI session
  -c                              Short alias for --continue
  --continue                      Continue the most recent conversation
  --conversation                  Resume a previous conversation by ID
  --dangerously-skip-permissions  Auto-approve all tool permission requests without prompting
  --disable-slash-commands        Disable slash command and skill expansion in print mode
  --effort                        Reasoning effort for the current CLI session (low|medium|high|xhigh|max)
  -i                              Short alias for --prompt-interactive
  --input-format                  Input format for print mode (text, stream-json)
  --json-schema                   Optional JSON schema string or path to a schema file
  --log-file                      Override CLI log file path
  --mode                          Set the agent execution mode for this session (accept-edits, auto, plan)
  --model                         Model for the current CLI session
  --new-project                   Create a new project for this session
  --output-format                 Output format for print mode (text, json, stream-json) (default text)
  -p                              Short alias for --print
  --print                         Run a single prompt non-interactively and print the response
  --print-timeout                 Optional time limit for print mode; 0 waits until the turn completes (default 0s)
  --project                       Project ID or project name for the current CLI session
  --prompt                        Alias for --print
  --prompt-interactive            Run an initial prompt interactively and continue the session
  -r                              Short alias for --conversation
  --remote-agent                  Run this session's conversations using remote agents; --project then names a remote project by ID or name, otherwise they open in this machine's default remote project
  --remote-control                Create a remote connection for the CLI session on start up
  --resume                        Alias for --conversation
  --sandbox                       Run in a sandbox with terminal restrictions enabled
  --settings                      Settings for this session only, never saved: a JSON object of settings.json keys, inline or as a file path
`;

const AGY_1_5_26_MODELS = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
  "gemini-4-carbon-high\tGemini 4 Carbon (High)",
  "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
].join("\n");

const AGY_1_5_26_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description:
            "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, " +
            "Orchestrator (Neon), Orchestrator (Carbon), Orchestrator (Argon)",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.42,
              reset_time: "2026-12-15T00:00:00Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.85,
              reset_time: "2026-12-08T12:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0,
              reset_time: "2026-12-12T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              disabled: true,
              remaining_fraction: 1,
            },
          ],
        },
      ],
    },
  },
});

const AGY_1_5_26_STREAM_NOT_FOUND =
  '{"event":"result","result":{"conversation_id":"","status":"ERROR","response":"","error":"conversation \\"00000000-0000-0000-0000-000000000000\\" not found","finished_reason":"error","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0}}}\n';

/**
 * Recorded verbatim output from live `agy 1.6.4 --print-timeout 1s --output-format stream-json`
 * captured on 2026-12-24 (exit code 3).
 */
const AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDOUT =
  '{"event":"result","result":{"conversation_id":"01b8f9f1-7e59-494f-a4e4-879192839872","status":"ERROR","response":"","error":"print timeout after 1s with the turn still in progress; the response is partial","duration_seconds":0,"num_turns":0,"usage":{"input_tokens":0,"output_tokens":0,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":0},"finished_reason":"print_timeout"}}\n';

const AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDERR = [
  "[agy] print timeout after 1s with turn in progress; returning partial output",
  "error: print timeout after 1s with the turn still in progress; the response is partial",
  'AGY_ERROR: {"short_error":"print timeout after 1s with the turn still in progress; the response is partial","status":"DEADLINE_EXCEEDED","retryable":false,"reason":"print_timeout"}',
].join("\n");

/**
 * Recorded verbatim 2-turn warm stream-json output from live `agy 1.6.4`
 * (`--input-format stream-json --output-format stream-json`, captured 2026-12-26).
 * Proves: repeated ACTIVE/DONE step_update frames share one `step_index`,
 * `step_update.usage` is per-step (NOT cumulative across turns), while
 * `result.usage` is cumulative across turns (`37688 + 37926 = 75614`).
 */
const AGY_1_6_4_WARM_TWO_TURN_STREAM =
  [
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":0,"state":"DONE","step_type":"user_input","text_delta":""}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":1,"state":"DONE","step_type":"system_message","text_delta":""}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":2,"state":"ACTIVE","step_type":"planner_response","text_delta":"OK"}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":2,"state":"DONE","step_type":"planner_response","text_delta":"\\n","usage":{"input_tokens":37686,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":37688}}}',
    '{"event":"result","result":{"conversation_id":"conv-164","status":"SUCCESS","response":"OK\\n","duration_seconds":1.2,"num_turns":1,"usage":{"input_tokens":37686,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":37688}}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":3,"state":"DONE","step_type":"user_input","text_delta":""}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":4,"state":"ACTIVE","step_type":"planner_response","text_delta":"YES"}}',
    '{"event":"step_update","step_update":{"conversation_id":"conv-164","step_index":4,"state":"DONE","step_type":"planner_response","text_delta":"\\n","usage":{"input_tokens":37924,"output_tokens":2,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":37926}}}',
    '{"event":"result","result":{"conversation_id":"conv-164","status":"SUCCESS","response":"YES\\n","duration_seconds":1.1,"num_turns":2,"usage":{"input_tokens":75610,"output_tokens":4,"thinking_tokens":0,"cache_read_tokens":0,"total_tokens":75614}}}',
  ].join("\n") + "\n";

describe("recorded agy 1.5.26 CLI contract", () => {
  it("detects version 1.5.26 and every bridge-required flag with zero missing flags", async () => {
    const caps = await probeCapabilities("agy", async (args) =>
      args[0] === "--version" ? AGY_1_5_26_VERSION : AGY_1_5_26_HELP,
    );
    expect(parseVersion(AGY_1_5_26_VERSION)).toBe("1.5.26");
    expect(versionAtLeast(caps.version, USAGE_MIN_VERSION)).toBe(true);
    expect(caps.missing).toEqual([]);
    for (const flag of WANTED_FLAGS) expect(caps.has(flag)).toBe(true);
    expect(parseFlags(AGY_1_5_26_HELP).has("--print")).toBe(true);
  });

  it("parses all 20 models and resolves every tool route and default council cleanly", async () => {
    const models = parseListing(AGY_1_5_26_MODELS);
    expect(models).toHaveLength(20);
    const registry = new ModelRegistry(async () => AGY_1_5_26_MODELS);
    const cfg = loadConfig({});

    // Out-of-the-box default resolves without throwing on a Gemini 4-only account.
    const defaultPick = await resolveDefaultChoice(cfg, registry);
    expect(defaultPick).toMatchObject({ model: "gemini-4-neon-medium", effort: "medium" });

    // Every delegating tool resolves at least one concrete model ID.
    for (const tool of TOOLS) {
      if (!tool.chain) continue;
      const route = await resolveRoute({ chain: tool.chain }, null, cfg, registry);
      expect(route.candidates.length, tool.name).toBeGreaterThan(0);
      expect(route.candidates[0]!.model, tool.name).toMatch(/^(?:gemini-4-|claude-)/);
    }

    // Default multi-family council resolves 3 distinct families.
    const legs = await prepareFanoutLegs(
      COUNCIL_SLOTS.map((slot) => ({
        label: slot.label,
        selectors: slot.selectors,
        automatic: true,
      })),
      undefined,
      registry,
    );
    expect(legs.map((l) => l.model)).toEqual([
      "gemini-4-neon-high",
      "gemini-4-carbon-high",
      "claude-opus-5-5-high",
    ]);
  });

  it("maps every listed model in agy 1.5.26 usage --json to its shared quota group", () => {
    const models = parseListing(AGY_1_5_26_MODELS);
    const quota = parseAccountQuota(AGY_1_5_26_USAGE_JSON)!;
    const now = Date.parse("2026-12-08T06:00:00Z");

    const geminiGroup = groupSiblingsFor("gemini-4-neon-high", models, quota, now);
    expect(geminiGroup?.groupName).toBe("Gemini Models");
    expect(geminiGroup?.siblings).toHaveLength(14);
    expect(geminiGroup?.exhausted).toBe(false);

    const claudeGroup = groupSiblingsFor("claude-opus-5-5-high", models, quota, now);
    expect(claudeGroup?.groupName).toBe("Claude and GPT models");
    expect(claudeGroup?.siblings).toHaveLength(6);
    expect(claudeGroup?.exhausted).toBe(true);
    expect(exhaustedGroupFor("claude-sonnet-5-5-low", models, quota, now)?.groupName).toBe(
      "Claude and GPT models",
    );
  });

  it("classifies 1.5.26 stream-json unknown conversation, billing credits, and 5-hour limits", () => {
    const { events } = parseStreamEvents(AGY_1_5_26_STREAM_NOT_FOUND);
    const resultEvent = events.find((e) => e.kind === "result");
    expect(resultEvent?.kind).toBe("result");
    if (resultEvent?.kind !== "result") throw new Error("unreachable");
    expect(classifyRun({ envelope: resultEvent.envelope, exitCode: 1, stderr: "" })?.kind).toBe(
      "session_not_found",
    );

    expect(
      classifyRun({
        envelope: parseEnvelope(
          JSON.stringify({
            status: "ERROR",
            response: "",
            error: "Organization prepaid AI credits are empty",
          }),
        ),
        exitCode: 3,
        stderr: 'AGY_ERROR: {"status":"RESOURCE_EXHAUSTED","code":429}',
      })?.kind,
    ).toBe("billing");

    expect(
      classifyRun({
        envelope: parseEnvelope(
          JSON.stringify({
            status: "ERROR",
            response: "",
            error: "5-hour usage limit reached. Resets in 2h 30m.",
          }),
        ),
        exitCode: 3,
        stderr: "",
      })?.kind,
    ).toBe("quota");
    expect(detectQuota("5-hour usage limit reached. Resets in 2h 30m.")).toEqual({
      resetText: "2h 30m",
      resetSeconds: 9000,
    });
  });

  it("binds leading-dash prompts via --print=<prompt> on agy 1.5.26", async () => {
    const caps = await probeCapabilities("agy", async (args) =>
      args[0] === "--version" ? AGY_1_5_26_VERSION : AGY_1_5_26_HELP,
    );
    const argv = buildArgs(
      { prompt: "--help", cwd: "/repo", mode: "plan", timeoutSec: 60 },
      loadConfig({}),
      { logPath: "/tmp/run.log", caps, outputFormat: "json" },
    );
    // Default AGY_READ_ONLY_SANDBOX=false avoids colliding with macOS sandbox-exec.
    expect(argv).not.toContain("--sandbox");
    expect(argv).toContain("--disable-slash-commands");
    expect(argv.at(-1)).toBe("--print=--help");
    const sandboxed = buildArgs(
      { prompt: "--help", cwd: "/repo", mode: "plan", timeoutSec: 60 },
      loadConfig({ AGY_READ_ONLY_SANDBOX: "true" }),
      { logPath: "/tmp/run.log", caps, outputFormat: "json" },
    );
    expect(sandboxed).toContain("--sandbox");
  });

  it("keeps tracked upstream changelog metadata in sync and parses agy agents output", () => {
    const state = JSON.parse(
      readFileSync(new URL("../docs/upstream/agy-cli-state.json", import.meta.url), "utf8"),
    ) as { latestVersion: string; upstreamRepo: string };
    expect(state.upstreamRepo).toBe("google-antigravity/antigravity-cli");
    expect(UPSTREAM_AGY_URL).toBe("https://github.com/google-antigravity/antigravity-cli");
    expect(UPSTREAM_AGY_VERSION).toBe(state.latestVersion);
    expect(parseAgents("Available agents:\n  explore\n  code-reviewer\n")).toEqual([
      "explore",
      "code-reviewer",
    ]);
  });

  it("reads the login verdict in the log lines of agy 1.5.30 to 1.6.1", () => {
    const at = (line: string) => `I1221 20:01:02.6 1 printmode.go:436] ${line}`;
    expect(loginSignalOf(at("Print mode: silent auth succeeded"))).toBe("ok");
    expect(loginSignalOf(at("Print mode: silent auth failed"))).toBe("failed");
    // Logged at every start, for a signed-in account too.
    const startup = "error getting token source: You are not logged into Antigravity.";
    expect(loginSignalOf(`E1221 20:01:02.2 83 errorreport.go:271] ${startup}`)).toBeUndefined();
  });

  it("classifies recorded agy 1.6.4 print_timeout DEADLINE_EXCEEDED stderr as clean timeout, not network", () => {
    const { events } = parseStreamEvents(AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDOUT);
    const resultEvent = events.find((e) => e.kind === "result");
    expect(resultEvent?.kind).toBe("result");
    if (resultEvent?.kind !== "result") throw new Error("unreachable");
    expect(resultEvent.envelope.finishedReason).toBe("print_timeout");
    expect(parseAgyError(AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDERR)).toEqual({
      status: "DEADLINE_EXCEEDED",
      retryable: false,
      reason: "print_timeout",
      shortError: "print timeout after 1s with the turn still in progress; the response is partial",
    });
    expect(
      classifyTimedOutCause({
        envelope: resultEvent.envelope,
        stderr: AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDERR,
      }),
    ).toBeNull();
    expect(
      classifyRun({
        envelope: resultEvent.envelope,
        exitCode: 3,
        stderr: AGY_1_6_4_STREAM_PRINT_TIMEOUT_STDERR,
      })?.kind,
    ).toBe("agy_error");
  });

  it("matches recorded agy 1.6.4 2-turn stream-json per-step usage vs cumulative result usage", () => {
    const { events } = parseStreamEvents(AGY_1_6_4_WARM_TWO_TURN_STREAM);
    const firstResultIdx = events.findIndex((e) => e.kind === "result");
    expect(firstResultIdx).toBeGreaterThan(0);

    const turn1 = new StreamProgressTracker();
    for (const ev of events.slice(0, firstResultIdx)) {
      if (ev.kind === "step") turn1.observeStep(ev);
    }
    const r1 = events[firstResultIdx]!;
    expect(r1.kind).toBe("result");
    if (r1.kind !== "result") throw new Error("unreachable");
    expect(turn1.modelSteps).toBe(1);
    expect(turn1.modelEvents).toBe(2);
    expect(turn1.usage).toEqual(r1.envelope.usage);

    const turn2 = new StreamProgressTracker();
    for (const ev of events.slice(firstResultIdx + 1)) {
      if (ev.kind === "step") turn2.observeStep(ev);
    }
    const r2 = events.at(-1)!;
    expect(r2.kind).toBe("result");
    if (r2.kind !== "result") throw new Error("unreachable");
    expect(turn2.modelSteps).toBe(1);
    expect(turn2.modelEvents).toBe(2);
    // Turn 2's per-step usage matches the cumulative result delta exactly.
    expect(turn2.usage).toEqual(usageDelta(r2.envelope.usage, r1.envelope.usage));
    expect(turn2.usage?.totalTokens).toBe(37_926);
  });
});
