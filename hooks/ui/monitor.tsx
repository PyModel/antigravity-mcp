/**
 * AGY Monitor: the pane that supervises parallel Antigravity runs.
 *
 * Order inside the pane, top to bottom:
 *   AGY · <project>            connection and last sync
 *   Active / Attention / Completed
 *   the run list (short name, state, elapsed)
 *   the selected run: Activity / Output / Files, and Details
 *   the actions that fit the moment
 *
 * Render reads state only. Presses write view state or start I/O outside the
 * drawing, and a drawing failure falls back to one honest line.
 */
import type {
  EngineInterface,
  RenderInput,
  RenderNode,
  RenderSurface,
  UiScrollInput,
} from "claude-code";
import { requestStopRun } from "../backend.ts";
import {
  clipCols,
  displayWidth,
  PANE_ID,
  PLUGIN_NAME,
  sanitizeText,
  truncateCols,
} from "../parser.js";
import {
  clearStopPause,
  currentEpoch,
  fetchRunDetail,
  fetchStatusSnapshot,
  isStoppedByUser,
  resetOutputFetch,
  resolvedRunId,
  STALE_AFTER_MS,
  startPoller,
} from "../poller.js";
import {
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readEvents,
  readFreshness,
  readHookFaults,
  readRunDetail,
  readSessionCwd,
  readSnapshot,
  writePaneOpen,
  writeSeenAt,
} from "../state.js";
import {
  ACTIVE_STATES,
  attentionRuns,
  buildTasks,
  freshnessOf,
  resolveSelection,
} from "../store.js";
import {
  readDetailOpen,
  readFilter,
  readListPage,
  readHelpOpen,
  readOutputReading,
  readSearch,
  readSelectedTask,
  readStopConfirm,
  readStopRequest,
  readView,
  savePrefsToStore,
  writeDetailOpen,
  writeFilter,
  writeListPage,
  writeHelpOpen,
  writeOutputReading,
  writeSearch,
  writeSelectedTask,
  writeStopConfirm,
  writeStopRequest,
  writeView,
  type MonitorFilter,
  type MonitorView,
} from "../view-state.ts";
import type { Actions, Ctx, SearchTarget } from "./context.ts";
import { connectionWords, runTitle } from "./look.js";
import { selectedRun, selectedRunFixedRows } from "./run-detail.tsx";
import { filtersRow, runsList } from "./runs-list.tsx";
import { baseName, blank, dim, hotkeyFor, line, rule, type Ui } from "./ui.ts";

export const PANE_TITLE = "AGY Monitor";
/** Columns the monitor asks for when docked; the surface may grant fewer. */
export const PANE_COLUMNS = 64;
/** Body rows it asks for when seated inline above the prompt. */
export const PANE_ROWS = 8;

/** The `ui.render` input for this plugin's pane, on whichever surface draws it. */
type PaneEvent = RenderInput<"Pane", RenderSurface>;
type PaneNext = (e: PaneEvent) => unknown;

/** What `ui.scroll` carries that this mod reads; the engine pins the rest. */
type ScrollEvent = UiScrollInput;
type ScrollNext = (e: ScrollEvent) => unknown;

function swallow(p: Promise<unknown> | undefined) {
  if (p && typeof p.catch === "function") p.catch(() => {});
}

/** A reading position to restore on the next plugin scroll, keyed by run. */
let pendingRestore: { runId: string; offset: number } | null = null;

/** Drops a restore that belongs to a transcript that is gone. */
export function clearPendingRestore(): void {
  pendingRestore = null;
}

export async function restoreReading($: EngineInterface, runId: string) {
  const reading = (await readOutputReading($, runId))[runId];
  if (!reading || reading.follow) return;
  if (reading.offset === 0) {
    if (pendingRestore?.runId === runId) pendingRestore = null;
    try {
      await $.ui.scroll({ in: PANE_ID, to: "start" });
    } catch {
      // A surface without a scrollable pane moves nothing.
    }
    return;
  }
  const token = { runId, offset: reading.offset };
  pendingRestore = token;
  try {
    await $.ui.scroll({ in: PANE_ID, to: "end" });
  } catch {
    // A surface without a scrollable pane moves nothing.
  } finally {
    if (pendingRestore === token) pendingRestore = null;
  }
}

