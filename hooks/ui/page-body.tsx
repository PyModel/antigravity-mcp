import type { RenderNode } from "claude-code";
import type { Ctx } from "./context.ts";
import { dim, hotkeyFor } from "./ui.ts";

/** Desktop and older terminal surfaces cannot scroll an inner Box. */
export function pageBody(
  ctx: Ctx,
  rows: Array<RenderNode | (() => RenderNode)>,
  room: number,
  key: string,
) {
  const { ui, cols } = ctx;
  if (room < 1) return [];
  const scroll = ctx.scrollable && key !== "help";
  const size = scroll
    ? key === "files"
      ? 50
      : rows.length
    : rows.length <= room
      ? room
      : Math.max(1, room - 1);
  const pages = rows.length ? Math.ceil(rows.length / size) : 1;
  const page = Math.min(pages - 1, (key === "help" ? ctx.search.helpPage : ctx.search.page) ?? 0);
  const shown = rows
    .slice(page * size, (page + 1) * size)
    .map((row) => (typeof row === "function" ? row() : row));
  const nodes =
    scroll && shown.length
      ? [ui.Box({ flexDirection: "column", overflowY: "scroll", children: shown })]
      : shown;
  if (pages > 1 && room > 1) {
    const move = (back: boolean) =>
      ui.Button({
        key: `agy-${key}-${back ? "prev" : "next"}`,
        plain: true,
        hotkey: hotkeyFor(ctx.search.open && !ctx.helpOpen, back ? "," : "."),
        onPress: () => ctx.act.bodyPage(page + (back ? -1 : 1)),
        children: [
          ui.Text({ children: [cols < 26 ? (back ? "‹" : "›") : back ? "Prev" : "Next"] }),
        ],
      });
    nodes.push(
      ui.Box({
        flexDirection: "row",
        columnGap: 1,
        children: [
          ...(page > 0 ? [move(true)] : []),
          dim(ui, `${page + 1}/${pages}`, cols - (cols < 26 ? 10 : 16), { tabular: true }),
          ...(page + 1 < pages ? [move(false)] : []),
        ],
      }),
    );
  }
  return nodes;
}
