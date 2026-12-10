/**
 * The Runs list: the filter row and one row per run.
 *
 * A row leads with a short name, then the state word and the elapsed time in
 * fixed columns, so a long name is cut before the state is. Selection is a
 * leading accent marker plus bright text; a focused control is the engine's
 * own ring, so the two never read as the same thing.
 */
import { needsAttention, type Task } from "../store.js";
import type { MonitorFilter } from "../view-state.ts";
import type { Ctx } from "./context.ts";
import { elapsedText, monitorState, runTitle } from "./look.js";
import { dim, padStartTo, padTo } from "./ui.ts";

const TIME_COLUMNS = 7;
const MARKER = "▌";

const FILTERS: ReadonlyArray<{ id: MonitorFilter; label: string; hotkey: string }> = [
  { id: "active", label: "Active", hotkey: "a" },
  { id: "attention", label: "Attention", hotkey: "t" },
  { id: "completed", label: "Completed", hotkey: "c" },
];

/** How many runs each filter holds, for the filter row. */
export function filterCounts(ctx: Ctx): Record<MonitorFilter, number> {
  return {
    active: ctx.tasks.active.length,
    attention: ctx.tasks.finished.filter((t) => needsAttention(t)).length,
    completed: ctx.tasks.finished.length,
  };
}

/** `Active 3   Attention 1   Completed 8`, the filter row. */
export function filtersRow(ctx: Ctx) {
  const { ui, cols } = ctx;
  const counts = filterCounts(ctx);
  const compact = cols < 40;
  const children = FILTERS.map((f) => {
    const on = ctx.filter === f.id;
    const label = compact ? f.label.slice(0, 3) : f.label;
    return ui.Button({
      key: `agy-filter-${f.id}`,
      hotkey: ctx.search.open ? undefined : f.hotkey,
      plain: true,
      onPress: () => ctx.act.setFilter(f.id),
      children: [
        ui.Text({
          bold: on,
          underline: on,
          dimColor: !on,
          children: [`${label} ${counts[f.id]}`],
        }),
      ],
    });
  });
  return ui.Box({ flexDirection: "row", columnGap: compact ? 1 : 2, children });
}

/** One run: marker, short name, state word, elapsed time. */
export function runRow(ctx: Ctx, task: Task) {
  const { ui, cols, now } = ctx;
  const selected = ctx.selected?.id === task.id;
  const look = monitorState(task.state);
  const name = runTitle(task);
  const time = elapsedText(task, now);
  const showTime = cols >= 44;
  const showState = cols >= 22;
  const stateW = showState ? Math.min(11, Math.max(6, cols - 8)) : 0;
  const timeW = showTime && showState ? TIME_COLUMNS : 0;
  const nameW = Math.max(4, cols - 2 - stateW - timeW - (stateW ? 1 : 0) - (timeW ? 1 : 0));
  const children = [
    ui.Text({
      ...(selected ? { color: "suggestion" } : { dimColor: true }),
      children: [selected ? `${MARKER} ` : "  "],
    }),
    ui.Text({ bold: selected, wrap: "truncate-end", children: [padTo(name, nameW)] }),
  ];
  if (showState) {
    children.push(
      ui.Text({
        ...(look.color ? { color: look.color } : {}),
        bold: selected,
        children: [` ${padStartTo(look.word, stateW)}`],
      }),
    );
  }
  if (timeW) {
    children.push(ui.Text({ dimColor: true, children: [` ${padStartTo(time, timeW)}`] }));
  }
  return ui.Button({
    key: `agy-run-${task.id}`,
    plain: true,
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
  if (ctx.filter === "attention") {
    return faultLine
      ? [dim(ui, "Nothing needs attention.", cols), faultLine]
      : [dim(ui, "Nothing needs attention.", cols)];
  }
  if (ctx.filter === "completed") {
    return faultLine
      ? [dim(ui, "No finished runs in this server process yet.", cols), faultLine]
      : [dim(ui, "No finished runs in this server process yet.", cols)];
  }
  if (refused.length > 0) {
    const reason = refused.find((r) => r.error)?.error;
    const head = `${refused.length} ${refused.length === 1 ? "call" : "calls"} not started`;
    return [dim(ui, reason ? `${head}: ${reason}` : head, cols)];
  }
  const lines = [dim(ui, "No active runs.", cols)];
  if (cols >= 40)
    lines.push(dim(ui, "Ask Claude to delegate work to AGY; each run shows here.", cols));
  if (faultLine) lines.push(faultLine);
  return lines;
}

/** `page 1/3` with the moves that exist; every run stays reachable. */
function pagerRow(ctx: Ctx, page: number, pages: number) {
  const { ui } = ctx;
  const children = [ui.Text({ dimColor: true, children: [`page ${page + 1}/${pages}`] })];
  if (page > 0) {
    children.push(
      ui.Button({
        key: "agy-list-newer",
        hotkey: ctx.search.open ? undefined : "[",
        plain: true,
        onPress: () => ctx.act.page(page - 1),
        children: [ui.Text({ dimColor: true, children: ["Newer"] })],
      }),
    );
  }
  if (page + 1 < pages) {
    children.push(
      ui.Button({
        key: "agy-list-older",
        hotkey: ctx.search.open ? undefined : "]",
        plain: true,
        onPress: () => ctx.act.page(page + 1),
        children: [ui.Text({ dimColor: true, children: ["Older"] })],
      }),
    );
  }
  return ui.Box({ flexDirection: "row", columnGap: 2, children });
}

/**
 * The list body: one page of at most `maxRows` rows, with a pager when the
 * filter holds more, so every matching run stays reachable. A search over the
 * list narrows it first.
 */
export function runsList(ctx: Ctx, maxRows: number) {
  const { ui, cols } = ctx;
  const query = ctx.search.open ? ctx.search.query.trim().toLowerCase() : "";
  const rows = query ? ctx.list.filter((t) => runTitle(t).toLowerCase().includes(query)) : ctx.list;
  if (rows.length === 0) {
    if (query) return [dim(ui, `No run matches "${ctx.search.query}".`, cols)];
    return emptyLines(ctx);
  }
  // The pager takes a row of its own once there is more than one page.
  const pageSize = Math.max(1, maxRows - 1);
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(Math.max(0, ctx.listPage), pages - 1);
  const out = rows.slice(page * pageSize, (page + 1) * pageSize).map((t) => runRow(ctx, t));
  if (pages > 1) out.push(pagerRow(ctx, page, pages));
  return out;
}
