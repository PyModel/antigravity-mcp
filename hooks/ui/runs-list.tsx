/**
 * The Runs list: the filter row and one row per run.
 *
 * A row leads with a short name, then the state word and the elapsed time in
 * fixed columns, so a long name is cut before the state is. Selection is a
 * leading accent marker plus bright text; a focused control is the engine's
 * own ring, so the two never read as the same thing.
 */
import { attentionRuns, needsAttention, type Task } from "../store.js";
import type { MonitorFilter } from "../view-state.ts";
import { activeQueryFor, type Ctx } from "./context.ts";
import { connectionWords, elapsedText, monitorState, runTitle } from "./look.js";
import { clipCols, displayWidth, sanitizeText } from "../parser.js";
import { modelBadge } from "./model-badge.js";
import { spinnerNode } from "./shimmer.js";
import { cycleControl, dim, hotkeyFor, matchExcerpt, padStartTo, padTo } from "./ui.ts";

const TIME_COLUMNS = 7;
/** The model column shows from this pane width, so names keep their room below it. */
const MODEL_MIN_COLS = 60;
const MODEL_COLUMNS = 13;
const MARKER = "▌";

const FILTERS: ReadonlyArray<{ id: MonitorFilter; label: string; tight: string; hotkey: string }> =
  [
    { id: "active", label: "Active", tight: "A", hotkey: "a" },
    { id: "attention", label: "Attention", tight: "!", hotkey: "t" },
    { id: "completed", label: "Completed", tight: "C", hotkey: "c" },
  ];

/** How many runs each filter holds, for the filter row. */
export function filterCounts(ctx: Ctx): Record<MonitorFilter, number> {
  return {
    active: ctx.tasks.active.length,
    attention: attentionRuns(ctx.tasks).length,
    completed: ctx.tasks.finished.length,
  };
}

/** `Active 3   Attention 1   Completed 8`, the filter row. */
export function filtersRow(ctx: Ctx) {
  const { ui, cols } = ctx;
  const counts = filterCounts(ctx);
  const hkCols = ctx.search.open ? 0 : 3;
  const widthOf = (labelFor: (f: (typeof FILTERS)[number]) => string, gap: number) =>
    FILTERS.reduce((sum, f) => sum + hkCols + displayWidth(`${labelFor(f)} ${counts[f.id]}`), 0) +
    gap * (FILTERS.length - 1);
  const compact = widthOf((f) => f.label, 2) > cols;
  const tight = compact && widthOf((f) => f.label.slice(0, 3), 1) > cols;
  if (tight && widthOf((f) => f.tight, 1) > cols) {
    const index = FILTERS.findIndex((f) => f.id === ctx.filter);
    const next = FILTERS[(index + 1) % FILTERS.length]!;
    return cycleControl(
      ui,
      cols,
      `${FILTERS[index]!.label.slice(0, 3)} ${counts[ctx.filter]}`,
      "agy-filter-more",
      hotkeyFor(ctx.search.open, "f"),
      () => ctx.act.setFilter(next.id),
    );
  }
  const children = FILTERS.map((f) => {
    const on = ctx.filter === f.id;
    const base = tight ? f.tight : compact ? f.label.slice(0, 3) : f.label;
    const text = `${base} ${counts[f.id]}`;
    return ui.Button({
      key: `agy-filter-${f.id}`,
      hotkey: hotkeyFor(ctx.search.open, f.hotkey),
      plain: true,
      onPress: () => ctx.act.setFilter(f.id),
      children: [
        ui.Text({
          ...(on ? { weight: "semibold" as const } : {}),
          underline: on,
          dimColor: !on,
          tabular: true,
          children: [clipCols(text, Math.max(3, Math.floor(cols / 3)))],
        }),
      ],
    });
  });
  return ui.Box({ flexDirection: "row", columnGap: compact ? 1 : 2, children });
}

/**
 * The row's two-cell gutter. The selected row carries the accent marker. A
 * running row shows the braille frame while the pane animates (the header
 * already spins for the selected run), else a static dot; screen readers get
 * plain space because the state word already says "running".
 */
function gutterNode(ctx: Ctx, task: Task, selected: boolean) {
  const { ui } = ctx;
  if (selected) return ui.Text({ color: "suggestion", children: [`${MARKER} `] });
  if (task.state === "running" && !ctx.isScreenReader) {
    if (ctx.animate) return spinnerNode(ui.Text, ctx.now);
    return ui.Text({ dimColor: true, children: ["● "] });
  }
  return ui.Text({ dimColor: true, children: ["  "] });
}