/** Loads Output for `target`, then restores its saved reading offset once populated. */
function loadAndRestoreOutput($: EngineInterface, target: string) {
  swallow(
    fetchRunDetail($, target, "output").then(async (loaded) => {
      if (!loaded) return;
      const [curView, snapshot] = await Promise.all([readView($), readSnapshot($)]);
      if (curView !== "output") return;
      if ((await resolvedRunId($, snapshot)) !== target) return;
      await restoreReading($, target);
    }),
  );
}

function actionsFor($: EngineInterface, ctx: Omit<Ctx, "act">): Actions {
  const selected = ctx.selected;
  const runId = selected?.runId;
  return {
    select: async (id) => {
      await writeSelectedTask($, id);
      if (!ctx.roomy) await writeDetailOpen($, true);
      resetOutputFetch();
      // A row without a run id yet (an in-flight call) has nothing to load.
      const target = ctx.tasks.byId.get(id)?.runId;
      if (ctx.stopConfirm && ctx.stopConfirm !== target) {
        await writeStopConfirm($, null);
      }
      if (target) {
        if (ctx.view === "output") loadAndRestoreOutput($, target);
        if (ctx.view === "files" || ctx.view === "details") {
          swallow(fetchRunDetail($, target, "record"));
        }
      }
    },
    setFilter: async (filter: MonitorFilter) => {
      if (ctx.stopConfirm) await writeStopConfirm($, null);
      await writeFilter($, filter);
      await savePrefsToStore($, filter);
    },
    page: async (page: number) => {
      await writeListPage($, page);
    },
    setView: async (view: MonitorView) => {
      await writeView($, view);
      if (selected) await writeDetailOpen($, true);
      if (ctx.search.open || ctx.search.query) {
        await writeSearch($, { open: false, query: "" });
      }
      if (!runId) return;
      resetOutputFetch();
      if (view === "output") loadAndRestoreOutput($, runId);
      if (view === "files" || view === "details") swallow(fetchRunDetail($, runId, "record"));
    },
    backToList: async () => {
      await writeDetailOpen($, false);
    },
    openSearch: async () => {
      if (selected && ctx.searchTarget !== "runs") await writeDetailOpen($, true);
      await writeSearch($, { open: true });
    },
    commitSearch: async (query?: string) => {
      await writeSearch($, query !== undefined ? { open: false, query } : { open: false });
    },
    clearSearch: async () => {
      await writeSearch($, { open: false, query: "" });
    },
    setQuery: async (query) => {
      await writeSearch($, { query });
      if (ctx.searchTarget === "runs" && ctx.listPage > 0) {
        await writeListPage($, 0);
      }
    },
    toggleFollow: async () => {
      if (!runId) return;
      const reading = (await readOutputReading($, runId))[runId];
      if (reading && !reading.follow) {
        await writeOutputReading($, runId, {
          follow: true,
          frozenLines: null,
          pendingNew: 0,
          pendingExact: true,
        });
        resetOutputFetch();
        swallow(fetchRunDetail($, runId, "output"));
        return;
      }
      const shown = ctx.detail?.runId === runId ? (ctx.detail.output?.lines ?? []) : [];
      await writeOutputReading($, runId, {
        follow: false,
        frozenLines: shown,
        pendingNew: 0,
        pendingExact: true,
      });
    },
    askStop: async () => {
      if (!runId) return;
      const pending = await readStopRequest($);
      if (pending) {
        if (pending.runId === runId) {
          if (!pending.error) {
            $.ui.toast("Stop already requested for this run");
            return;
          }
          await writeStopRequest($, null);
        } else {
          // One in-flight stop at a time; a failed or settled request clears cleanly.
          const other = ctx.tasks.byId.get(pending.runId);
          if (!pending.error && other && ACTIVE_STATES.has(other.state)) {
            $.ui.toast("Waiting for another run's stop request to finish");
            return;
          }
          await writeStopRequest($, null);
        }
      }
      if (selected) await writeDetailOpen($, true);
      await writeStopConfirm($, runId);
    },
    confirmStop: async () => {
      if (!runId) return;
      await writeStopConfirm($, null);
      const requestedAt = await $.clock.now();
      await writeStopRequest($, { runId, requestedAt });
      const outcome = await requestStopRun($, runId);
      const current = await readStopRequest($);
      // A newer request or a settled outcome owns the record now.
      if (!current || current.runId !== runId || current.requestedAt !== requestedAt) return;
      if (!outcome.ok) {
        await writeStopRequest($, { runId, requestedAt, error: outcome.error });
        return;
      }
      // A person's Stop during the request ends the polling loop: do not restart it.
      if (isStoppedByUser()) return;
      // The run's outcome is the bridge's to report: a status poll settles it.
      swallow(fetchStatusSnapshot($, { detail: "live", userAsked: true }));
      startPoller($);
    },
    cancelStop: async () => {
      await writeStopConfirm($, null);
    },
    copyPath: async (path, surface) => {
      try {
        const res = await $.ui.copy({ text: path, ...(surface ? { surface } : {}) });
        if (res?.isCopied) $.ui.toast(`Copied ${baseName(path)}`);
        else $.ui.toast("Could not copy path on this surface");
      } catch {
        $.ui.toast("Could not copy path on this surface");
      }
    },
    toggleHelp: async () => {
      await writeHelpOpen($, !ctx.helpOpen);
    },
  };
}

