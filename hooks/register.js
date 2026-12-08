/**
 * Antigravity MCP Claude Code Mod entry point (`hooks/hooks.json` -> `"modules"`).
 *
 * Security & compatibility invariants:
 * - Zero Node.js APIs, zero timers outside `$.clock`, zero `$.fs`/`$.process`/`$.http`/`$.env`.
 * - Zero `classic.*` hooks (works cleanly under `cc-plugin-sec-default@builtin`).
 * - `tool.call` matcher strictly scoped to the 9 Antigravity MCP tools and NEVER
 *   mutates tool inputs (preserves auto-mode approval and leaves WebFetch/Bash untouched).
 * - `$.mcp.call` limited to read-only `agy_status` (plus explicit user-triggered `set_model`).
 */
import {
  PANE_ID,
  extractTextFromResult,
  parseAgyToolName,
  parseNonceHeader,
  sanitizeText,
} from "./parser.js";
import {
  clearStopPause,
  fetchStatusSnapshot,
  pauseForStop,
  resolveServer,
  startPoller,
  stopPoller,
} from "./poller.js";
import {
  hydratePrefsFromStore,
  readActiveCalls,
  readConnection,
  readSnapshot,
  recordCallFinish,
  recordCallStart,
  writePaneTab,
  writePinnedBar,
} from "./state.js";
import { renderAbovePrompt } from "./ui/above-prompt.js";
import { renderPane, renderPlainStatusText } from "./ui/pane.js";
import { renderSpinner } from "./ui/spinner.js";
import { renderToolGroup, renderToolResult, renderToolUse } from "./ui/tool-rows.js";

function normalizeOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    showLiveBar: o.show_live_bar !== false,
    showSpinnerBadge: o.show_spinner_badge !== false,
    showResultFooter: o.show_result_footer !== false,
  };
}

function correlateServerRecord(snapshot, shortTool, header) {
  const recent = Array.isArray(snapshot?.recentRuns) ? snapshot.recentRuns : [];
  if (recent.length === 0) return null;
  if (header?.sessionId) {
    const bySession = recent.find((r) => r.sessionId === header.sessionId && r.tool === shortTool);
    if (bySession) return bySession;
  }
  return recent.find((r) => r.tool === shortTool) ?? null;
}

