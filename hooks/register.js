/**
 * Antigravity MCP Claude Code mod entry point (`hooks/hooks.json` -> `"modules"`).
 *
 * Regions, one job each:
 * - transcript: one quiet line under each AGY task call (`ToolUse`);
 * - AGY Monitor pane (`/agy`): runs (Active/Attention/Completed), selected run
 *   (Activity/Output/Files), and Details (prompt, ids, paths, bridge/model, events);
 * - band above the prompt: aggregate while tasks run, `Open monitor` while closed;
 * - spinner suffix (off by default): the aggregate, nothing more;
 * - motion (on by default): a spinner and shimmer on running work only, never
 *   for screen readers or off the terminal, and no timer when nothing runs.
 *
 * Invariants:
 * - No Node.js APIs, no timers outside `$.clock`, no `$.fs`/`$.process`/`$.http`/`$.env`,
 *   no `classic.*` hooks (clean under `cc-plugin-sec-default@builtin`).
 * - `tool.call` is matched to the 13 Antigravity MCP tools only and never
 *   changes a tool's input (aside from attaching `client_ref` when absent).
 * - `$.mcp.call` reaches read-only `agy_status` and `get_run`, plus `cancel_run`
 *   on an explicit Stop confirmation. The mod never starts, retries or steers work.
 * - Every hook falls back to the engine's own behaviour when it fails.
 */
import {
  AGY_TOOL_RE,
  PANE_ID,
  TASK_TOOLS,
  parseAgyToolName,
  runRecordOf,
  sanitizeText,
  taskLabelFromInput,
  taskPromptFromInput,
  taskTitleFromInput,
} from "./parser.js";
import {
  bumpEpoch,
  clearOutputState,
  clearStopPause,
  currentEpoch,
  fetchStatusSnapshot,
  isStoppedByUser,
  pauseForStop,
  resolveServer,
  startPoller,
  stopPoller,
} from "./poller.js";
import {
  hydrateFaultsFromStore,
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readFreshness,
  readHookFaults,
  readPaneOpen,
  readSnapshot,
  recordCallFinish,
  releaseCall,
  recordCallStart,
  recordHookFault,
  writePaneOpen,
  writeSeenAt,
  writeSessionCwd,
} from "./state.js";
import { callOutcomeOf } from "./store.js";
import { renderAbovePrompt } from "./ui/above-prompt.tsx";
import {
  clearPendingRestore,
  handleScroll,
  openMonitor,
  renderPane,
  renderPlainStatusText,
} from "./ui/monitor.tsx";
import { renderSpinner } from "./ui/spinner.js";
import { renderToolUse } from "./ui/tool-rows.js";
import {
  hydratePrefsFromStore,
  writeDetailOpen,
  writeSearch,
  writeStopConfirm,
  writeStopRequest,
} from "./view-state.ts";

function normalizeOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    showLiveBar: o.show_live_bar !== false,
    showSpinnerBadge: o.show_spinner_badge === true,
    showResultFooter: o.show_result_footer !== false,
    motion: o.motion !== false,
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

const COMMAND_HINT = "[full|refresh]";