/** `AGY · POS Rail` on the left, connection and last sync on the right. */
function headerRow(ctx: Ctx) {
  const { ui, cols } = ctx;
  const conn = connectionWords(ctx.connection);
  const dot = ctx.connection.status === "connected" ? "●" : "○";
  const sec =
    ctx.freshLook.age === undefined ? null : Math.max(0, Math.round(ctx.freshLook.age / 1000));
  const sync = sec === null ? ctx.freshLook.word : `last sync ${sec}s ago`;
  // A healthy sync stays quiet; anything else says so in words.
  const healthy = ctx.freshLook.word === "live" || ctx.freshLook.word === "refreshing";
  let freshness = healthy ? sync : `${ctx.freshLook.word} · ${sync}`;
  let connText = `${dot} ${conn.word}`;
  let freshSeg = ` · ${freshness}`;
  if (displayWidth(connText) + displayWidth(freshSeg) > cols - 5) {
    freshness = sec === null ? ctx.freshLook.word : healthy ? `${sec}s` : ctx.freshLook.word;
    freshSeg = ` · ${freshness}`;
  }
  if (displayWidth(connText) + displayWidth(freshSeg) > cols - 5) {
    freshSeg = "";
    connText = clipCols(connText, Math.max(4, cols - 5));
  }
  const rightW = displayWidth(connText) + displayWidth(freshSeg);
  const leftRaw = ctx.project ? `AGY · ${ctx.project}` : "AGY";
  const left = truncateCols(leftRaw, Math.max(3, cols - rightW - 1));
  return ui.Box({
    flexDirection: "row",
    justifyContent: "space-between",
    columnGap: 1,
    children: [
      ui.Text({
        weight: "semibold",
        size: "heading",
        wrap: "truncate-end",
        children: [left],
      }),
      ui.Box({
        flexDirection: "row",
        children: [
          ui.Text({ color: conn.color, children: [connText] }),
          ...(freshSeg
            ? [
                ui.Text({
                  ...(healthy ? { dimColor: true } : { color: ctx.freshLook.color }),
                  tabular: true,
                  wrap: "truncate-end",
                  children: [freshSeg],
                }),
              ]
            : []),
        ],
      }),
    ],
  });
}

