/**
 * Antigravity MCP Claude Code mod entry point (`hooks/hooks.json` -> `"modules"`).
 *
 * Regions, one job each:
 * - transcript: one quiet line under each AGY task call (`ToolUse`, `ToolGroup`);
 * - AGY monitor pane (`/agy`): tasks, selected-task detail, history, files, models;
 * - band above the prompt: aggregate while tasks run, `Open monitor` while closed;
 * - spinner suffix and status line: the aggregate, nothing more.
 *
 * Invariants:
 * - No Node.js APIs, no timers outside `$.clock`, no `$.fs`/`$.process`/`$.http`/`$.env`,
 *   no `classic.*` hooks (clean under `cc-plugin-sec-default@builtin`).
 * - `tool.call` is matched to the 13 Antigravity MCP tools only and never
 *   changes a tool's input.
 * - `$.mcp.call` reaches read-only `agy_status` and `get_run`, plus `set_model`
 *   on a person's press. The mod never starts, cancels or retries agy work.
 * - Every hook falls back to the engine's own behaviour when it fails.
 */
import {
  AGY_TOOL_RE,
  PANE_ID,
  TASK_TOOLS,
  extractTextFromResult,
  parseAgyToolName,
  parseNonceHeader,
  sanitizeText,
  taskLabelFromInput,
} from "./parser.js";
import {
  bumpEpoch,
  clearStopPause,
  fetchStatusSnapshot,
  isStoppedByUser,
  pauseForStop,
  resolveServer,
  startPoller,
  stopPoller,
} from "./poller.js";
import {
  hydrateFaultsFromStore,
  hydratePrefsFromStore,
  normalizeTab,
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readFreshness,
  readHookFaults,
  readPaneOpen,
  readSnapshot,
  recordCallFinish,
  recordCallStart,
  recordHookFault,
  writeOutputRunId,
  writePaneOpen,
  writePaneView,
  writeRunDetail,
  writeSeenAt,
  writePaneTab,
} from "./state.js";
import { callOutcomeOf } from "./store.js";
import { renderAbovePrompt } from "./ui/above-prompt.js";
import { openMonitor, renderPane, renderPlainStatusText } from "./ui/pane.js";
import { renderSpinner } from "./ui/spinner.js";
import { renderToolGroup, renderToolUse } from "./ui/tool-rows.js";

function normalizeOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    showLiveBar: o.show_live_bar !== false,
    showSpinnerBadge: o.show_spinner_badge !== false,
    showResultFooter: o.show_result_footer !== false,
  };
}

function swallow(p) {
  if (p && typeof p.catch === "function") p.catch(() => {});
}

/** What `/agy` answers when opening the monitor itself failed. */
function commandFailed($, _e, _next, err) {
  swallow(
    recordHookFault($, {
      kind: "command_error",
      message: err?.message ?? "monitor command failed",
    }),
  );
  return {
    text: "The AGY monitor could not open. Your conversation and any AGY runs are unaffected.",
  };
}

function logHookError($, kind, err) {
  swallow(recordHookFault($, { kind, message: err?.message ?? `${kind} failed` }));
}

const COMMAND_HINT = "[live|history|files|models|refresh]";

async function runMonitorCommand($, e) {
  clearStopPause();
  await Promise.all([hydratePrefsFromStore($), hydrateFaultsFromStore($)]);
  const arg = typeof e.args === "string" ? e.args.trim().toLowerCase() : "";
  const tab = normalizeTab(arg);
  if (tab) await writePaneTab($, tab);
  const wantFull = arg === "refresh" || tab === "models";
  const forceRefresh = arg === "refresh";
  const placed = await openMonitor($, {
    full: wantFull,
    forceRefresh,
  });
  if (placed && placed.isPlaced) return {};
  // No surface draws panes (`claude -p`): await the requested refresh, then answer in plain text.
  await fetchStatusSnapshot($, {
    detail: wantFull ? "full" : "live",
    userAsked: true,
    ...(forceRefresh ? { forceRefresh: true } : {}),
  });
  const [snapshot, activeCalls, completedCalls, connection, fresh, hookFaults, now] =
    await Promise.all([
      readSnapshot($),
      readActiveCalls($),
      readCompletedCalls($),
      readConnection($),
      readFreshness($),
      readHookFaults($),
      $.clock.now(),
    ]);
  return {
    text: renderPlainStatusText({
      snapshot,
      activeCalls,
      completedCalls,
      connection,
      fresh,
      hookFaults,
      now,
    }),
  };
}

