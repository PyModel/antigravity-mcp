/**
 * The AGY monitor: a `Pane` drawn beside or above the conversation.
 *
 * Layout, top to bottom (two cells of side padding where width allows):
 *   AGY antigravity-mcp 2.2.0 | agy 1.4          identity
 *   connected | live | updated 2s ago            transport and freshness
 *   1 Live  2 History  3 Files  4 Models        tabs (digits select)
 *   ...tab body...                               sized to bodyColumns/bodyRows
 *   i Inspect  o Output  r Refresh  c Close      actions (Back is b)
 *
 * Esc hands the keyboard back to the prompt and leaves the monitor up;
 * Close (c) is the one control that takes it down.
 *
 * Render reads state only; every press writes state or starts I/O outside
 * the drawing. Opening or refreshing never submits work, and closing the
 * pane cancels nothing. A drawing failure falls back to a one-line notice.
 */
import { PANE_ID, displayWidth, formatElapsed, sanitizeText, truncateCols } from "../parser.js";
import {
  clearStopPause,
  currentEpoch,
  fetchRunDetail,
  fetchStatusSnapshot,
  scheduleAnimFrame,
  startPoller,
  STALE_AFTER_MS,
  switchDefaultModel,
} from "../poller.js";
import {
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readEvents,
  readFreshness,
  readHistoryFilter,
  readHistoryPage,
  readHookFaults,
  readOutputRunId,
  readPaneTab,
  readPaneView,
  readRunDetail,
  readSelectedTask,
  readSnapshot,
  writeHistoryFilter,
  writeHistoryPage,
  writeOutputRunId,
  writePaneTab,
  writePaneOpen,
  writeSeenAt,
  writePaneView,
  writeSelectedTask,
} from "../state.js";
import { buildTasks, freshnessOf, resolveSelection, summarize, summaryText } from "../store.js";
import { connectionWords, identityLine, taskTitle } from "./look.js";
import { filesBody, historyBody, liveBody, modelsBody, outputBody } from "./pane-tabs.js";
import { shimmerNodes, spinnerNode, SPINNER_WIDTH } from "./shimmer.js";

export const PANE_TITLE = "AGY monitor";
/** Columns the monitor asks for when docked; the surface may grant fewer. */
export const PANE_COLUMNS = 64;
/** Body rows it asks for when seated inline above the prompt. */
export const PANE_ROWS = 8;

const TABS = [
  { id: "live", label: "Live", short: "Live", tiny: "L", hotkey: "1" },
  { id: "history", label: "History", short: "Hist", tiny: "H", hotkey: "2" },
  { id: "files", label: "Files", short: "File", tiny: "F", hotkey: "3" },
  { id: "models", label: "Models", short: "Mdl", tiny: "M", hotkey: "4" },
];

function swallow(p) {
  if (p && typeof p.catch === "function") p.catch(() => {});
}

/** Opens (or refocuses) the monitor and starts a refresh; never submits work. */
export async function openMonitor($, opts = {}) {
  clearStopPause();
  const placed = await $.ui
    .open({
      id: PANE_ID,
      title: PANE_TITLE,
      focus: true,
      columns: PANE_COLUMNS,
      rows: PANE_ROWS,
    })
    .catch(() => ({ isPlaced: false, reason: "no-surface" }));
  if (!placed?.isPlaced) return placed;
  await writePaneOpen($, true);
  await writeSeenAt($, await $.clock.now());
  swallow(
    fetchStatusSnapshot($, {
      detail: opts.full ? "full" : "live",
      userAsked: true,
      ...(opts.forceRefresh ? { forceRefresh: true } : {}),
    }),
  );
  startPoller($);
  return placed;
}