/** The keys that fit the moment; the rest are in Help. */
function footerRow(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  const compact = cols < 38;
  const gap = compact ? 1 : 2;
  const items: Array<{ node: RenderNode; width: number }> = [];
  const add = (key: string, label: string, press: () => Promise<void>, hotkey?: string) => {
    const hk = hotkeyFor(ctx.search.open, hotkey);
    const width = (hk ? displayWidth(hk) + 2 : 0) + displayWidth(label);
    items.push({
      width,
      node: ui.Button({
        key,
        hotkey: hk,
        plain: true,
        dimColor: true,
        onPress: () => void press(),
        children: [ui.Text({ children: [label] })],
      }),
    });
  };
  if (!ctx.roomy && ctx.detailOpen) {
    add("agy-back", compact ? "Back" : "Back to runs", ctx.act.backToList, "b");
  }
  if (!ctx.search.open && (selected || ctx.list.length > 0)) {
    add("agy-search", cols < 28 ? "Find" : "Search", ctx.act.openSearch, "s");
  }
  if (selected && !ctx.search.open) {
    const stoppable =
      selected.runId &&
      (selected.state === "running" ||
        selected.state === "queued" ||
        selected.state === "starting");
    const stoppingThis =
      Boolean(selected.runId) &&
      ctx.stopRequest !== null &&
      ctx.stopRequest.runId === selected.runId &&
      !ctx.stopRequest.error;
    if (stoppable && !ctx.stopConfirm && !stoppingThis) {
      add("agy-stop", "Stop", ctx.act.askStop, "x");
    }
  }
  add(
    "agy-help",
    ctx.helpOpen ? (compact ? "Close" : "Close help") : "Help",
    ctx.act.toggleHelp,
    "h",
  );

  // Wrap onto a second row only when narrow columns would clip buttons off-screen.
  const buttonRows: RenderNode[] = [];
  let rowNodes: RenderNode[] = [];
  let rowW = 0;
  for (const item of items) {
    const nextW = rowNodes.length === 0 ? item.width : rowW + gap + item.width;
    if (rowNodes.length > 0 && nextW > cols) {
      buttonRows.push(ui.Box({ flexDirection: "row", columnGap: gap, children: rowNodes }));
      rowNodes = [item.node];
      rowW = item.width;
    } else {
      rowNodes.push(item.node);
      rowW = nextW;
    }
  }
  if (rowNodes.length > 0) {
    buttonRows.push(ui.Box({ flexDirection: "row", columnGap: gap, children: rowNodes }));
  }

  return ui.Box({
    flexDirection: "column",
    children: [
      ...buttonRows,
      dim(ui, "Ctrl+X then Tab: focus · Esc: back to Claude", cols, { size: "caption" }),
    ],
  });
}

function helpRows(ctx: Ctx) {
  const { ui, cols } = ctx;
  const out: RenderNode[] = [line(ui, "Keys", cols, { weight: "semibold", size: "heading" })];
  const rows: Array<[string, string]> = [
    ["1 2 3", "Activity, Output, Files"],
    ["d", "Details: prompt, ids, paths, versions, raw events"],
    ["s", "Search the open view; typing never triggers an action"],
    ["v", "Follow or resume following the newest output"],
    ["x", "Ask the bridge to stop the selected run"],
    ["a t c", "Active, Attention, Completed"],
    ["[ ]", "Newer or older page of runs"],
    ["b", "Back to runs (narrow panes)"],
    ["y n", "Confirm or cancel a stop"],
    ["h", "Show or close this help"],
  ];
  out.push(
    ui.Box({
      flexDirection: "column",
      mono: true,
      children: rows.map(([keys, what]) => dim(ui, `${keys.padEnd(6)}${what}`, cols)),
    }),
  );
  out.push(blank(ui), line(ui, "Host", cols, { weight: "semibold", size: "heading" }));
  for (const text of [
    "Ctrl+X then Tab: focus · Tab: next control · Enter: activate",
    "Ctrl+X then an arrow: resize · Ctrl+X then X: close · Esc: back to Claude",
  ]) {
    out.push(dim(ui, text, cols));
  }
  out.push(blank(ui), line(ui, "Limits", cols, { weight: "semibold", size: "heading" }));
  for (const text of [
    "Verification and review records are not reported by this bridge.",
    "Stop is the only run action here; pause, resume, retry and steering are not exposed.",
    "Output is the bridge's bounded tail; earlier lines are not fetched.",
  ]) {
    out.push(dim(ui, text, cols));
  }
  return out;
}

/** The desktop app's minimized seat: a glance, no controls. */
function widget(ctx: Ctx) {
  const { ui, cols } = ctx;
  const active = ctx.tasks.active.length;
  const attention = attentionRuns(ctx.tasks).length;
  const text =
    active || attention
      ? `AGY · ${active} active · ${attention} ${attention === 1 ? "needs" : "need"} attention`
      : "AGY idle";
  return ui.Box({
    flexDirection: "column",
    children: [line(ui, text, cols, { weight: "semibold", tabular: true })],
  });
}

/** First release whose `Box` takes `overflowY: "scroll"` in a Pane. */
const BODY_SCROLL_SINCE = [2, 1, 337];

let cachedScrollEpoch = -1;
let cachedScrollValue = false;

/**
 * Whether this host scrolls an inner Box. Older supported hosts draw the body
 * at its full height, so the views must fit the row budget there. A host too
 * old for `$.session.version` is older than nested scrolling.
 */
