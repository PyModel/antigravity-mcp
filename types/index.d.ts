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
          cwd?: string;
          runId?: string;
          runState?: string;
          clientRef?: string;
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
      paneTab: "live" | "history" | "files" | "models";
      paneView: "list" | "output";
      /** Run id bound to the open Output view so selection changes cannot drift it. */
      outputRunId: string | null;
      paneOpen: boolean;
      /** Selected task id (a run id, or `call:<tool_use_id>`). */
      selectedTask: string | null;
      /** The one `get_run` record the monitor last loaded. */
      runDetail: AgyRunDetail | null;
      /** History tab filter. */
      historyFilter: "all" | "failed";
      /** History tab page, 0 = newest. */
      historyPage: number;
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
  runState?: string;
  cwd?: string;
  error?: string;
  finishedReason?: string;
  files?: { total: number; truncated: boolean; reason?: string; list: AgyChangedFile[] } | null;
  scopeViolation?: boolean;
  output?: { lines: string[]; cutLines: number; cutChars: number; partial: boolean } | null;
};