async function runMonitorCommand($, e) {
  clearStopPause();
  await Promise.all([hydratePrefsFromStore($), hydrateFaultsFromStore($)]);
  const arg = typeof e.args === "string" ? e.args.trim().toLowerCase() : "";
  // `full` asks for the whole window; `refresh` forces a full-detail probe.
  // The surface decides whether it seats the pane full.
  const wantFull = arg === "full";
  const forceRefresh = arg === "refresh";
  const detail = wantFull || forceRefresh ? "full" : "live";
  const placed = await openMonitor($, {
    full: wantFull,
    forceRefresh,
    detail,
  });
  if (placed && placed.isPlaced) return {};
  // No surface draws panes (`claude -p`): await the requested refresh, then answer in plain text.
  await fetchStatusSnapshot($, {
    detail,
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
        description: "Open the AGY Monitor: runs, activity, output and files",
      },
      { name: "antigravity", description: "Same as /agy: open the AGY Monitor" },
    ]) {
      try {
        // `immediate`: `/agy` opens the monitor mid-turn instead of waiting.
        // Each name registers alone, so a name another command holds leaves the other working.
        await $.command.register({ ...cmd, argumentHint: COMMAND_HINT, immediate: true });
      } catch {
        // Command registration can be unavailable in a restricted host.
      }
    }
    clearPendingRestore();
    clearOutputState();
    await writeSessionCwd($, typeof e.cwd === "string" ? e.cwd : null);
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
      // A new transcript starts from the list: nothing half-open carries over,
      // including a reading position or output stamp from the old one.
      clearPendingRestore();
      clearOutputState();
      await Promise.all([
        writeDetailOpen($, false),
        writeSearch($, { open: false, query: "" }),
        writeStopConfirm($, null),
        writeStopRequest($, null),
      ]);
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
  }).catch((_$, e, next) => next(e));

  on("session.end", async ($, e, next) => {
    bumpEpoch();
    stopPoller($);
    return next(e);
  }).catch((_$, e, next) => next(e));

  // Closing the monitor only hides it: every run goes on.
  on("ui.close", async ($, e, next) => {
    const out = await next(e);
    if (e.id === PANE_ID) {
      await writePaneOpen($, false);
      await writeSeenAt($, await $.clock.now());
    }
    return out;
  }).catch((_$, e, next) => next(e));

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
      const callEpoch = currentEpoch();
      if (!TASK_TOOLS.has(parsedTool.tool)) {
        const out = await next(e);
        if (callEpoch !== currentEpoch() || isStoppedByUser()) return out;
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
      const title = taskTitleFromInput(e);
      const { prompt, promptTruncated } = taskPromptFromInput(e);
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
        ...(title ? { title } : {}),
        ...(prompt ? { prompt, promptTruncated } : {}),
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
        if (callEpoch === currentEpoch()) {
          const { text: rawText, header } = runRecordOf(outcome);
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
          const resolvedEffort = trustedMetaEffort ?? header?.effort ?? requestedEffort;
          let effectiveHeader = header;
          if (trustedMetaRunId) {
            if (header && !header.runId) effectiveHeader = { ...header, runId: trustedMetaRunId };
            else if (!header) effectiveHeader = { runId: trustedMetaRunId };
          }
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
            ...(title ? { title } : {}),
            ...(prompt ? { prompt, promptTruncated } : {}),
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
            ...(header?.tokens === undefined ? {} : { tokens: header.tokens }),
            ...(header?.numTurns === undefined ? {} : { numTurns: header.numTurns }),
            usageIncomplete: Boolean(header?.usageIncomplete),
            ...(header?.readOnly ? { readOnly: header.readOnly } : {}),
            ...(header?.wroteInReadOnlyMode === undefined
              ? {}
              : { wroteInReadOnlyMode: header.wroteInReadOnlyMode }),
            deniedActions: header?.deniedActions ?? 0,
            deniedNames: header?.deniedNames ?? [],
            redactions: header?.redactions ?? 0,
            ...(header?.truncatedFrom === undefined ? {} : { truncatedFrom: header.truncatedFrom }),
            timedOut: Boolean(header?.timedOut),
            ...(header?.failover ? { failover: header.failover } : {}),
            ...(header?.note ? { note: header.note } : {}),
            ...(header?.warning ? { warning: header.warning } : {}),
            ...(header?.resumed === undefined ? {} : { resumed: header.resumed }),
            ...(header?.requestedSession ? { requestedSession: header.requestedSession } : {}),
            ...(header?.fanout ? { fanout: header.fanout } : {}),
          });
          // Refresh outside the call's own time, without clearing an active Stop pause.
          if (callEpoch === currentEpoch() && !isStoppedByUser()) {
            swallow(fetchStatusSnapshot($, { detail: "live", fallbackServer: parsedTool.server }));
            startPoller($, parsedTool.server);
          }
        } else {
          await releaseCall($, e.tool_use_id);
        }
      }
    },
  ).catch(($, e, next, err) => {
    logHookError($, "tool_hook_error", err);
    return next(e);
  });

  // Off by default. Registered only when on, so the host spinner never waits on this plugin.
  if (opts.showSpinnerBadge) {
    on("ui.render", { component: "Spinner" }, ($, e, next) =>
      renderSpinner($, e, next, opts),
    ).catch((_$, e, next) => next(e));
  }
  on(
    "ui.render",
    {
      component: "ToolUse",
      props: {
        tool: AGY_TOOL_RE,
      },
    },
    ($, e, next) => renderToolUse($, e, next, opts),
  ).catch((_$, e, next) => next(e));
  on("ui.render", { component: "AbovePrompt" }, ($, e, next) =>
    renderAbovePrompt($, e, next, opts),
  ).catch((_$, e, next) => next(e));
  on("ui.render", { component: "Pane" }, ($, e, next) => renderPane($, e, next, opts)).catch(
    (_$, e, next) => next(e),
  );
  // The pane's window moved: a person's move pauses following, a plugin move
  // restores a reading position this mod asked for. A hook that fails must
  // still let a readable offset through, or the person could not scroll.
  on("ui.scroll", { requestId: PANE_ID }, ($, e, next) => handleScroll($, e, next)).catch(
    (_$, e, next) => {
      const offset = e?.offset;
      const whole = typeof offset === "number" && Number.isInteger(offset) && offset >= 0;
      return whole ? next(e) : {};
    },
  );
}