function actionsFor($, ctx) {
  const runId = ctx.selected?.runId;
  return {
    select: async (id) => {
      await writeSelectedTask($, id);
    },
    tab: async (id) => {
      await writePaneTab($, id);
      if (id === "files" && runId) swallow(fetchRunDetail($, runId, "record"));
      if (id === "models" && (!ctx.snapshot?.models || !ctx.snapshot?.quota)) {
        swallow(fetchStatusSnapshot($, { detail: "full", userAsked: true }));
      }
    },
    inspect: async () => {
      if (!runId) return;
      await writeSelectedTask($, ctx.selected.id);
      await writePaneTab($, "files");
      swallow(fetchRunDetail($, runId, "record"));
    },
    output: async () => {
      if (!runId) return;
      await writeSelectedTask($, ctx.selected.id);
      await writeOutputRunId($, runId);
      await writePaneView($, "output");
      swallow(fetchRunDetail($, runId, "output"));
    },
    back: async () => {
      await writePaneView($, "list");
    },
    refresh: async () => {
      clearStopPause();
      const targetOutputId = ctx.outputRunId ?? runId;
      if (ctx.view === "output" && targetOutputId) {
        swallow(fetchRunDetail($, targetOutputId, "output"));
        return;
      }
      if (ctx.tab === "files" && runId) swallow(fetchRunDetail($, runId, "record"));
      swallow(
        fetchStatusSnapshot($, {
          detail: ctx.tab === "models" ? "full" : "live",
          forceRefresh: ctx.tab === "models",
          userAsked: true,
        }),
      );
      startPoller($);
    },
    setModel: async (id) => {
      swallow(switchDefaultModel($, id));
    },
    toggleFilter: async () => {
      await writeHistoryFilter($, ctx.historyFilter === "failed" ? "all" : "failed");
    },
    page: async (n) => {
      await writeHistoryPage($, n);
    },
    // Closes the view only: every run goes on, and /agy brings it back.
    close: async () => {
      await $.ui.close({ id: PANE_ID });
      await writePaneOpen($, false);
      await writeSeenAt($, await $.clock.now());
    },
  };
}

function tabsRow(ctx) {
  const tiny = ctx.cols < 30;
  const short = !tiny && ctx.cols < 48;
  return ctx.Box({
    flexDirection: "row",
    columnGap: tiny ? (ctx.cols >= 20 ? 1 : 0) : short ? 1 : 2,
    children: TABS.map((t) => {
      const isOrigin = ctx.tab === t.id;
      const on = isOrigin && ctx.view === "list";
      return ctx.Button({
        key: `agy-tab-${t.id}`,
        hotkey: t.hotkey,
        plain: true,
        onPress: () => ctx.act.tab(t.id),
        children: [
          ctx.Text({
            bold: on,
            // Keep the origin tab underlined in Output view so Back has clear wayfinding.
            underline: isOrigin,
            dimColor: !on,
            children: [tiny ? t.tiny : short ? t.short : t.label],
          }),
        ],
      });
    }),
  });
}

function identityRow(ctx) {
  if (ctx.isActive && !ctx.isScreenReader) {
    const prefixCols = SPINNER_WIDTH + 4;
    return ctx.Box({
      flexDirection: "row",
      children: [
        spinnerNode(ctx.Text, ctx.now, " "),
        ...shimmerNodes(ctx.Text, "AGY", ctx.now, { bold: true, spanCols: 3 }),
        ctx.Text({ children: [" "] }),
        ctx.Text({
          dimColor: true,
          wrap: "truncate-end",
          children: [
            truncateCols(identityLine(ctx.snapshot, ctx.sep), Math.max(4, ctx.cols - prefixCols)),
          ],
        }),
      ],
    });
  }
  return ctx.Box({
    flexDirection: "row",
    children: [
      ctx.Text({ bold: true, children: ["AGY "] }),
      ctx.Text({
        dimColor: true,
        wrap: "truncate-end",
        children: [truncateCols(identityLine(ctx.snapshot, ctx.sep), Math.max(4, ctx.cols - 4))],
      }),
    ],
  });
}

