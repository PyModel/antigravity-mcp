declare module "claude-code" {
  interface PluginState {
    "antigravity-mcp": {
      /** Task-tool calls in flight, by tool_use_id. */
      activeCalls: Record<
        string,
        {
          toolUseId: string;
          tool: string;
          server: string;
          label?: string;
          /** Short name the caller gave the run at dispatch (`title`). */
          title?: string;
          /** Captured prompt the caller sent (bounded at 2000 display cells), for Details. */
          prompt?: string;
          promptTruncated?: boolean;
          cwd?: string;
          agentId?: string;
          requestedModel?: string;
          requestedEffort?: string;
          clientRef?: string;
          write: boolean;
          startedAt: number;
        }
      >;
      /** Finished tool calls, by tool_use_id: the call's outcome, not the run's. */
      completedCalls: Record<
        string,
        {
          toolUseId: string;
          tool: string;
          label?: string;
          title?: string;
          prompt?: string;
          promptTruncated?: boolean;
          cwd?: string;
          runId?: string;
          runState?: string;
          clientRef?: string;
          unknownAt?: number;
          terminal?: Record<string, unknown>;
          requestedEffort?: string;
          requestedSession?: string;
          resumed?: boolean;
          warning?: string;
          outcome: "answered" | "dispatched" | "error" | "denied";
          error?: string;
          startedAt: number;
          finishedAt: number;
          durationMs: number;
          isError: boolean;
          write?: boolean;
          requestedModel?: string;
          model?: string;
          effort?: string;
          warm: boolean;
          sessionId?: string;
          tokens?: number;
          inputTokens?: number;
          outputTokens?: number;
          thinkingTokens?: number;
          cacheReadTokens?: number;
          numTurns?: number;
          usageIncomplete: boolean;
          readOnly?: { enforced: boolean; reason?: string };
          wroteInReadOnlyMode?: boolean;
          deniedActions: number;
          deniedNames: string[];
          redactions: number;
          truncatedFrom?: number;
          timedOut: boolean;
          failover?: string;
          note?: string;
          fanout?: { answered: number; total: number };
        }
      >;
      /** Last merged `agy_status` structuredContent. */
      snapshot: Record<string, unknown> | null;
      /** Transport: whether the MCP server answers. */
      connection: {
        status: "unknown" | "connected" | "unavailable";
        server: string | null;
        phase?: "startup" | "lost";
        reason?: string;
        message?: string;
      };
      /** Snapshot freshness, apart from the connection. */
      freshness: {
        status: "idle" | "refreshing" | "ok" | "timed_out" | "error";
        lastSuccessAt: number | null;
        observedAt?: number | null;
        lastAttemptAt: number | null;
        error: string | null;
      };
      /** Last 3 progress samples per run id, stamped with the run's updatedAt. */
      events: Record<string, AgyRunEvent[]>;
      /** The session's working directory, for the monitor's project line. */
      sessionCwd: string | null;
      paneOpen: boolean;
      /** Selected run, by id (a run id, or `call:<tool_use_id>`). */
      selectedTask: string | null;
      /** The one `get_run` record the monitor last loaded. */
      runDetail: AgyRunDetail | null;
      /** Which runs the list shows. */
      monitorFilter: "active" | "attention" | "completed";
      /** Which page of the run list is shown, 0 = newest. */
      monitorListPage: number;
      /** Which view of the selected run is open. */
      monitorView: "activity" | "output" | "files" | "details";
      /** Narrow panes: the selected run replaces the list until Back. */
      monitorDetail: boolean;
      /** Search over the current view's rows. */
      monitorSearch: {
        open: boolean;
        query: string;
        target?: "runs" | "activity" | "output" | "files" | "details";
        page?: number;
        helpPage?: number;
      };
      /** Output reading state per run id: follow, position, and what arrived since. */
      outputReading: Record<string, AgyOutputReading>;
      /** Run id whose stop is being confirmed. */
      stopConfirm: string | null;
      /** A stop request sent to the bridge, until it confirms the outcome. */
      stopRequest: { runId: string; requestedAt: number; error?: string } | null;
      helpOpen: boolean;
      /** Clock time the monitor was last open; later problems show in the band. */
      seenAt: number;
      /** Bounded ring of recent hook/connection faults persisted across sessions via $.store. */
      hookFaults: AgyHookFault[];
    };
  }
}

/** One persisted hook or server-connection fault (sanitized, no user prompts or secrets). */
export type AgyHookFault = {
  at: number;
  lastAt: number;
  count: number;
  kind: string;
  message: string;
};

/** One progress sample of a run. */
export type AgyRunEvent = { at: number; step: number; stepType: string; text: string };

export type AgyChangedFile = { code: string; path: string; gitignored?: boolean };

/** What the monitor loaded from one get_run record. */
export type AgyRunDetail = {
  runId: string;
  mode: "record" | "output";
  status: "loading" | "ok" | "error";
  fetchedAt: number;
  resumed?: boolean;
  requestedSession?: string;
  requestedModel?: string;
  effort?: string;
  next?: string;
  retry?: string;
  resumable?: string;
  route?: string;
  steering?: string;
  deadline?: number;
  lastStep?: number;
  warning?: string;
  model?: string;
  actualModel?: string;
  sessionId?: string;
  note?: string;
  runState?: string;
  cwd?: string;
  error?: string;
  finishedReason?: string;
  /** The title the caller dispatched the run with, as the record kept it. */
  title?: string;
  files?: { total: number; truncated: boolean; reason?: string; list: AgyChangedFile[] } | null;
  scopeViolation?: boolean;
  output?: {
    lines: string[];
    cutLines: number;
    cutChars: number;
    clippedRows?: number;
    truncatedFrom?: number;
    partial: boolean;
  } | null;
};

/**
 * How one run's output is being read: whether it follows the newest lines,
 * the first row the window showed when the person last moved it, and the
 * lines that arrived while it was paused (kept aside so reading never jumps).
 */
export type AgyOutputReading = {
  follow: boolean;
  offset: number;
  pendingNew: number;
  /** False once a fetch could not say how many lines arrived; the count is then not shown. */
  pendingExact: boolean;
  /** The lines shown while paused; null while following. */
  frozenLines: string[] | null;
};
