declare module "claude-code" {
  interface PluginState {
    "antigravity-mcp": {
      activeCalls: Record<
        string,
        {
          toolUseId: string;
          tool: string;
          server: string;
          agentId?: string;
          requestedModel?: string;
          requestedEffort?: string;
          write: boolean;
          startedAt: number;
        }
      >;
      completedCalls: Record<
        string,
        {
          toolUseId: string;
          tool: string;
          startedAt: number;
          finishedAt: number;
          durationMs: number;
          isError: boolean;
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
      snapshot: Record<string, unknown> | null;
      connection: {
        status: "unknown" | "connected" | "unavailable";
        server: string | null;
        reason?: string;
        message?: string;
      };
      paneTab: "live" | "history" | "quota";
      pinnedBar: boolean;
      lastError: string | null;
    };
  }
}