/**
 * One run: marker, short name, state word, elapsed time. Selection is the
 * marker and semibold text only: no inverse or background, so the host's own
 * focus ring is the one thing that marks the focused control.
 */
export function runRow(ctx: Ctx, task: Task) {
  const { ui, cols, now } = ctx;
  const selected = ctx.selected?.id === task.id;
  const look = monitorState(task.state);
  const fan = task.fanout;
  const progress =
    fan && fan.total && needsAttention(task)
      ? `${look.word} · ${fan.done}/${fan.total} ${fan.kind ?? "answered"}`
      : null;
  const name = runTitle(task);
  const time = elapsedText(task, now);
  const showTime = cols >= 44;
  const showState = cols >= 22 || needsAttention(task);
  const timeW = showTime && showState ? TIME_COLUMNS : 0;
  const available = cols - 8 - (timeW ? timeW + 1 : 0);
  const status = progress
    ? displayWidth(progress) <= available
      ? progress
      : look.word
    : task.warning
      ? "warning"
      : look.word;
  const stateW = showState ? Math.min(Math.max(11, displayWidth(status)), available) : 0;
  const badge = cols >= MODEL_MIN_COLS ? modelBadge(task, ctx.snapshot?.models) : null;
  const modelText = badge ? (badge.legs?.text ?? badge.short) : "";
  const modelW = modelText ? MODEL_COLUMNS : 0;
  const nameW = Math.max(
    4,
    cols - 2 - stateW - timeW - modelW - (stateW ? 1 : 0) - (timeW ? 1 : 0) - (modelW ? 1 : 0),
  );
  const children = [
    gutterNode(ctx, task, selected),
    ui.Text({
      ...(selected ? { weight: "semibold" as const } : {}),
      wrap: "truncate-end",
      children: [padTo(matchExcerpt(name, activeQueryFor(ctx, "runs"), nameW), nameW)],
    }),
  ];
  if (modelW) {
    // A planned model is dim: nothing has run on it yet.
    children.push(
      ui.Text({
        ...(badge?.basis === "actual" ? {} : { dimColor: true }),
        wrap: "truncate-end",
        children: [` ${padTo(clipCols(modelText, modelW), modelW)}`],
      }),
    );
  }
  if (showState) {
    children.push(
      ui.Text({
        ...(look.color ? { color: look.color } : {}),
        ...(selected ? { weight: "semibold" as const } : {}),
        children: [` ${padStartTo(status, stateW)}`],
      }),
    );
  }
  if (timeW) {
    children.push(
      ui.Text({ dimColor: true, tabular: true, children: [` ${padStartTo(time, timeW)}`] }),
    );
  }
  const focusSelected = selected && !ctx.search.open && !ctx.stopConfirm && !ctx.helpOpen;
  return ui.Button({
    key: `agy-run-${task.id}`,
    plain: true,
    ...(focusSelected ? { autoFocus: true as const } : {}),
    onPress: () => ctx.act.select(task.id),
    children,
  });
}

/** What the list says when the current filter holds nothing. */
function emptyLines(ctx: Ctx) {
  const { ui, cols } = ctx;
  const refused = Array.isArray(ctx.tasks.refused) ? ctx.tasks.refused : [];
  const transportBad = ctx.connection?.status === "unavailable" || ctx.fresh?.status === "error";
  const fault = transportBad ? ctx.hookFaults[ctx.hookFaults.length - 1] : undefined;
  const faultLine = fault
    ? dim(
        ui,
        `Last fault [${fault.kind}]: ${fault.message}${fault.count > 1 ? ` (x${fault.count})` : ""}`,
        cols,
      )
    : null;
  if (transportBad || ctx.fresh?.status === "timed_out") {
    const conn = connectionWords(ctx.connection);
    const phase = ctx.connection.phase === "startup" ? "Startup failed" : "Connection lost";
    const cause =
      ctx.connection.status === "unavailable"
        ? `${phase}: ${conn.hint}`
        : ctx.nextRefresh != null
          ? `${ctx.freshLook.word}. Retrying status.`
          : ctx.freshLook.word;
    const rows = [dim(ui, cause, cols)];
    if (faultLine) rows.push(faultLine);
    if (ctx.connection.message) rows.push(dim(ui, sanitizeText(ctx.connection.message, 200), cols));
    return rows;
  }
  if (ctx.filter === "attention") {
    return [dim(ui, "Nothing needs attention.", cols)];
  }
  if (ctx.filter === "completed") {
    return [dim(ui, "No finished runs in this server process yet.", cols)];
  }
  if (refused.length > 0) {
    const reason = refused.find((r) => r.error)?.error;
    const head = `${refused.length} ${refused.length === 1 ? "call" : "calls"} not started`;
    return [dim(ui, reason ? `${head}: ${reason}` : head, cols)];
  }
  const lines = [dim(ui, "No active runs.", cols)];
  if (cols >= 40)
    lines.push(dim(ui, "Ask Claude to delegate work to AGY; each run shows here.", cols));
  return lines;
}

