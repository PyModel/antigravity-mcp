/**
 * The element table a render hook draws with, narrowed to what AGY Monitor
 * uses, plus the small drawing helpers every view shares.
 *
 * `$.ui.resolve(e)` answers a table per surface; the structural type here is
 * what the JSX in this mod's views is checked against, so a prop the engine
 * does not know is a type error rather than a runtime surprise.
 */
import type { BoxProps, ButtonProps, ElementConstructor, InputProps, TextProps } from "claude-code";
import {
  clipCols,
  displayWidth,
  graphemesOf,
  sanitizeText,
  splitCellChunk,
  truncateCols,
} from "../parser.js";

export type Ui = {
  Box: ElementConstructor<BoxProps>;
  Text: ElementConstructor<TextProps>;
  Button: ElementConstructor<ButtonProps>;
  Input: ElementConstructor<InputProps>;
};

/** Single-key hotkeys stand down while a search field is open, so typing is only typing. */
export function hotkeyFor(searchOpen: boolean, key?: string): string | undefined {
  return searchOpen ? undefined : key;
}

/** A plain row of text, cut to the pane's columns. */
export function line(ui: Ui, text: string, cols: number, props: Partial<TextProps> = {}) {
  return ui.Text({ wrap: "truncate-end", ...props, children: [clipCols(text, cols)] });
}

/** Secondary text: metadata, timestamps, hints. */
export function dim(ui: Ui, text: string, cols: number, props: Partial<TextProps> = {}) {
  return line(ui, text, cols, { dimColor: true, ...props });
}

/** One empty row, for the gap between sections. */
export function blank(ui: Ui) {
  return ui.Text({ children: [" "] });
}

/** A thin separator across the pane. */
export function rule(ui: Ui, cols: number) {
  return ui.Text({
    dimColor: true,
    wrap: "truncate-end",
    children: ["─".repeat(Math.max(1, cols))],
  });
}

/** A labelled section head: `NOW`, `RECENT`, `FILES`. */
export function sectionLabel(ui: Ui, text: string, cols: number) {
  return line(ui, text, cols, { dimColor: true, size: "caption" });
}

/** Pads `text` to `width` cells, cutting what does not fit. */
export function padTo(text: string, width: number): string {
  const clipped = clipCols(text, Math.max(0, width));
  const pad = width - displayWidth(clipped);
  return pad > 0 ? clipped + " ".repeat(pad) : clipped;
}

/** Right-aligns `text` in `width` cells. */
export function padStartTo(text: string, width: number): string {
  const clipped = clipCols(text, Math.max(0, width));
  const pad = width - displayWidth(clipped);
  return pad > 0 ? " ".repeat(pad) + clipped : clipped;
}

/** Shortens a path in the middle so the tail survives: `…/src/parser.ts`. */
export function middlePath(path: string, cols: number): string {
  const clean = truncateCols(path, 400);
  if (displayWidth(clean) <= cols) return clean;
  if (cols <= 4) return clipCols(clean, cols);
  const parts = clean.split("/");
  const file = parts[parts.length - 1] ?? clean;
  if (displayWidth(file) + 2 >= cols) return `…${clipCols(file, cols - 1)}`;
  const head = parts.slice(0, -1).join("/");
  const room = cols - displayWidth(file) - 2;
  return `${clipCols(head, Math.max(1, room))}…/${file}`;
}

/** The file's own name, for a list that shows the name first. */
export function baseName(path: string): string {
  const clean = truncateCols(path, 400);
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

/** The parent directory of `path`, or empty string for top-level files. */
export function parentDir(path: string): string {
  const clean = truncateCols(path, 400);
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

/**
 * Word-wraps one line of clean text into at most `maxRows` rows of `cols`
 * cells, cutting the last row with an ellipsis when more text remains.
 */
export function wrapLines(raw: string, cols: number, maxRows: number): string[] {
  const clean = sanitizeText(raw, 2000);
  if (!clean || cols <= 0 || maxRows <= 0) return [""];
  if (maxRows === 1 || displayWidth(clean) <= cols) return [clipCols(clean, cols)];
  const words = clean.split(" ");
  const lines: string[] = [];
  let current = "";
  let i = 0;
  while (i < words.length && lines.length < maxRows) {
    const word = words[i] ?? "";
    const last = lines.length === maxRows - 1;
    const candidate = current ? `${current} ${word}` : word;
    if (displayWidth(candidate) <= cols) {
      current = candidate;
      i += 1;
      continue;
    }
    if (last) {
      lines.push(clipCols([current, ...words.slice(i)].filter(Boolean).join(" "), cols));
      current = "";
      break;
    }
    if (current) {
      lines.push(current);
      current = "";
      continue;
    }
    const [piece, rest] = splitCellChunk(word, cols);
    lines.push(piece);
    if (rest) words[i] = rest;
    else i += 1;
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

/** When even abbreviated tabs would wrap, cycle through them in their normal order. */
export function cycleControl(
  ui: Ui,
  cols: number,
  label: string,
  key: string,
  hotkey: string | undefined,
  onPress: () => Promise<void>,
  warning = false,
) {
  return ui.Box({
    flexDirection: "row",
    columnGap: 1,
    children: [
      line(ui, label, cols - (hotkey ? 8 : 5), {
        weight: "semibold",
        underline: true,
        ...(warning ? { color: "error" as const } : {}),
      }),
      ui.Button({ key, hotkey, onPress, plain: true, children: [ui.Text({ children: ["More"] })] }),
    ],
  });
}

/** Keep the matching span visible when the beginning of a row would otherwise hide it. */
export function matchExcerpt(text: string, query: string, cols: number) {
  const clipped = clipCols(text, cols);
  const needle = query.toLowerCase();
  if (!needle || clipped.toLowerCase().includes(needle)) return clipped;
  const start = text.toLowerCase().indexOf(needle);
  if (start < 0) return clipped;

  // Lowercasing can expand a single grapheme, e.g. İ becomes i + combining dot.
  // Track offsets in both strings so neither boundary cuts the source grapheme.
  let folded = 0;
  let first = 0;
  let end = 0;
  for (const cluster of graphemesOf(text)) {
    folded += cluster.toLowerCase().length;
    end += cluster.length;
    if (folded <= start) first = end;
    if (folded >= start + needle.length) break;
  }
  const match = text.slice(first, end);
  const spare = cols - displayWidth(match);
  if (spare < 0) return clipCols(match, cols);
  const prefix = first > 0 && spare > 0 ? "…" : "";
  return prefix + match + clipCols(text.slice(end), spare - prefix.length);
}
