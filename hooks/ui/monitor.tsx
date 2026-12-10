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
import { displayWidth, PANE_ID, sanitizeText, truncateCols } from "../parser.js";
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
import { clearOwnScroll, markOwnScroll, takeOwnScroll } from "../scroll-intent.ts";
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
import type { Actions, Ctx } from "./context.ts";
import { connectionWords, runTitle } from "./look.js";
import { selectedRun } from "./run-detail.tsx";
import { filtersRow, runsList } from "./runs-list.tsx";
import { blank, dim, line, rule, type Ui } from "./ui.ts";

export const PANE_TITLE = "AGY Monitor";
/** Columns the monitor asks for when docked; the surface may grant fewer. */
export const PANE_COLUMNS = 64;
/** Body rows it asks for when seated inline above the prompt. */
export const PANE_ROWS = 8;

/** The `ui.render` input for this plugin's pane, on whichever surface draws it. */
type PaneEvent = RenderInput<"Pane", RenderSurface>;

/** What `ui.scroll` carries that this mod reads; the engine pins the rest. */
type ScrollEvent = UiScrollInput;
type Next = (e: unknown) => unknown;

function swallow(p: Promise<unknown> | undefined) {
  if (p && typeof p.catch === "function") p.catch(() => {});
}

/** A reading position to restore on the next plugin scroll, keyed by run. */
let pendingRestore: { runId: string; offset: number } | null = null;

/** Drops a restore that belongs to a transcript that is gone. */
export function clearPendingRestore(): void {
  pendingRestore = null;
}

async function restoreReading($: EngineInterface, runId: string) {
  const reading = (await readOutputReading($, runId))[runId];
  if (!reading || reading.follow || reading.offset <= 0) return;
  pendingRestore = { runId, offset: reading.offset };
  const token = markOwnScroll();
  try {
    await $.ui.scroll({ in: PANE_ID, to: "end" });
  } catch {
    // The move never reached the engine: neither the marker nor the pending
    // restore may outlive it.
    clearOwnScroll(token);
    pendingRestore = null;
  }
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
      if (target) {
        if (ctx.view === "output") swallow(fetchRunDetail($, target, "output"));
        if (ctx.view === "files") swallow(fetchRunDetail($, target, "record"));
      }
      // A saved reading position belongs to Output alone.
      if (ctx.view === "output" && target) await restoreReading($, target);
    },
    setFilter: async (filter: MonitorFilter) => {
      await writeFilter($, filter);
      await savePrefsToStore($, filter);
    },
    page: async (page: number) => {
      await writeListPage($, page);
    },
    setView: async (view: MonitorView) => {
      await writeView($, view);
      if (!runId) return;
      resetOutputFetch();
      if (view === "output") swallow(fetchRunDetail($, runId, "output"));
      if (view === "files" || view === "details") swallow(fetchRunDetail($, runId, "record"));
    },
    openDetail: async () => {
      await writeDetailOpen($, true);
    },
    backToList: async () => {
      await writeDetailOpen($, false);
    },
    openSearch: async () => {
      await writeSearch($, { open: true });
    },
    closeSearch: async () => {
      await writeSearch($, { open: false, query: "" });
    },
    setQuery: async (query) => {
      await writeSearch($, { query });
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
      // One request at a time: a second confirmation must not displace the
      // first run's pending state before the bridge reports its outcome.
      const pending = await readStopRequest($);
      if (pending && pending.runId !== runId) {
        // One request at a time, unless the bridge already reported the other
        // run's outcome: a settled request must not block this one.
        const other = ctx.tasks.byId.get(pending.runId);
        if (other && ACTIVE_STATES.has(other.state)) return;
        await writeStopRequest($, null);
      }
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
    copyPath: async (path) => {
      try {
        await $.ui.copy({ text: path });
      } catch {
        // A surface without a clipboard takes the press and copies nothing.
      }
    },
    toggleHelp: async () => {
      await writeHelpOpen($, !ctx.helpOpen);
    },
    refresh: async () => {
      clearStopPause();
      resetOutputFetch();
      if (ctx.view === "output" && runId) swallow(fetchRunDetail($, runId, "output"));
      if (ctx.view === "files" && runId) swallow(fetchRunDetail($, runId, "record"));
      swallow(fetchStatusSnapshot($, { detail: "live", userAsked: true }));
      startPoller($);
    },
  };
}

