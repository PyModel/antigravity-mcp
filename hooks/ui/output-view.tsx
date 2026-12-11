/**
 * The Output view: a dependable reader for one run's output.
 *
 * - Follows the newest lines while the person is at the end.
 * - Pauses the moment they scroll, keeping the lines they are reading and
 *   counting what arrived since (never guessing a count it cannot derive).
 * - Separates worker output from a transport or bridge error.
 * - Searches the retained lines and says how many lines that is.
 *
 * The scroll position itself is the engine's: this view never calls
 * `$.ui.scroll` while a reader is paused, so a refresh cannot move them.
 */
import { clipCols, displayWidth, sanitizeText } from "../parser.js";
import { ACTIVE_STATES } from "../store.js";
import { activeQueryFor, type Ctx } from "./context.ts";
import { dim, hotkeyFor, line, matchExcerpt } from "./ui.ts";

/** How many output rows the pane ever draws; the server's tail is bounded too. */
const MAX_OUTPUT_ROWS = 200;

/** The lines this run's reader is on: frozen while paused, live while following. */
export function outputLines(ctx: Ctx): string[] {
  const frozen = ctx.reading?.frozenLines;
  if (Array.isArray(frozen)) return frozen;
  const live = ctx.detail?.output?.lines;
  return Array.isArray(live) ? live : [];
}

function searchRows(ctx: Ctx, lines: string[]): { rows: string[]; note: string | null } {
  const query = activeQueryFor(ctx, "output");
  if (!query) return { rows: lines, note: null };
  const needle = query.toLowerCase();
  const rows = lines.filter((l) => l.toLowerCase().includes(needle));
  return {
    rows,
    note: `${rows.length} of the last ${lines.length} line(s) match "${query}"`,
  };
}

function readerRow(ctx: Ctx, active: boolean) {
  const { ui, cols, reading } = ctx;
  const following = !reading || reading.follow;
  const pending = reading?.pendingExact
    ? `${reading.pendingNew} new line${reading.pendingNew === 1 ? "" : "s"}`
    : "new output available";
  const text = following
    ? active
      ? "Following the newest lines"
      : ctx.detail?.output?.partial
        ? "Partial output"
        : "Final output"
    : reading && (reading.pendingNew > 0 || !reading.pendingExact)
      ? `Paused · ${pending}`
      : "Paused";
  const compact = cols < 34;
  const gap = compact ? 1 : 2;
  const btnLabel = following ? "Pause" : compact ? "Resume" : "Resume follow";
  const hk = hotkeyFor(ctx.search.open, "v");
  const btnW = (hk ? 3 : 0) + displayWidth(btnLabel);
  const labelWidth = cols - gap - btnW;
  const label = text === "Partial output" && labelWidth < displayWidth(text) ? "Partial" : text;
  return ui.Box({
    flexDirection: "row",
    columnGap: gap,
    children: [
      ui.Text({
        ...(following ? { dimColor: true } : { color: "warning" }),
        tabular: true,
        wrap: "truncate-end",
        children: [clipCols(label, labelWidth)],
      }),
      ui.Button({
        key: "agy-follow",
        hotkey: hk,
        plain: true,
        onPress: () => ctx.act.toggleFollow(),
        children: [ui.Text({ children: [btnLabel] })],
      }),
    ],
  });
}

/** The Output view's rows, one of which is the part that scrolls. */
export function outputBody(ctx: Ctx) {
  const { ui, cols, selected, detail } = ctx;
  if (!selected) return [dim(ui, "Select a run to read its output.", cols)];
  if (!selected.runId)
    return [dim(ui, "This run has no id yet; output shows once it has one.", cols)];
  if (
    !detail ||
    detail.runId !== selected.runId ||
    (detail.status === "loading" && !detail.output)
  ) {
    return [dim(ui, "Loading output…", cols)];
  }
  const failed = detail.status === "error";
  const lines = outputLines(ctx).slice(-MAX_OUTPUT_ROWS);
  const active =
    ACTIVE_STATES.has(selected.state) && (!detail.runState || ACTIVE_STATES.has(detail.runState));
  const paused = ctx.reading?.follow === false;
  const room = ctx.bodyRows;
  const head: ReturnType<typeof dim>[] = [];
  if (paused || lines.length) head.push(readerRow(ctx, active));
  if (failed) {
    head.push(
      line(
        ui,
        cols < 24
          ? "Load error"
          : `Could not load output: ${sanitizeText(detail.error ?? "unknown error", 140)}`,
        cols,
        { color: "error" },
      ),
      dim(ui, "This is a bridge or transport error, not the worker's output.", cols),
    );
  }
  // A paused reader still needs the reason it cannot refresh, even with only two rows.
  if (failed && room <= 2) return head.slice(0, room);
  if (!lines.length) {
    if (!failed)
      head.push(
        dim(
          ui,
          paused
            ? "No lines when paused. Resume to refresh."
            : active
              ? "The run has no output yet."
              : "Run ended without captured output.",
          cols,
        ),
      );
    return head.slice(0, room);
  }

  const { rows, note } = searchRows(ctx, lines);
  if (note) head.push(dim(ui, note, cols, { tabular: true }));
  const output = detail.output;
  // A frozen window can predate the current response. Only attach cut counts to their own text.
  if (!paused && output) {
    if (output.truncatedFrom) {
      head.push(dim(ui, `Server returned part of ${output.truncatedFrom} characters.`, cols));
    }
    const cuts = [
      output.cutLines ? `${output.cutLines} earlier lines` : "",
      output.cutChars ? `${output.cutChars} earlier characters` : "",
      output.clippedRows ? `${output.clippedRows} long lines` : "",
    ].filter(Boolean);
    if (cuts.length) head.push(dim(ui, `Monitor clipped ${cuts.join(", ")}.`, cols));
    if (output.partial) {
      head.push(
        dim(ui, active ? "Live output · more may arrive" : "Partial output · run ended", cols),
      );
    }
  }
  if (rows.some((row) => displayWidth(row) > cols)) {
    head.push(dim(ui, "Wide lines clipped here. Search to see a match.", cols));
  }
  const visible = head.slice(0, Math.max(0, room - 1));
  if (rows.length === 0) return [...visible, dim(ui, "No line matches the search.", cols)];
  let available = room - visible.length;
  if (!ctx.scrollable && rows.length > available && available > 1) {
    available -= 1;
    visible.push(
      dim(ui, `${rows.length - available} earlier line(s) not shown in this pane`, cols),
    );
  }
  const shown = ctx.scrollable ? rows : rows.slice(-available);
  const query = activeQueryFor(ctx, "output");
  return [
    ...visible,
    ui.Box({
      flexDirection: "column",
      ...(ctx.scrollable ? { overflowY: "scroll" as const } : {}),
      children: shown.map((row) =>
        ui.Text({ wrap: "truncate-end", children: [matchExcerpt(row || " ", query, cols)] }),
      ),
    }),
  ];
}