async function hostScrollsBody($: EngineInterface): Promise<boolean> {
  const epoch = currentEpoch();
  if (cachedScrollEpoch === epoch) return cachedScrollValue;
  let version: unknown;
  try {
    version = (await $.session.version())?.version;
  } catch {
    cachedScrollEpoch = epoch;
    cachedScrollValue = false;
    return false;
  }
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(typeof version === "string" ? version : "");
  let result = false;
  if (parts) {
    result = true;
    for (let i = 0; i < 3; i += 1) {
      const n = Number(parts[i + 1] ?? 0);
      const since = BODY_SCROLL_SINCE[i] ?? 0;
      if (n !== since) {
        result = n > since;
        break;
      }
    }
  }
  cachedScrollEpoch = epoch;
  cachedScrollValue = result;
  return result;
}

async function buildContext($: EngineInterface, e: PaneEvent): Promise<Ctx> {
  const ui: Ui = $.ui.resolve(e);
  const bodyCols = Math.max(
    16,
    typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : PANE_COLUMNS,
  );
  const rows = Math.max(
    4,
    typeof e.props.scroll?.bodyRows === "number" ? e.props.scroll.bodyRows : 20,
  );
  const [
    snapshot,
    activeCalls,
    completedCalls,
    connection,
    fresh,
    now,
    info,
    sessionCwd,
    selectedId,
    events,
    detail,
    hookFaults,
    filter,
    listPage,
    view,
    detailOpen,
    search,
    stopConfirm,
    stopRequest,
    helpOpen,
    readingMap,
    scrollable,
  ] = await Promise.all([
    readSnapshot($),
    readActiveCalls($),
    readCompletedCalls($),
    readConnection($),
    readFreshness($),
    $.clock.now(),
    $.session.info().catch(() => ({ isScreenReader: false })),
    readSessionCwd($),
    readSelectedTask($),
    readEvents($),
    readRunDetail($),
    readHookFaults($),
    readFilter($),
    readListPage($),
    readView($),
    readDetailOpen($),
    readSearch($),
    readStopConfirm($),
    readStopRequest($),
    readHelpOpen($),
    readOutputReading($),
    hostScrollsBody($),
  ]);
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh.observedAt ?? fresh.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const selected = resolveSelection(tasks, selectedId);
  let list = tasks.finished;
  if (filter === "active") list = tasks.active;
  else if (filter === "attention") list = attentionRuns(tasks);
  const pad = bodyCols >= 44 ? 1 : 0;
  const cols = Math.max(12, bodyCols - pad * 2);
  const isScreenReader = Boolean((info as { isScreenReader?: boolean } | null)?.isScreenReader);
  const terminalScroll = e.surface === "terminal" && scrollable;
  const hasSearchBar = search.open || search.query.trim().length > 0;
  const baseFixed = 1 + 1 + (hasSearchBar ? 1 : 0) + 1 + 2; // header + filters + search + rule + footer
  const provisionalTarget: SearchTarget = !selected
    ? "runs"
    : view === "output"
      ? "output"
      : view === "files"
        ? "files"
        : view === "details"
          ? "details"
          : "runs";
  const detailFixed = selectedRunFixedRows({
    selected,
    cols,
    view,
    stopConfirm,
    stopRequest,
    detail,
    search,
    searchTarget: provisionalTarget,
  });
  const availForListInRoomy = rows - baseFixed - 1 - detailFixed - 2; // reserve rule + >=2 scroll rows
  const roomy = cols >= 40 && rows >= 14 && (!terminalScroll || availForListInRoomy >= 1);
  const sole = list.length === 1 && selected?.id === list[0]?.id;
  const showDetail = roomy || detailOpen || (!roomy && sole);
  const searchTarget: SearchTarget =
    !showDetail || !selected
      ? "runs"
      : view === "output"
        ? "output"
        : view === "files"
          ? "files"
          : view === "details"
            ? "details"
            : roomy
              ? "runs"
              : "activity";
  const base: Omit<Ctx, "act"> = {
    ui,
    pad,
    cols,
    rows,
    now,
    isScreenReader,
    sep: isScreenReader ? ", " : " · ",
    snapshot,
    connection,
    fresh,
    freshLook: freshnessOf(fresh, now, STALE_AFTER_MS),
    project: sessionCwd ? (sessionCwd.split("/").filter(Boolean).pop() ?? "") : "",
    tasks,
    list,
    selected,
    detail,
    events,
    hookFaults: Array.isArray(hookFaults) ? hookFaults : [],
    filter,
    listPage,
    view,
    detailOpen,
    search,
    searchTarget,
    reading: selected?.runId ? (readingMap[selected.runId] ?? null) : null,
    stopConfirm,
    stopRequest,
    helpOpen,
    roomy,
    scrollable: terminalScroll,
    bodyRows: Math.max(1, rows - 10),
  };
  return { ...base, act: actionsFor($, base) };
}