function statusRow(ctx) {
  const conn = connectionWords(ctx.connection);
  const fresh = freshnessOf(ctx.fresh, ctx.now, STALE_AFTER_MS);
  const sep = ctx.sep;
  const sepW = displayWidth(sep);
  const connText = truncateCols(conn.word, ctx.cols);
  const parts = [ctx.Text({ color: conn.color, children: [connText] })];
  let used = displayWidth(connText);
  const add = (text, props = {}, maxRoom = Infinity) => {
    const room = Math.min(maxRoom, ctx.cols - used - sepW);
    if (room < 4) return;
    const t = truncateCols(text, room);
    if (!t) return;
    parts.push(
      ctx.Text({ dimColor: true, children: [sep] }),
      ctx.Text({ ...props, children: [t] }),
    );
    used += displayWidth(t) + sepW;
  };
  if (ctx.connection?.status === "unavailable") {
    add(conn.hint, { dimColor: true });
  } else {
    add(fresh.word, { color: fresh.color });
    const ageText =
      fresh.age !== undefined
        ? fresh.word === "live" || fresh.word === "refreshing"
          ? `updated ${formatElapsed(fresh.age)} ago`
          : `last update ${formatElapsed(fresh.age)} ago`
        : null;
    // Say why a refresh failed while reserving room for the last-update age when both fit.
    if (fresh.word === "Refresh failed" && ctx.fresh?.error) {
      const ageNeed = ageText ? displayWidth(ageText) + sepW : 0;
      const errMax =
        ageNeed > 0 && ctx.cols - used - sepW - ageNeed >= 12
          ? ctx.cols - used - sepW - ageNeed
          : Infinity;
      add(sanitizeText(ctx.fresh.error, 200), { color: "error" }, errMax);
    }
    if (ageText) add(ageText, { dimColor: true });
  }
  return ctx.Box({ flexDirection: "row", children: parts });
}

function actionsRow(ctx) {
  const buttons = [];
  const hasRun = Boolean(ctx.selected?.runId);
  const micro = ctx.cols < 19;
  const tiny = !micro && ctx.cols < 30;
  const compact = !micro && !tiny && ctx.cols < 44;
  const lbl = (full, comp, tin, mic) => (micro ? mic : tiny ? tin : compact ? comp : full);
  if (ctx.view === "output") {
    buttons.push(
      ctx.Button({
        key: "agy-back",
        label: lbl("Back", "Back", "Bk", "B"),
        hotkey: "b",
        plain: true,
        onPress: ctx.act.back,
      }),
    );
  } else if (hasRun) {
    buttons.push(
      ctx.Button({
        key: "agy-inspect",
        label: lbl("Inspect", "Info", "In", "I"),
        hotkey: "i",
        plain: true,
        onPress: ctx.act.inspect,
      }),
      ctx.Button({
        key: "agy-output",
        label: lbl("Output", "Out", "Ou", "O"),
        hotkey: "o",
        plain: true,
        onPress: ctx.act.output,
      }),
    );
  }
  buttons.push(
    ctx.Button({
      key: "agy-refresh",
      label: lbl("Refresh", "Ref", "Rf", "R"),
      hotkey: "r",
      plain: true,
      onPress: ctx.act.refresh,
    }),
    ctx.Button({
      key: "agy-close",
      label: lbl("Close", "Close", "X", "C"),
      hotkey: "c",
      plain: true,
      onPress: ctx.act.close,
    }),
  );
  const colGap = micro ? 0 : tiny ? (ctx.cols >= 22 ? 1 : 0) : ctx.cols < 48 ? 1 : 2;
  return ctx.Box({ flexDirection: "row", columnGap: colGap, children: buttons });
}

/** The desktop app's minimized seat: a glance, no controls. */
function widget(ctx) {
  const summary = ctx.summary ?? summarize(ctx.tasks);
  const text = summaryText(summary);
  const headline = text ? `AGY ${text}` : "AGY idle";
  const header =
    ctx.isActive && !ctx.isScreenReader && ctx.cols >= 6
      ? ctx.Box({
          flexDirection: "row",
          children: [
            spinnerNode(ctx.Text, ctx.now, " "),
            ...shimmerNodes(ctx.Text, truncateCols(headline, ctx.cols - SPINNER_WIDTH), ctx.now, {
              bold: true,
            }),
          ],
        })
      : ctx.Text({ bold: true, children: [truncateCols(headline, ctx.cols)] });
  const lines = [header];
  if (summary.newest) {
    lines.push(
      ctx.Text({ dimColor: true, children: [truncateCols(taskTitle(summary.newest), ctx.cols)] }),
    );
  }
  return ctx.Box({ flexDirection: "column", children: lines });
}