/** `page 1/3` with the moves that exist; every run stays reachable. */
function pagerRow(ctx: Ctx, page: number, pages: number) {
  const { ui, cols } = ctx;
  const hasNewer = page > 0;
  const hasOlder = page + 1 < pages;
  const hkCols = ctx.search.open ? 0 : 3;
  const fullLabel = `page ${page + 1}/${pages}`;
  const btnCount = (hasNewer ? 1 : 0) + (hasOlder ? 1 : 0);
  const fullButtonsW = (hasNewer ? hkCols + 5 : 0) + (hasOlder ? hkCols + 5 : 0);
  const compact = displayWidth(fullLabel) + fullButtonsW + btnCount * 2 > cols;
  const tight =
    compact &&
    displayWidth(`${page + 1}/${pages}`) +
      (hasNewer ? hkCols + 5 : 0) +
      (hasOlder ? hkCols + 5 : 0) +
      btnCount >
      cols;
  const gap = compact ? 1 : 2;
  const newerLabel = tight ? "‹" : "Newer";
  const olderLabel = tight ? "›" : "Older";
  const buttonsW =
    (hasNewer ? hkCols + displayWidth(newerLabel) : 0) +
    (hasOlder ? hkCols + displayWidth(olderLabel) : 0) +
    btnCount * gap;
  const label = compact ? `${page + 1}/${pages}` : fullLabel;
  const children = [
    ui.Text({
      dimColor: true,
      tabular: true,
      children: [clipCols(label, Math.max(3, cols - buttonsW))],
    }),
  ];
  if (hasNewer) {
    children.push(
      ui.Button({
        key: "agy-list-newer",
        hotkey: hotkeyFor(ctx.search.open, "["),
        plain: true,
        dimColor: true,
        onPress: () => ctx.act.page(page - 1),
        children: [ui.Text({ children: [newerLabel] })],
      }),
    );
  }
  if (hasOlder) {
    children.push(
      ui.Button({
        key: "agy-list-older",
        hotkey: hotkeyFor(ctx.search.open, "]"),
        plain: true,
        dimColor: true,
        onPress: () => ctx.act.page(page + 1),
        children: [ui.Text({ children: [olderLabel] })],
      }),
    );
  }
  return ui.Box({ flexDirection: "row", columnGap: gap, children });
}

/**
 * The list body: one page of at most `maxRows` rows, with a pager only when
 * the filter holds more than `maxRows`, so every matching run stays reachable
 * without wasting a row on a pager when all rows already fit.
 */
export function runsList(ctx: Ctx, maxRows: number) {
  const { ui, cols } = ctx;
  if (maxRows <= 0) return [];
  const query = activeQueryFor(ctx, "runs").toLowerCase();
  const rows = query ? ctx.list.filter((t) => runTitle(t).toLowerCase().includes(query)) : ctx.list;
  if (rows.length === 0) {
    if (query) return [dim(ui, `No run matches "${ctx.search.query.trim()}".`, cols)];
    return emptyLines(ctx).slice(0, maxRows);
  }
  const safeMax = Math.max(1, maxRows);
  // Reserve a row for the pager only when more runs exist than fit in `safeMax`.
  const pageSize = rows.length <= safeMax ? safeMax : Math.max(1, safeMax - 1);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Math.max(0, ctx.listPage), pages - 1);
  const out = rows.slice(page * pageSize, (page + 1) * pageSize).map((t) => runRow(ctx, t));
  if (pages > 1 && safeMax >= 2) out.push(pagerRow(ctx, page, pages));
  return out.map((row) => ui.Box({ flexDirection: "column", mono: true, children: [row] }));
}
