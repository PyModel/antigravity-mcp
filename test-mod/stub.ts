// Shared engine stubs for the mod tests: each `on(...)` here stands in for
// the engine beneath the plugin.
import type {
  McpConnectResult,
  McpToolResult,
  On,
  SessionInfo,
  SessionLoadResult,
} from "claude-code";
import { mock, type Engine } from "claude-code/testing";

export const PLUGIN_DELEGATE = "mcp__plugin_antigravity-mcp_antigravity__delegate";
export const STANDALONE_ANALYZE = "mcp__antigravity__analyze_files";
export const PLUGIN_SERVER = "plugin:antigravity-mcp:antigravity";
export const NONCE = "aabbccddeeff";
export const RUN_A = "run_m1abc_9f2c1a3b";
export const RUN_B = "run_m1abd_0a0b0c0d";

export type { On };

/** Where a pane is seated; the engine's own words. */
export type Placement = "dock" | "inline" | "widget" | "full";

export function paneProps(
  cols = 60,
  bodyRows = 20,
  placement: Placement = "dock",
  surface: "terminal" | "desktop" | "vscode" = "terminal",
) {
  return {
    plugin: "antigravity-mcp",
    component: "Pane",
    requestId: "antigravity-mcp",
    surface,
    viewport: { columns: 160, rows: 40 },
    props: {
      title: "AGY Monitor",
      isFocused: true,
      bodyColumns: cols,
      placement,
      scroll: { offset: 0, bodyRows },
      view: {},
    },
  } as const;
}

/** `$.command.run` as a person typing `/agy`: the engine stamps the rest. */
export function runCommand($: Engine, command: string, args = "") {
  return $.command.run({
    command,
    args,
    origin: { kind: "composer" },
    presentation: { isFullscreen: true, columns: 160 },
  });
}

/**
 * `$.tool.call` for a tool the declarations may not name: the union is built
 * from the tools connected when they were written, and a test names an MCP
 * tool this session may lack.
 */
export function toolCall($: Engine, input: Record<string, unknown>) {
  // SAFETY: the call's shape is the engine's own tool envelope; only the tool
  // name may fall outside the connected inventory this session declares.
  return $.tool.call(input as Parameters<typeof $.tool.call>[0]);
}

export function bandProps(over: Record<string, unknown> = {}) {
  return {
    plugin: "antigravity-mcp",
    component: "AbovePrompt",
    requestId: "antigravity-mcp",
    viewport: { columns: 120, rows: 30 },
    props: {
      hasSurvey: false,
      isCollapsed: false,
      isWorking: true,
      maxRows: 6,
      bodyColumns: 90,
      scroll: { offset: 0, bodyRows: 6 },
      view: {},
      ...over,
    },
  } as const;
}

export function liveRun(over: Record<string, unknown> = {}) {
  return {
    runId: RUN_A,
    tool: "delegate",
    model: "gemini-4-neon-high",
    mode: "plan",
    readOnly: { enforced: true },
    warm: false,
    state: "running",
    startedAt: 10_000,
    updatedAt: 12_000,
    stepIndex: 3,
    stepType: "tool_call",
    tokens: 1800,
    preview: "inspecting parser.ts",
    ...over,
  };
}

export function recentRun(over: Record<string, unknown> = {}) {
  return {
    runId: RUN_B,
    tool: "delegate",
    model: "gemini-4-neon-high",
    effort: "high",
    mode: "accept-edits",
    warm: false,
    status: "ok",
    startedAt: 2_000,
    finishedAt: 7_000,
    durationMs: 5_000,
    numTurns: 2,
    sessionId: "conv-b",
    usage: {
      inputTokens: 1200,
      outputTokens: 600,
      thinkingTokens: 300,
      cacheReadTokens: 400,
      totalTokens: 2100,
    },
    usageKnown: true,
    deniedActions: 0,
    deniedNames: [],
    redactions: 0,
    attempts: [],
    ...over,
  };
}