/** `AGY · POS Rail` on the left, connection and last sync on the right. */
function headerRow(ctx: Ctx) {
  const { ui, cols } = ctx;
  const conn = connectionWords(ctx.connection);
  const dot = ctx.connection.status === "connected" ? "●" : "○";
  const sync =
    ctx.freshLook.age === undefined
      ? ctx.freshLook.word
      : `last sync ${Math.max(0, Math.round(ctx.freshLook.age / 1000))}s ago`;
  // A healthy sync stays quiet; anything else says so in words.
  const healthy = ctx.freshLook.word === "live" || ctx.freshLook.word === "refreshing";
  const freshness = healthy ? sync : `${ctx.freshLook.word} · ${sync}`;
  const left = ctx.project ? `AGY · ${ctx.project}` : "AGY";
  const right = `${dot} ${conn.word} · ${freshness}`;
  const gap = Math.max(1, cols - displayWidth(left) - displayWidth(right));
  return ui.Box({
    flexDirection: "row",
    children: [
      ui.Text({
        bold: true,
        wrap: "truncate-end",
        children: [truncateCols(left, Math.max(4, cols - 12))],
      }),
      ui.Text({ children: [" ".repeat(gap)] }),
      ui.Text({ color: conn.color, children: [`${dot} ${conn.word}`] }),
      ui.Text({
        ...(healthy ? { dimColor: true } : { color: ctx.freshLook.color }),
        wrap: "truncate-end",
        children: [` · ${freshness}`],
      }),
    ],
  });
}

/** The keys that fit the moment; the rest are in Help. */
function footerRow(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  const buttons: RenderNode[] = [];
  const add = (key: string, label: string, press: () => Promise<void>, hotkey?: string) => {
    buttons.push(
      ui.Button({
        key,
        hotkey: ctx.search.open ? undefined : hotkey,
        plain: true,
        onPress: () => void press(),
        children: [ui.Text({ dimColor: true, children: [label] })],
      }),
    );
  };
  if (!ctx.roomy && ctx.detailOpen) add("agy-back", "Back to runs", ctx.act.backToList, "b");
  if (selected && !ctx.search.open) {
    add("agy-search", "Search", ctx.act.openSearch, "s");
    const stoppable =
      selected.runId &&
      (selected.state === "running" ||
        selected.state === "queued" ||
        selected.state === "starting");
    if (stoppable && !ctx.stopConfirm) add("agy-stop", "Stop", ctx.act.askStop, "x");
  }
  add("agy-help", ctx.helpOpen ? "Close help" : "Help", ctx.act.toggleHelp, "h");
  return ui.Box({
    flexDirection: "column",
    children: [
      ui.Box({ flexDirection: "row", columnGap: 2, children: buttons }),
      dim(ui, "Ctrl+X then Tab: focus · Esc: back to Claude", cols),
    ],
  });
}