const SEARCH_PLACEHOLDERS: Record<SearchTarget, string> = {
  runs: "search these runs",
  activity: "search this run's activity",
  output: "search this run's output",
  files: "search changed files",
  details: "search run details",
};

/** The search field, drawn once above whatever it filters. */
function searchField(ctx: Ctx) {
  const { ui } = ctx;
  return ui.Input({
    key: "agy-search-input",
    autoFocus: true,
    value: ctx.search.query,
    placeholder: SEARCH_PLACEHOLDERS[ctx.searchTarget],
    submitLabel: "done",
    onInput: (value: string) => {
      void ctx.act.setQuery(value);
    },
    onSubmit: (value: string) => {
      void ctx.act.commitSearch(value);
    },
  });
}

/** Quiet indicator when a submitted search query remains active. */
function activeFilterRow(ctx: Ctx) {
  const { ui, cols } = ctx;
  const query = ctx.search.query.trim();
  const gap = cols < 24 ? 1 : 2;
  const budget = Math.max(4, cols - gap - 5);
  return ui.Box({
    flexDirection: "row",
    columnGap: gap,
    children: [
      ui.Text({
        dimColor: true,
        wrap: "truncate-end",
        children: [clipCols(`Filter (${ctx.searchTarget}): "${query}"`, budget)],
      }),
      ui.Button({
        key: "agy-search-clear",
        plain: true,
        dimColor: true,
        onPress: () => ctx.act.clearSearch(),
        children: [ui.Text({ children: ["Clear"] })],
      }),
    ],
  });
}

function drawPane(ctx: Ctx) {
  const { ui, cols, rows } = ctx;
  if (ctx.helpOpen) {
    return ui.Box({
      flexDirection: "column",
      paddingX: ctx.pad,
      children: [headerRow(ctx), blank(ui), ...helpRows(ctx), blank(ui), footerRow(ctx)],
    });
  }
  const hasSearchBar = ctx.search.open || ctx.search.query.trim().length > 0;
  // A one-row list is not an extra navigation step only when that row is the
  // run on screen; otherwise the row would hide the list while showing another run.
  const sole = ctx.list.length === 1 && ctx.selected?.id === ctx.list[0]?.id;
  // Keep every inner `overflowY: "scroll"` Box supplied with rows under fixed chrome.
  const baseFixed = 1 + 1 + (hasSearchBar ? 1 : 0) + 1 + 2; // header + filters + search + rule + footer
  const availForListInRoomy = rows - baseFixed - 1 - selectedRunFixedRows(ctx) - 2;
  const showDetail = ctx.roomy || ctx.detailOpen || (!ctx.roomy && sole);
  const children: RenderNode[] = [headerRow(ctx), filtersRow(ctx)];
  if (ctx.search.open) children.push(searchField(ctx));
  else if (ctx.search.query.trim()) children.push(activeFilterRow(ctx));
  children.push(rule(ui, cols));
  if (!showDetail) {
    children.push(...runsList(ctx, Math.max(1, rows - baseFixed)));
  } else if (ctx.roomy) {
    const idealList = Math.max(2, Math.min(6, Math.floor((rows - 12) / 2)));
    const listRows = ctx.scrollable
      ? Math.max(1, Math.min(idealList, availForListInRoomy))
      : idealList;
    children.push(...runsList(ctx, listRows), rule(ui, cols), ...selectedRun(ctx));
  } else {
    children.push(...selectedRun(ctx));
  }
  children.push(footerRow(ctx));
  return ui.Box({
    flexDirection: "column",
    paddingX: ctx.pad,
    children,
  });
}