/** First release whose `Box` takes `overflowY: "scroll"` in a Pane. */
const BODY_SCROLL_SINCE = [2, 1, 337];

let cachedScrollEpoch = -1;
let cachedScrollValue = false;

/**
 * Whether this host scrolls the pane body. Older supported hosts (2.1.287+)
 * draw the body at its full height, so the body must fit the row budget there.
 * A host too old for `$.session.version` is older than nested scrolling.
 */
async function hostScrollsBody($) {
  const ep = currentEpoch();
  if (cachedScrollEpoch === ep) return cachedScrollValue;
  let version;
  try {
    version = (await $.session.version())?.version;
  } catch {
    cachedScrollEpoch = ep;
    cachedScrollValue = false;
    return false;
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof version === "string" ? version : "");
  let result = false;
  if (parts) {
    result = true;
    for (let i = 0; i < 3; i++) {
      const n = Number(parts[i + 1]);
      if (n !== BODY_SCROLL_SINCE[i]) {
        result = n > BODY_SCROLL_SINCE[i];
        break;
      }
    }
  }
  cachedScrollEpoch = ep;
  cachedScrollValue = result;
  return result;
}

/** Without body scrolling, cut the body to its rows and say what was cut. */
export function fitBody(ctx, body) {
  if (ctx.scrollable || body.length <= ctx.budget) return body;
  // The notice takes the last row, even when it is the only one.
  const keep = Math.max(0, ctx.budget - 1);
  return [
    ...body.slice(0, keep),
    ctx.Text({
      dimColor: true,
      wrap: "truncate-end",
      children: [
        truncateCols(`... ${body.length - keep} more row(s); a taller pane shows them`, ctx.cols),
      ],
    }),
  ];
}

async function drawPane($, e) {
  const { Box, Text, Button } = $.ui.resolve(e);
  const bodyCols = Math.max(
    16,
    typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : PANE_COLUMNS,
  );
  const rows = Math.max(
    4,
    typeof e.props.scroll?.bodyRows === "number" ? e.props.scroll.bodyRows : 20,
  );

  const [
    tab,
    view,
    snapshot,
    activeCalls,
    completedCalls,
    connection,
    fresh,
    now,
    info,
    scrollable,
  ] = await Promise.all([
    readPaneTab($),
    readPaneView($),
    readSnapshot($),
    readActiveCalls($),
    readCompletedCalls($),
    readConnection($),
    readFreshness($),
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
    hostScrollsBody($),
  ]);
  const needOutput = view === "output";
  const needDetail = needOutput || tab === "files";
  const needLive = !needOutput && tab === "live";
  const needHistory = !needOutput && tab === "history";
  const needSelection = needOutput || tab !== "models";
  let outputRunId = null;
  let selectedId = null;
  let events = {};
  let detail = null;
  let historyFilter = "all";
  let historyPage = 0;
  let hookFaults = [];
  if (needOutput || needSelection || needLive || needDetail || needHistory) {
    [outputRunId, selectedId, events, detail, historyFilter, historyPage, hookFaults] =
      await Promise.all([
        needOutput ? readOutputRunId($) : null,
        needSelection ? readSelectedTask($) : null,
        needLive ? readEvents($) : {},
        needDetail ? readRunDetail($) : null,
        needHistory ? readHistoryFilter($) : "all",
        needHistory ? readHistoryPage($) : 0,
        needLive ? readHookFaults($) : [],
      ]);
  }
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const selected = resolveSelection(tasks, selectedId);
  const summary = summarize(tasks);
  const f = freshnessOf(fresh, now, STALE_AFTER_MS);
  const transportBroken =
    connection?.status === "unavailable" ||
    f.word === "Refresh timed out" ||
    f.word === "Refresh failed";
  const isActive = summary.active > 0 && !transportBroken;
  const isScreenReader = Boolean(info?.isScreenReader);
  if (isActive && !isScreenReader) scheduleAnimFrame($);
  const framed = e.props.placement === "dock" && bodyCols >= 56 && rows >= 18 && !isScreenReader;
  const pad = framed ? 1 : bodyCols >= 60 ? 2 : bodyCols >= 44 ? 1 : 0;
  const cols = bodyCols - pad * 2 - (framed ? 2 : 0);
  // Clean whitespace breathing room between header, body and actions when tall.
  const gap = rows >= 14 ? 1 : 0;
  const ctx = {
    Box,
    Text,
    Button,
    cols,
    rows,
    now,
    isScreenReader,
    summary,
    isActive,
    sep: isScreenReader ? ", " : " | ",
    tab,
    view,
    outputRunId,
    tasks,
    selected,
    snapshot,
    connection,
    fresh,
    events,
    detail,
    historyFilter,
    historyPage,
    hookFaults,
    scrollable,
    budget: Math.max(1, rows - 4 - gap * 2 - (framed ? 2 : 0)),
  };
  ctx.act = actionsFor($, ctx);

  if (e.props.placement === "widget") return widget(ctx);

  const body =
    view === "output"
      ? outputBody(ctx)
      : tab === "history"
        ? historyBody(ctx)
        : tab === "files"
          ? filesBody(ctx)
          : tab === "models"
            ? modelsBody(ctx)
            : liveBody(ctx);

  const spacer = () => (gap ? [Text({ children: [" "] })] : []);
  return Box({
    flexDirection: "column",
    paddingX: pad,
    ...(framed
      ? {
          borderStyle: "single",
          borderColor: "promptBorder",
          borderDimColor: true,
        }
      : {}),
    children: [
      identityRow(ctx),
      statusRow(ctx),
      tabsRow(ctx),
      ...spacer(),
      ...(scrollable
        ? [Box({ flexDirection: "column", overflowY: "scroll", children: body })]
        : fitBody(ctx, body)),
      ...spacer(),
      actionsRow(ctx),
    ],
  });
}