function helpRows(ctx: Ctx) {
  const { ui, cols } = ctx;
  const out = [line(ui, "Keys", cols, { bold: true })];
  const rows: Array<[string, string]> = [
    ["1 2 3", "Activity, Output, Files"],
    ["d", "Details: prompt, ids, paths, versions, raw events"],
    ["s", "Search the open view; typing never triggers an action"],
    ["v", "Follow or resume following the newest output"],
    ["x", "Ask the bridge to stop the selected run"],
    ["a t c", "Active, Attention, Completed"],
    ["b", "Back to runs (narrow panes)"],
    ["y n", "Confirm or cancel a stop"],
    ["h", "Show or close this help"],
  ];
  for (const [keys, what] of rows) out.push(dim(ui, `${keys.padEnd(6)}${what}`, cols));
  out.push(line(ui, "Host", cols, { bold: true }));
  for (const text of [
    "Ctrl+X then Tab: focus · Tab: next control · Enter: activate",
    "Ctrl+X then an arrow: resize · Ctrl+X then X: close · Esc: back to Claude",
  ]) {
    out.push(dim(ui, text, cols));
  }
  out.push(line(ui, "Limits", cols, { bold: true }));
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
    active || attention ? `AGY · ${active} active · ${attention} need attention` : "AGY idle";
  return ui.Box({
    flexDirection: "column",
    children: [line(ui, text, cols, { bold: true })],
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
  const base: Omit<Ctx, "act"> = {
    ui,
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
    reading: selected?.runId ? (readingMap[selected.runId] ?? null) : null,
    stopConfirm,
    stopRequest,
    helpOpen,
    roomy: cols >= 40 && rows >= 14,
    scrollable,
    bodyRows: Math.max(1, rows - 10),
  };
  return { ...base, act: actionsFor($, base) };
}

/** The search field, drawn once above whatever it filters. */
function searchField(ctx: Ctx) {
  const { ui } = ctx;
  return ui.Input({
    key: "agy-search-input",
    autoFocus: true,
    value: ctx.search.query,
    placeholder: ctx.view === "output" ? "search this run's output" : "search these runs",
    submitLabel: "close",
    onInput: (value: string) => {
      void ctx.act.setQuery(value);
    },
    onSubmit: () => {
      void ctx.act.closeSearch();
    },
  });
}

function drawPane(ctx: Ctx) {
  const { ui, cols, rows } = ctx;
  if (ctx.helpOpen) {
    return ui.Box({
      flexDirection: "column",
      paddingX: cols >= 44 ? 1 : 0,
      children: [headerRow(ctx), blank(ui), ...helpRows(ctx), blank(ui), footerRow(ctx)],
    });
  }
  // A one-row list is not an extra navigation step only when that row is the
  // run on screen; otherwise the row would hide the list while showing another run.
  const sole = ctx.list.length === 1 && ctx.selected?.id === ctx.list[0]?.id;
  const showDetail = ctx.roomy || ctx.detailOpen || (!ctx.roomy && sole);
  const children: RenderNode[] = [headerRow(ctx), filtersRow(ctx)];
  if (ctx.search.open) children.push(searchField(ctx));
  children.push(rule(ui, cols));
  if (!showDetail) {
    children.push(...runsList(ctx, Math.max(1, rows - 6)));
  } else if (ctx.roomy) {
    const listRows = Math.max(2, Math.min(6, Math.floor((rows - 12) / 2)));
    children.push(...runsList(ctx, listRows), rule(ui, cols), ...selectedRun(ctx));
  } else {
    children.push(...selectedRun(ctx));
  }
  children.push(footerRow(ctx));
  return ui.Box({
    flexDirection: "column",
    paddingX: cols >= 44 ? 1 : 0,
    children,
  });
}

export async function renderPane($: EngineInterface, e: PaneEvent, next: Next) {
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
 * The pane's window moved. A move this mod asked for follows or restores a
 * reading position; any other move means someone is reading, so following
 * pauses and their position is kept.
 */
export async function handleScroll($: EngineInterface, e: ScrollEvent, next: Next) {
  const offset =
    typeof e.offset === "number" && Number.isInteger(e.offset) && e.offset >= 0 ? e.offset : null;
  if (takeOwnScroll()) {
    if (pendingRestore && offset !== null) {
      const restore = pendingRestore;
      pendingRestore = null;
      return next({ ...e, offset: restore.offset });
    }
    pendingRestore = null;
    return offset === null ? {} : next(e);
  }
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
