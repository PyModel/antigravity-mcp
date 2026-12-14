/**
 * The monitor's first row: `AGY · <project>` on the left, connection and last
 * sync on the right.
 *
 * A narrow pane gives up words in a fixed order, never cutting one in half:
 * the project name first (`AGY · ● connected · last sync 3s ago`), then the
 * words "last sync" (`3s ago`), then the sync time, and last any trailing
 * words of the connection state. The connection dot and word stay longest,
 * because they are what a person checks first.
 */
import type { RenderNode } from "claude-code";
import { displayWidth } from "../parser.js";
import type { Ctx } from "./context.ts";
import { connectionWords } from "./look.js";

const SEP = " · ";

/** Keeps the leading whole words of `text` that fit in `max` cells; never adds an ellipsis. */
export function fitWords(text: string, max: number): string {
  if (displayWidth(text) <= max) return text;
  const words = text.split(" ");
  let out = "";
  for (const word of words) {
    const next = out ? `${out} ${word}` : word;
    if (displayWidth(next) > max) break;
    out = next;
  }
  return out;
}

type HeaderLayout = {
  /** Project on the left, status pushed right; otherwise one left-aligned row. */
  split: boolean;
  left: string;
  conn: string;
  fresh: string;
};

/** The widest layout that fits `cols`, following the drop order above. */
export function headerLayout(ctx: Pick<Ctx, "cols" | "connection" | "freshLook" | "project">) {
  const { cols } = ctx;
  const conn = connectionWords(ctx.connection);
  const dot = ctx.connection.status === "connected" ? "●" : "○";
  const look = ctx.freshLook;
  const sec = look.age === undefined ? null : Math.max(0, Math.round(look.age / 1000));
  // A healthy sync stays quiet; anything else says so in words.
  const healthy = look.word === "live" || look.word === "refreshing";
  const longSync = sec === null ? look.word : `last sync ${sec}s ago`;
  const freshLong = healthy || sec === null ? longSync : `${look.word}${SEP}${longSync}`;
  const freshShort = sec === null || !healthy ? look.word : `${sec}s ago`;
  const connText = `${dot} ${conn.word}`;
  const w = displayWidth;

  const candidates: HeaderLayout[] = [];
  if (ctx.project) {
    candidates.push({
      split: true,
      left: `AGY${SEP}${ctx.project}`,
      conn: connText,
      fresh: freshLong,
    });
  } else {
    candidates.push({ split: true, left: "AGY", conn: connText, fresh: freshLong });
  }
  candidates.push(
    { split: false, left: "AGY", conn: connText, fresh: freshLong },
    { split: false, left: "AGY", conn: connText, fresh: freshShort },
    { split: false, left: "AGY", conn: connText, fresh: "" },
  );
  // Measure the sync age at two digits, so the layout does not flip as it counts.
  const freshW = (text: string) =>
    Math.max(w(text), w(text.replace(/\b\d{1,2}s ago\b/, "99s ago")));
  const widthOf = (l: HeaderLayout) =>
    l.split
      ? w(l.left) + 1 + w(l.conn) + (l.fresh ? w(SEP) + freshW(l.fresh) : 0)
      : w(l.left) + w(SEP) + w(l.conn) + (l.fresh ? w(SEP) + freshW(l.fresh) : 0);
  const fit = candidates.find((l) => widthOf(l) <= cols);
  if (fit) return { layout: fit, connColor: conn.color, healthy };
  // Narrower than `AGY · ● <state>`: keep the dot and the state's leading whole words.
  const room = cols - w("AGY") - w(SEP) - w(dot) - 1;
  const word =
    fitWords(conn.word, room) ||
    (ctx.connection.status === "connected"
      ? "online"
      : ctx.connection.status === "unknown"
        ? "linking"
        : "offline");
  return {
    layout: { split: false, left: "AGY", conn: word ? `${dot} ${word}` : dot, fresh: "" },
    connColor: conn.color,
    healthy,
  };
}

export function headerRow(ctx: Ctx) {
  const { ui } = ctx;
  const { layout, connColor, healthy } = headerLayout(ctx);
  const title = ui.Text({
    weight: "semibold",
    size: "heading",
    wrap: "truncate-end",
    children: [layout.left],
  });
  const status: RenderNode[] = [ui.Text({ color: connColor, children: [layout.conn] })];
  if (layout.fresh) {
    status.push(
      ui.Text({
        ...(healthy ? { dimColor: true } : { color: ctx.freshLook.color }),
        tabular: true,
        wrap: "truncate-end",
        children: [`${SEP}${layout.fresh}`],
      }),
    );
  }
  if (layout.split) {
    return ui.Box({
      flexDirection: "row",
      justifyContent: "space-between",
      columnGap: 1,
      children: [title, ui.Box({ flexDirection: "row", children: status })],
    });
  }
  return ui.Box({
    flexDirection: "row",
    children: [title, ui.Text({ dimColor: true, children: [SEP] }), ...status],
  });
}