/** What the bridge accepts as a `client_ref`. */
const CLIENT_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;
export function register(on, rawOptions) {
  const opts = normalizeOptions(rawOptions);

  on("session.start", async ($, e, next) => {
    bumpEpoch();
    for (const cmd of [
      {
        name: "agy",
        description: "Open the AGY monitor: Antigravity tasks, history, files and models",
      },
      { name: "antigravity", description: "Same as /agy: open the AGY monitor" },
    ]) {
      try {
        // `immediate`: `/agy` opens the monitor mid-turn instead of waiting.
        // Each name registers alone, so a name another command holds leaves the other working.
        await $.command.register({ ...cmd, argumentHint: COMMAND_HINT, immediate: true });
      } catch {
        // Command registration can be unavailable in a restricted host.
      }
    }
    await Promise.all([hydratePrefsFromStore($), hydrateFaultsFromStore($)]);
    try {
      // A reload can find the monitor still open: take the engine's word for it.
      const panes = await $.ui.panes();
      const isOpen = panes.some((p) => p.id === PANE_ID);
      await writePaneOpen($, isOpen);
      // A reload starts the module over: an open monitor gets its refresh loop back.
      if (isOpen) startPoller($);
    } catch {
      // Hosts without pane listing keep the stored flag.
    }
    await resolveServer($);
    return next(e);
  }).catch(($, e, next, err) => {
    logHookError($, "session_start_error", err);
    return next(e);
  });

  // `/clear`, `/resume`, `/branch`, `/rewind`: drop replies to requests sent
  // before the switch and restore the saved tab.
  on("session.load", async ($, e, next) => {
    const settled = await next(e);
    if (settled && !settled.skip) {
      bumpEpoch();
      await writePaneView($, "list");
      await writeOutputRunId($, null);
      await writeRunDetail($, null);
      await Promise.all([hydratePrefsFromStore($), hydrateFaultsFromStore($)]);
      // bumpEpoch cancelled the pending poll: an open monitor needs its loop back,
      // as session.start gives it, unless the user stopped polling (PR #102 review).
      // Read the stop flag after the await: a session.stop that lands while the
      // pane state is read must win.
      if ((await readPaneOpen($)) && !isStoppedByUser()) startPoller($);
    }
    return settled;
  }).catch(($, e, next, err) => {
    logHookError($, "session_load_error", err);
    return next(e);
  });

  on("session.stop", async ($, e, next) => {
    pauseForStop($);
    return next(e);
  }).catch(($, e, next) => next(e));

  on("session.end", async ($, e, next) => {
    stopPoller($);
    return next(e);
  }).catch(($, e, next) => next(e));

  // Closing the monitor only hides it: every run goes on.
  on("ui.close", async ($, e, next) => {
    const out = await next(e);
    if (e.id === PANE_ID) {
      await writePaneOpen($, false);
      await writeSeenAt($, await $.clock.now());
    }
    return out;
  }).catch(($, e, next) => next(e));

  on("command.run", { command: "agy" }, async ($, e) => runMonitorCommand($, e)).catch(
    commandFailed,
  );
  on("command.run", { command: "antigravity" }, async ($, e) => runMonitorCommand($, e)).catch(
    commandFailed,
  );

  // Literal regex so `claude plugin validate` can audit the matcher. The one change
  // to a task call's input is `client_ref`, added when the caller set none.
  on(
    "tool.call",
    {
      tool: AGY_TOOL_RE,
    },
    async ($, e, next) => {
      const parsedTool = parseAgyToolName(e.tool);
      if (!parsedTool) return next(e);
      if (!TASK_TOOLS.has(parsedTool.tool)) {
        const out = await next(e);
        if (
          parsedTool.tool === "cancel_run" ||
          parsedTool.tool === "steer_run" ||
          parsedTool.tool === "set_model"
        ) {
          swallow(
            fetchStatusSnapshot($, {
              detail: parsedTool.tool === "set_model" ? "full" : "live",
              fallbackServer: parsedTool.server,
              userAsked: true,
            }),
          );
          startPoller($, parsedTool.server);
        }
        return out;
      }

      const startedAt = await $.clock.now();
      const label = taskLabelFromInput(parsedTool.tool, e);
      const inputCwd = typeof e.cwd === "string" && e.cwd ? sanitizeText(e.cwd, 400) : undefined;
      // The call's own id rides along as client_ref, so the bridge reports it on
      // this call's run and the monitor ties the two exactly. A bridge too old to
      // know the argument drops it unread.
      const callerRef = typeof e.client_ref === "string" && e.client_ref ? e.client_ref : undefined;
      const clientRef =
        callerRef ?? (CLIENT_REF_RE.test(e.tool_use_id ?? "") ? e.tool_use_id : undefined);
      await recordCallStart($, {
        toolUseId: e.tool_use_id,
        tool: parsedTool.tool,
        server: parsedTool.server,
        label,
        ...(inputCwd ? { cwd: inputCwd } : {}),
        ...(typeof e.agentId === "string" ? { agentId: e.agentId } : {}),
        ...(typeof e.model === "string" ? { requestedModel: sanitizeText(e.model, 60) } : {}),
        ...(typeof e.effort === "string" ? { requestedEffort: sanitizeText(e.effort, 16) } : {}),
        write: e.write === true,
        ...(clientRef ? { clientRef } : {}),
        startedAt,
      });
      startPoller($, parsedTool.server);

      let outcome;
      let threw = false;
      try {
        outcome = await next(clientRef && !callerRef ? { ...e, client_ref: clientRef } : e);
        return outcome;
      } catch (err) {
        threw = true;
        throw err;
      } finally {
        const finishedAt = await $.clock.now();
        const rawText = outcome
          ? typeof outcome.text === "string" && outcome.text.length > 0
            ? outcome.text
            : extractTextFromResult(outcome.result ?? outcome)
          : "";
        const header = parseNonceHeader(rawText);
        const pluginMeta = outcome?._meta?.["claude/plugins"]?.["antigravity-mcp"];
        const metaRunId =
          pluginMeta?.runId ??
          outcome?.structuredContent?.run_id ??
          outcome?.result?.structuredContent?.run_id;
        const trustedMetaRunId =
          typeof metaRunId === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(metaRunId)
            ? metaRunId
            : undefined;
        const metaEffort = pluginMeta?.effort;
        const trustedMetaEffort =
          typeof metaEffort === "string" && /^[A-Za-z0-9._-]{1,16}$/.test(metaEffort)
            ? metaEffort
            : undefined;
        const requestedEffort =
          typeof e.effort === "string" && e.effort ? sanitizeText(e.effort, 16) : undefined;
        const resolvedEffort = trustedMetaEffort ?? requestedEffort;
        const effectiveHeader =
          header && !header.runId && trustedMetaRunId
            ? { ...header, runId: trustedMetaRunId }
            : !header && trustedMetaRunId
              ? { runId: trustedMetaRunId }
              : header;
        const denied = Boolean(outcome?.deny);
        const isError = threw || denied || Boolean(outcome?.isError);
        const call = callOutcomeOf({ header: effectiveHeader, isError, threw, denied });
        const errorText =
          call.outcome === "error" || call.outcome === "denied"
            ? sanitizeText(
                (header?.error ?? (denied ? outcome.deny : rawText.split(/\r?\n/)[0])) ||
                  "call failed",
                160,
              )
            : header?.error;
        await recordCallFinish($, e.tool_use_id, {
          toolUseId: e.tool_use_id,
          tool: parsedTool.tool,
          label,
          ...((header?.cwd ?? inputCwd) ? { cwd: header?.cwd ?? inputCwd } : {}),
          ...(call.runId ? { runId: call.runId } : {}),
          ...(call.runState ? { runState: call.runState } : {}),
          ...(clientRef ? { clientRef } : {}),
          outcome: call.outcome,
          ...(errorText ? { error: errorText } : {}),
          startedAt,
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          isError,
          write: e.write === true,
          ...(typeof e.model === "string" ? { requestedModel: sanitizeText(e.model, 60) } : {}),
          ...(requestedEffort ? { requestedEffort } : {}),
          ...(header?.model ? { model: header.model } : {}),
          ...(resolvedEffort ? { effort: resolvedEffort } : {}),
          warm: Boolean(header?.warm),
          ...(header?.sessionId ? { sessionId: header.sessionId } : {}),
          ...(header?.tokens !== undefined ? { tokens: header.tokens } : {}),
          usageIncomplete: Boolean(header?.usageIncomplete),
          ...(header?.readOnly ? { readOnly: header.readOnly } : {}),
          ...(header?.wroteInReadOnlyMode !== undefined
            ? { wroteInReadOnlyMode: header.wroteInReadOnlyMode }
            : {}),
          deniedActions: header?.deniedActions ?? 0,
          deniedNames: header?.deniedNames ?? [],
          redactions: header?.redactions ?? 0,
          ...(header?.truncatedFrom !== undefined ? { truncatedFrom: header.truncatedFrom } : {}),
          timedOut: Boolean(header?.timedOut),
          ...(header?.failover ? { failover: header.failover } : {}),
          ...(header?.note ? { note: header.note } : {}),
          ...(header?.fanout ? { fanout: header.fanout } : {}),
        });
        // Refresh outside the call's own time, without clearing an active Stop pause.
        if (!isStoppedByUser()) {
          swallow(fetchStatusSnapshot($, { detail: "live", fallbackServer: parsedTool.server }));
          startPoller($, parsedTool.server);
        }
      }
    },
  ).catch(($, e, next, err) => {
    logHookError($, "tool_hook_error", err);
    return next(e);
  });

  on("ui.render", { component: "Spinner" }, ($, e, next) => renderSpinner($, e, next, opts)).catch(
    ($, e, next) => next(e),
  );
  on(
    "ui.render",
    {
      component: "ToolUse",
      props: {
        tool: AGY_TOOL_RE,
      },
    },
    ($, e, next) => renderToolUse($, e, next, opts),
  ).catch(($, e, next) => next(e));
  on("ui.render", { component: "ToolGroup" }, ($, e, next) =>
    renderToolGroup($, e, next, opts),
  ).catch(($, e, next) => next(e));
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) =>
    renderAbovePrompt($, e, next, opts),
  ).catch(($, e, next) => next(e));
  on("ui.render", { component: "Pane" }, ($, e, next) => renderPane($, e, next)).catch(
    ($, e, next) => next(e),
  );
}