export async function renderPane($: EngineInterface, e: PaneEvent, next: PaneNext) {
  if (e.requestId !== PANE_ID) return next(e);
  try {
    const ctx = await buildContext($, e);
    if (e.props.placement === "widget") return widget(ctx);
    return drawPane(ctx);
  } catch (err) {
    const { Text } = $.ui.resolve(e);
    return Text({
      dimColor: true,
      children: [
        truncateCols(
          `AGY Monitor could not draw (${sanitizeText(err instanceof Error ? err.message : String(err), 80)}). Your conversation is unaffected; /agy reopens it.`,
          typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 60,
        ),
      ],
    });
  }
}

/**
 * The pane's window moved. A move this mod asked for (`origin.kind === "plugin"`)
 * follows or restores a reading position; a person's move means someone is
 * reading, so following pauses and their position is kept.
 */
export async function handleScroll($: EngineInterface, e: ScrollEvent, next: ScrollNext) {
  const offset =
    typeof e.offset === "number" && Number.isInteger(e.offset) && e.offset >= 0 ? e.offset : null;
  if (e.origin?.kind === "plugin") {
    if (e.origin.name === PLUGIN_NAME && pendingRestore && offset !== null) {
      const restore = pendingRestore;
      pendingRestore = null;
      const [view, snapshot] = await Promise.all([readView($), readSnapshot($)]);
      if (view === "output" && (await resolvedRunId($, snapshot)) === restore.runId) {
        return next({ ...e, offset: restore.offset });
      }
    }
    if (e.origin.name === PLUGIN_NAME) pendingRestore = null;
    return offset === null ? {} : next(e);
  }
  // A person's manual scroll supersedes any pending plugin restore.
  pendingRestore = null;
  // An offset the engine could not resolve to a row moves nothing, and a
  // reader's state stays as it was.
  if (offset === null) return {};
  const [view, detail, snapshot] = await Promise.all([
    readView($),
    readRunDetail($),
    readSnapshot($),
  ]);
  if (view === "output") {
    const selected = await resolvedRunId($, snapshot);
    if (selected) {
      const reading = (await readOutputReading($, selected))[selected];
      const shown =
        reading?.frozenLines ?? (detail?.runId === selected ? (detail.output?.lines ?? []) : []);
      await writeOutputReading($, selected, {
        follow: false,
        offset,
        frozenLines: shown,
      });
    }
  }
  return next(e);
}

/** Opens (or refocuses) the monitor and starts a refresh; never submits work. */
export async function openMonitor(
  $: EngineInterface,
  opts: { full?: boolean; forceRefresh?: boolean; detail?: "live" | "full" } = {},
) {
  clearStopPause();
  const placed = await $.ui
    .open({
      id: PANE_ID,
      title: PANE_TITLE,
      focus: true,
      columns: PANE_COLUMNS,
      rows: PANE_ROWS,
      ...(opts.full ? { placement: "full" } : {}),
    })
    .catch(() => ({ isPlaced: false, reason: "no-surface" }));
  if (!placed?.isPlaced) return placed;
  await writePaneOpen($, true);
  await writeSeenAt($, await $.clock.now());
  swallow(
    fetchStatusSnapshot($, {
      detail: opts.detail ?? (opts.full ? "full" : "live"),
      userAsked: true,
      ...(opts.forceRefresh ? { forceRefresh: true } : {}),
    }),
  );
  startPoller($);
  return placed;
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
}: {
  snapshot: Record<string, unknown> | null;
  activeCalls: Record<string, Record<string, unknown>>;
  completedCalls: Record<string, Record<string, unknown>>;
  connection: Ctx["connection"] | null;
  fresh: Ctx["fresh"] | null;
  hookFaults?: Array<{ kind: string; message: string; count: number }>;
  now: number;
}) {
  const tasks = buildTasks({
    snapshot,
    snapshotAt: fresh?.observedAt ?? fresh?.lastSuccessAt ?? undefined,
    activeCalls,
    completedCalls,
  });
  const conn = connectionWords(connection);
  const look = freshnessOf(fresh ?? {}, now, STALE_AFTER_MS);
  const lines = [`AGY Monitor | ${conn.word} | ${look.word}`];
  lines.push(`active: ${tasks.active.length} · attention: ${attentionRuns(tasks).length}`);
  for (const t of [...tasks.active, ...tasks.finished].slice(0, 10)) {
    lines.push(`- ${t.runId ?? "(no run id)"} ${t.tool} ${t.state}: ${runTitle(t)}`);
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