export function register(on, rawOptions) {
  const opts = normalizeOptions(rawOptions);

  on("session.start", async ($, e, next) => {
    try {
      await $.command.register({
        name: "antigravity",
        description: "Open the Antigravity MCP live telemetry, history, and quota inspector",
        argumentHint: "[live|history|quota|refresh|pin|unpin]",
      });
    } catch {
      // Ignore if command registration is unavailable in a restricted host.
    }
    await hydratePrefsFromStore($);
    await resolveServer($);
    return next(e);
  });

  // Restore saved UI preferences after `/clear`, `/resume`, `/branch`, `/rewind`
  // without relying on `classic.SessionStart` (blocked under cc-plugin-sec-default).
  on("session.load", async ($, e, next) => {
    const settled = await next(e);
    if (settled && !settled.skip) {
      await hydratePrefsFromStore($);
    }
    return settled;
  }).catch(($, e, next) => next(e));

  on("session.stop", async ($, e, next) => {
    pauseForStop($);
    return next(e);
  });

  on("session.end", async ($, e, next) => {
    stopPoller($);
    return next(e);
  });

  on("command.run", { command: "antigravity" }, async ($, e) => {
    clearStopPause();
    await hydratePrefsFromStore($);
    const arg = typeof e.args === "string" ? e.args.trim().toLowerCase() : "";
    if (arg === "pin") {
      await writePinnedBar($, true);
      await fetchStatusSnapshot($, { detail: "live" });
      return { text: "Antigravity MCP status bar pinned above the prompt." };
    }
    if (arg === "unpin") {
      await writePinnedBar($, false);
      return { text: "Antigravity MCP status bar unpinned." };
    }
    if (arg === "live" || arg === "history" || arg === "quota") {
      await writePaneTab($, arg);
    }

    const forceRefresh = arg === "refresh";
    const snapshot = await fetchStatusSnapshot($, { detail: "full", forceRefresh });
    let opened = { isPlaced: false, reason: "no-surface" };
    try {
      opened = await $.ui.open({
        id: PANE_ID,
        title: "Antigravity MCP",
        focus: true,
        closeOnEscape: true,
      });
    } catch {
      opened = { isPlaced: false, reason: "no-surface" };
    }

    if (opened && opened.isPlaced) return {};
    const [activeCalls, connection, now] = await Promise.all([
      readActiveCalls($),
      readConnection($),
      $.clock.now(),
    ]);
    return {
      text: renderPlainStatusText(
        snapshot ?? (await readSnapshot($)),
        activeCalls,
        connection,
        now,
      ),
    };
  });

  // Strictly scoped to the 9 Antigravity MCP tools (literal regex for static
  // `claude plugin validate` auditing); never mutates input args.
  on(
    "tool.call",
    {
      tool: /^mcp__(?:plugin_antigravity[-_]mcp_)?antigravity__(?:delegate|delegate_many|analyze_files|deep_search|web_lookup|adversarial_review|follow_up|set_model|agy_status)$/,
    },
    async ($, e, next) => {
      const parsedTool = parseAgyToolName(e.tool);
      if (!parsedTool) return next(e);
      // Avoid recursing on or polling during status probes themselves.
      if (parsedTool.tool === "agy_status") return next(e);

      const startedAt = await $.clock.now();
      await recordCallStart($, {
        toolUseId: e.tool_use_id,
        tool: parsedTool.tool,
        server: parsedTool.server,
        ...(typeof e.agentId === "string" ? { agentId: e.agentId } : {}),
        ...(typeof e.model === "string" ? { requestedModel: sanitizeText(e.model, 60) } : {}),
        ...(typeof e.effort === "string" ? { requestedEffort: sanitizeText(e.effort, 16) } : {}),
        write: e.write === true,
        startedAt,
      });
      startPoller($, parsedTool.server);

      let outcome;
      let threwError = false;
      try {
        outcome = await next(e);
        return outcome;
      } catch (err) {
        threwError = true;
        throw err;
      } finally {
        const finishedAt = await $.clock.now();
        const rawText = outcome ? extractTextFromResult(outcome.text ?? outcome.result) : "";
        const header = parseNonceHeader(rawText);
        const snapshot = await fetchStatusSnapshot($, {
          detail: parsedTool.tool === "set_model" ? "full" : "live",
          fallbackServer: parsedTool.server,
        });
        const srv = correlateServerRecord(snapshot, parsedTool.tool, header);

        await recordCallFinish($, e.tool_use_id, {
          toolUseId: e.tool_use_id,
          tool: parsedTool.tool,
          startedAt,
          finishedAt,
          durationMs: srv?.durationMs ?? Math.max(0, finishedAt - startedAt),
          isError: threwError || Boolean(outcome?.isError) || Boolean(outcome?.deny),
          ...((srv?.model ?? header?.model) ? { model: srv?.model ?? header?.model } : {}),
          ...(srv?.effort ? { effort: srv.effort } : {}),
          warm: Boolean(srv?.warm ?? header?.warm),
          ...((srv?.sessionId ?? header?.sessionId)
            ? { sessionId: srv?.sessionId ?? header?.sessionId }
            : {}),
          ...((srv?.usage?.totalTokens ?? header?.tokens) !== undefined
            ? { tokens: srv?.usage?.totalTokens ?? header?.tokens }
            : {}),
          ...(srv?.usage?.inputTokens !== undefined ? { inputTokens: srv.usage.inputTokens } : {}),
          ...(srv?.usage?.outputTokens !== undefined
            ? { outputTokens: srv.usage.outputTokens }
            : {}),
          ...(srv?.usage?.thinkingTokens !== undefined
            ? { thinkingTokens: srv.usage.thinkingTokens }
            : {}),
          ...(srv?.usage?.cacheReadTokens !== undefined
            ? { cacheReadTokens: srv.usage.cacheReadTokens }
            : {}),
          ...(srv?.numTurns !== undefined ? { numTurns: srv.numTurns } : {}),
          usageIncomplete: Boolean((srv && srv.usageKnown === false) || header?.usageIncomplete),
          ...((srv?.readOnly ?? header?.readOnly)
            ? { readOnly: srv?.readOnly ?? header?.readOnly }
            : {}),
          ...((srv?.wroteInReadOnlyMode ?? header?.wroteInReadOnlyMode) !== undefined
            ? { wroteInReadOnlyMode: srv?.wroteInReadOnlyMode ?? header?.wroteInReadOnlyMode }
            : {}),
          deniedActions: srv?.deniedActions ?? header?.deniedActions ?? 0,
          deniedNames: srv?.deniedNames ?? header?.deniedNames ?? [],
          redactions: srv?.redactions ?? header?.redactions ?? 0,
          ...((srv?.truncatedFrom ?? header?.truncatedFrom) !== undefined
            ? { truncatedFrom: srv?.truncatedFrom ?? header?.truncatedFrom }
            : {}),
          timedOut: Boolean(srv?.status === "timed_out" || header?.timedOut),
          ...(header?.failover ? { failover: header.failover } : {}),
          ...((srv?.note ?? header?.note) ? { note: srv?.note ?? header?.note } : {}),
          ...((srv?.fanout ?? header?.fanout)
            ? {
                fanout: {
                  answered: (srv?.fanout ?? header?.fanout).answered,
                  total: (srv?.fanout ?? header?.fanout).total,
                },
              }
            : {}),
        });
      }
    },
  ).catch(($, e, next) => next(e));

  on("ui.render", { component: "Spinner" }, ($, e, next) => renderSpinner($, e, next, opts));
  on(
    "ui.render",
    {
      component: "ToolUse",
      props: {
        tool: /^mcp__(?:plugin_antigravity[-_]mcp_)?antigravity__(?:delegate|delegate_many|analyze_files|deep_search|web_lookup|adversarial_review|follow_up|set_model|agy_status)$/,
      },
    },
    ($, e, next) => renderToolUse($, e, next, opts),
  );
  on(
    "ui.render",
    {
      component: "ToolResult",
      props: {
        tool: /^mcp__(?:plugin_antigravity[-_]mcp_)?antigravity__(?:delegate|delegate_many|analyze_files|deep_search|web_lookup|adversarial_review|follow_up|set_model|agy_status)$/,
      },
    },
    ($, e, next) => renderToolResult($, e, next, opts),
  );
  on("ui.render", { component: "ToolGroup" }, ($, e, next) => renderToolGroup($, e, next, opts));
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) =>
    renderAbovePrompt($, e, next, opts),
  );
  on("ui.render", { component: "Pane" }, ($, e, next) => renderPane($, e, next));
}