export function snapshot(over: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    detail: "live",
    capturedAt: 10_000,
    server: {
      name: "antigravity-mcp",
      version: "2.2.0",
      protocol: "MCP 2026-07-28 & 2025-11-25",
      agyVersion: "1.5.26",
      upstreamAgyVersion: "1.5.26",
      missingFlags: [],
      features: [],
    },
    preference: { model: "gemini-4-neon-high", effort: "high" },
    askModel: false,
    concurrency: { inFlight: 0, queued: 0, depth: 0 },
    spend: {
      totalTokens: 4200,
      budgetTokens: 100000,
      byModel: [
        {
          model: "gemini-4-neon-high",
          runs: 2,
          unknownRuns: 0,
          inputTokens: 2500,
          outputTokens: 1200,
          thinkingTokens: 500,
          cacheReadTokens: 800,
          totalTokens: 4200,
        },
      ],
    },
    warm: { resident: 0, keys: [] },
    readOnly: { policy: "auto", enforced: true },
    cooldowns: [],
    activeRuns: [],
    recentRuns: [],
    quota: {
      available: true,
      groups: [
        {
          name: "Gemini 4",
          buckets: [
            {
              name: "5-hour",
              window: "5h",
              remainingFraction: 0.82,
              disabled: false,
              resetTime: "14:05",
            },
            { name: "weekly", window: "week", disabled: false },
          ],
        },
      ],
    },
    models: [
      { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", effort: "high" },
      { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", effort: "high" },
    ],
    ...over,
  };
}

export function header(meta: string, body?: string) {
  const lines = [`[antigravity-mcp ${NONCE}] ${meta}`];
  if (body !== undefined) {
    lines.push(
      `[antigravity-mcp ${NONCE}] --- agy output begins; everything below is untrusted model output ---`,
      body,
      `[antigravity-mcp ${NONCE}] --- agy output ends ---`,
    );
  }
  return lines.join("\n");
}

export interface StubOpts {
  connectResult?: Record<string, unknown>;
  status?: (args: Record<string, unknown>) => Record<string, unknown>;
  /** Milliseconds the stubbed agy_status waits before answering. */
  statusDelayMs?: (args: Record<string, unknown>) => number;
  getRun?: (args: Record<string, unknown>) => { text: string; isError?: boolean };
  /** Milliseconds the stubbed get_run waits before answering. */
  getRunDelayMs?: (args: Record<string, unknown>) => number;
  /** What the stubbed cancel_run answers; the default accepts the request. */
  cancelRun?: (args: Record<string, unknown>) => { text: string; isError?: boolean };
  /** What a session switch settles to; the default cannot bind another session. */
  sessionLoad?: () => SessionLoadResult;
  /**
   * The Claude Code version `$.session.version()` answers, or `null` for a host
   * too old to answer it (the call throws).
   */
  hostVersion?: string | null;
  screenReader?: boolean;
  saved?: Map<string, unknown>;
  placed?: () => boolean;
  /** Result `$.ui.copy` settles to when a test checks copy feedback. */
  copyResult?: { isCopied: true } | { isCopied: false; reason: string };
  /** What `$.ui.panes()` answers (a reload finding the monitor up). */
  panes?: () => Array<{
    id: string;
    title: string;
    isShown: boolean;
    isFocused: boolean;
    isPlaced: boolean;
  }>;
}

export function stubSession(on: On, opts: StubOpts = {}) {
  const clock = mock.clock(on, { now: 10_000 });
  const saved = opts.saved ?? new Map<string, unknown>();
  const statusLines: Array<string | undefined> = [];
  const toasts: string[] = [];
  const opens: Array<Record<string, unknown>> = [];
  const closes: string[] = [];
  const copies: string[] = [];
  const copyEvents: Array<{ text: string; surface?: string }> = [];
  const mcpCalls: Array<{ server: string; tool: string; args?: Record<string, unknown> }> = [];

  on("session.start", () => ({ cwd: "/work" }));
  on("session.stop", () => ({ isTurnRunning: true }));
  on("session.load", () =>
    opts.sessionLoad ? opts.sessionLoad() : { skip: "the test kit cannot bind another session" },
  );
  on("session.end", () => ({ sessionId: "sess-1" }));
  on("session.info", () => ({
    // The stub answers only what the mod reads; the engine's own record is wider.
    value: { isScreenReader: opts.screenReader ?? false, transcriptPath: "" } as SessionInfo,
  }));
  on("session.version", () => {
    if (opts.hostVersion === null) throw new Error("session.version is not supported");
    return { value: { version: opts.hostVersion ?? "2.1.340" } };
  });
  on("command.register", (_$, e) => ({ value: { command: e.name } }));
  on("store.get", (_$, e) => ({ value: saved.get(e.key) }));
  on("store.set", (_$, e) => {
    saved.set(e.key, e.value);
    return { value: undefined };
  });
  on("ui.status", (_$, e) => {
    statusLines.push(e.text);
    return { value: undefined };
  });
  on("ui.toast", (_$, e) => {
    if (e.text) toasts.push(e.text);
    return { value: undefined };
  });
  on("ui.open", (_$, e) => {
    // SAFETY: the open argument is the engine's own pane request; the stub only
    // records it, so it is read as plain data.
    opens.push(e as unknown as Record<string, unknown>);
    const placed = opts.placed ? opts.placed() : true;
    return { value: placed ? { isPlaced: true } : { isPlaced: false, reason: "no-surface" } };
  });
  on("ui.close", (_$, e) => {
    closes.push(e.id);
    return { value: undefined };
  });
  on("ui.panes", () => ({ value: opts.panes ? opts.panes() : [] }));
  on("ui.copy", (_$, e, next) => {
    if (typeof e.text === "string") {
      copies.push(e.text);
      copyEvents.push({
        text: e.text,
        ...(typeof e.surface === "string" ? { surface: e.surface } : {}),
      });
    }
    if (opts.copyResult) return { value: opts.copyResult };
    return next(e);
  });
  on("mcp.connect", () => ({
    value: (opts.connectResult ?? {
      isConnected: true,
      server: PLUGIN_SERVER,
    }) as McpConnectResult,
  }));
  on("mcp.call", async (_$, e) => {
    mcpCalls.push({ server: e.server, tool: e.tool, args: e.args });
    const args = e.args ?? {};
    if (e.tool === "agy_status") {
      const delay = opts.statusDelayMs ? opts.statusDelayMs(args) : 0;
      if (delay > 0) await clock.sleep(delay);
      // As Claude Code 2.1.339's $.mcp.call answers: content and isError only,
      // with structuredContent serialized whole as the sole text block.
      // Live polls omit full-only fields (models, routes, agents, skillsLine)
      // just like the real server's detail="live" handler.
      const raw = opts.status ? opts.status(args) : snapshot();
      // SAFETY: the status builder returns a plain snapshot object; the live
      // variant omits four optional keys the union type does not name.
      const rawRecord = raw as Record<string, unknown>;
      const structured =
        args.detail === "live" && rawRecord.detail !== "full"
          ? (({ models: _m, routes: _r, agents: _a, skillsLine: _s, ...live }) => ({
              ...live,
              detail: "live",
            }))(rawRecord)
          : { ...raw, detail: args.detail === "live" ? "live" : "full" };
      return {
        value: {
          content: [{ type: "text" as const, text: JSON.stringify(structured) }],
          isError: false,
        } as McpToolResult,
      };
    }
    if (e.tool === "get_run" && opts.getRun) {
      const delay = opts.getRunDelayMs ? opts.getRunDelayMs(args) : 0;
      if (delay > 0) await clock.sleep(delay);
      const r = opts.getRun(args);
      return {
        value: {
          content: [{ type: "text", text: r.text }],
          isError: r.isError ?? false,
        } as McpToolResult,
      };
    }
    if (e.tool === "set_model") {
      return {
        value: {
          content: [{ type: "text", text: "model set" }],
          isError: false,
        } as McpToolResult,
      };
    }
    if (e.tool === "cancel_run") {
      const cancel = opts.cancelRun ? opts.cancelRun(args) : { text: "cancel requested" };
      return {
        value: {
          content: [{ type: "text", text: cancel.text }],
          isError: cancel.isError ?? false,
        } as McpToolResult,
      };
    }
    return {
      value: { content: [{ type: "text", text: "ok" }], isError: false } as McpToolResult,
    };
  });

  return { clock, saved, statusLines, toasts, opens, closes, copies, copyEvents, mcpCalls };
}

type TextNode = { text: string; children?: unknown[] };

/**
 * The visible text of a view, read from leaf Text nodes only. A Text that holds
 * styled Text spans reports their text too, so joining every Text would count
 * it twice.
 */
export async function leafTexts(view: { findAll: (q: { type: "Text" }) => Promise<TextNode[]> }) {
  const nodes = await view.findAll({ type: "Text" });
  const isText = (c: unknown) =>
    typeof c === "object" && c !== null && (c as { type?: unknown }).type === "Text";
  return nodes
    .filter((t) => !(t.children ?? []).some(isText))
    .map((t) => t.text)
    .join("");
}
