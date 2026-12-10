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
import { activeQueryFor, type Ctx } from "./context.ts";
import { dim, hotkeyFor, line } from "./ui.ts";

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

function readerRow(ctx: Ctx) {
  const { ui, cols, reading } = ctx;
  const following = !reading || reading.follow;
  const pending = reading?.pendingExact
    ? `${reading.pendingNew} new line${reading.pendingNew === 1 ? "" : "s"}`
    : "new output available";
  const text = following
    ? "Following the newest lines"
    : reading && (reading.pendingNew > 0 || !reading.pendingExact)
      ? `Paused · ${pending}`
      : "Paused";
  const compact = cols < 34;
  const gap = compact ? 1 : 2;
  const btnLabel = following ? "Pause" : compact ? "Resume" : "Resume follow";
  const hk = hotkeyFor(ctx.search.open, "v");
  const btnW = (hk ? 3 : 0) + displayWidth(btnLabel);
  return ui.Box({
    flexDirection: "row",
    columnGap: gap,
    children: [
      ui.Text({
        ...(following ? { dimColor: true } : { color: "warning" }),
        tabular: true,
        wrap: "truncate-end",
        children: [clipCols(text, Math.max(4, cols - gap - btnW))],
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
  if (detail.status === "error") {
    const message = `Could not load output: ${sanitizeText(detail.error ?? "unknown error", 140)}`;
    const note = "This is a bridge or transport error, not the worker's output.";
    const frozen = Array.isArray(ctx.reading?.frozenLines) ? ctx.reading.frozenLines : [];
    if (frozen.length === 0) {
      const paused = ctx.reading?.follow === false;
      const errRows = [line(ui, message, cols, { color: "error" }), dim(ui, note, cols)];
      return paused ? [readerRow(ctx), ...errRows] : errRows;
    }
    // A paused reader keeps their lines (filtered and bounded just like normal output),
    // with the bridge error shown separately above them and Resume available.
    const lines = frozen.slice(-MAX_OUTPUT_ROWS);
    const { rows, note: searchNote } = searchRows(ctx, lines);
    const shown = ctx.scrollable ? rows : rows.slice(-ctx.bodyRows);
    const body = shown.map((l) =>
      ui.Text({ wrap: "truncate-end", children: [clipCols(l || " ", cols)] }),
    );
    const tail: ReturnType<typeof dim>[] = [];
    if (rows.length === 0) tail.push(dim(ui, "No line matches the search.", cols));
    if (!ctx.scrollable && rows.length > shown.length) {
      tail.push(
        dim(ui, `${rows.length - shown.length} earlier line(s) not shown in this pane`, cols),
      );
    }
    return [
      readerRow(ctx),
      line(ui, message, cols, { color: "error" }),
      dim(ui, note, cols),
      ...(searchNote ? [dim(ui, searchNote, cols, { tabular: true })] : []),
      ui.Box({
        flexDirection: "column",
        ...(ctx.scrollable ? { overflowY: "scroll" as const } : {}),
        children: body,
      }),
      ...tail,
    ];
  }
  const lines = outputLines(ctx).slice(-MAX_OUTPUT_ROWS);
  if (lines.length === 0) {
    const paused = ctx.reading?.follow === false;
    const message = dim(ui, "The run has no output yet.", cols);
    return paused ? [readerRow(ctx), message] : [message];
  }

  const { rows, note } = searchRows(ctx, lines);
  const head: ReturnType<typeof dim>[] = [readerRow(ctx)];
  if (note) head.push(dim(ui, note, cols, { tabular: true }));

  // A host without nested scrolling draws the body whole: keep the newest
  // lines that fit instead of a part that cannot be reached.
  const shown = ctx.scrollable ? rows : rows.slice(-ctx.bodyRows);
  const body = shown.map((l) =>
    ui.Text({ wrap: "truncate-end", children: [clipCols(l || " ", cols)] }),
  );
  const tail: ReturnType<typeof dim>[] = [];
  if (rows.length === 0) tail.push(dim(ui, "No line matches the search.", cols));
  if (!ctx.scrollable && rows.length > shown.length) {
    tail.push(
      dim(ui, `${rows.length - shown.length} earlier line(s) not shown in this pane`, cols),
    );
  }
  const output = detail.output;
  if (output?.partial)
    tail.push(dim(ui, "Partial output: the run stopped before it finished.", cols));
  // Lines the server omitted and characters it clipped are different losses.
  const cuts: string[] = [];
  if ((output?.cutLines ?? 0) > 0) {
    cuts.push(`${output?.cutLines} earlier line(s) omitted by the server`);
  }
  if ((output?.cutChars ?? 0) > 0) cuts.push(`${output?.cutChars} earlier character(s) clipped`);
  if (cuts.length > 0) {
    tail.push(dim(ui, `Showing the last ${lines.length} line(s); ${cuts.join("; ")}`, cols));
  }
  return [
    ...head,
    ui.Box({
      flexDirection: "column",
      ...(ctx.scrollable ? { overflowY: "scroll" as const } : {}),
      children: body,
    }),
    ...tail,
  ];
}