export async function renderPane($, e, next) {
  if (e.requestId !== PANE_ID) return next(e);
  try {
    return await drawPane($, e);
  } catch (err) {
    const { Text } = $.ui.resolve(e);
    return Text({
      dimColor: true,
      children: [
        truncateCols(
          `AGY monitor could not draw (${sanitizeText(err?.message ?? String(err), 80)}). Your conversation is unaffected; /agy reopens it.`,
          typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 60,
        ),
      ],
    });
  }
}

/** Plain-text status for `/agy` where no surface draws panes (`claude -p`). */
export function renderPlainStatusText({
  snapshot,
  activeCalls,
  completedCalls,
  connection,
  fresh,
  hookFaults,
  now,
}) {
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh?.observedAt ?? fresh?.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const conn = connectionWords(connection);
  const f = freshnessOf(fresh, now, STALE_AFTER_MS);
  const lines = [`AGY monitor | ${conn.word} | ${f.word}`];
  const summary = summaryText(summarize(tasks));
  lines.push(summary ? `active: ${summary}` : "active: none");
  for (const t of [...tasks.active, ...tasks.finished].slice(0, 10)) {
    lines.push(`- ${t.runId ?? "(no run id)"} ${t.tool} ${t.state}: ${taskTitle(t)}`);
  }
  const refused = Array.isArray(tasks.refused) ? tasks.refused : [];
  if (refused.length > 0) {
    const reason = refused.find((r) => r.error)?.error;
    const head = `not started: ${refused.length} ${refused.length === 1 ? "call" : "calls"}`;
    lines.push(reason ? `${head} (${sanitizeText(reason, 160)})` : head);
  }
  const faults = Array.isArray(hookFaults) ? hookFaults : [];
  if (faults.length > 0) {
    lines.push("recent hook faults:");
    for (const fault of faults.slice(-3).reverse()) {
      const repeat = fault.count > 1 ? ` (x${fault.count})` : "";
      lines.push(`- [${fault.kind}] ${sanitizeText(fault.message, 140)}${repeat}`);
    }
  }
  return lines.join("\n");
}
