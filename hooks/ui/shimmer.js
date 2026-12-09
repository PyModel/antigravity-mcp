/**
 * Active-work braille spinner and blue shimmer effect for the AGY Claude Code mod.
 *
 * Pure module (no `claude-code` import) so Vitest tests frame timing, color
 * interpolation, grapheme safety, and span coalescing directly. Frame positions
 * are derived solely from `now` (`$.clock.now()`), keeping every surface
 * (`AbovePrompt`, `ToolUse`, `ToolGroup`, `Pane`) phase-locked without per-frame
 * `$.state` writes.
 *
 * Screen-reader mode bypasses both the braille glyph and per-span shimmer so
 * assistive technology reads clean, unbroken status words.
 */
import { cellWidth, displayWidth, graphemesOf } from "../parser.js";

/**
 * Animation frame cadence in ms (100 ms = 10 FPS).
 * Matches Claude Code's `ui.render` redraw cap for `AbovePrompt`, `ToolUse`,
 * `ToolGroup`, Desktop, and VS Code so every 8-frame braille orbit step plays
 * in order without skipping frames.
 */
export const ANIM_STEP_MS = 100;

/** Redraw invalidation interval in ms for `$.clock.after` (10 FPS). */
export const ANIM_REDRAW_MS = 100;

/** 7-dot vertical orbit braille spinner frames (passes through `⡿`). */
export const ORBIT_FRAMES = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];

/** Alias for the active braille spinner frames. */
export const BRAILLE_FRAMES = ORBIT_FRAMES;

/** Base slate RGB (`#686d76`) for active shimmering text. */
export const BASE_RGB = [104, 109, 118];

/** Peak ice-blue RGB (`#c2dcff`) at the shimmer wave center. */
export const PEAK_RGB = [194, 220, 255];

/** Silver-grey RGB (`#cfd4dc`) for the braille spinner glyph. */
export const DOT_RGB = [207, 212, 220];

export const SHIMMER_BASE_COLOR = "#686d76";
export const SHIMMER_PEAK_COLOR = "#c2dcff";
export const SPINNER_COLOR = "#cfd4dc";

export const SHIMMER_RADIUS = 2.8;
export const SHIMMER_GAMMA = 1.6;
/** Columns per 100 ms frame (~9.2 cols/sec, matching 0.55 cols per 60 ms). */
export const SHIMMER_SPEED = 0.92;
export const SHIMMER_LEAD_IN = 3;
export const SHIMMER_SPAN_PAD = 6;

/** Terminal cell width of the braille spinner glyph plus one trailing space (`"⣾ "`). */
export const SPINNER_WIDTH = 2;

function hexByte(n) {
  return Math.max(0, Math.min(255, Math.trunc(n)))
    .toString(16)
    .padStart(2, "0");
}

/** Integer animation step index for timestamp `now` (ms). */
export function animStep(now) {
  return typeof now === "number" && Number.isFinite(now) && now >= 0
    ? Math.floor(now / ANIM_STEP_MS)
    : 0;
}

/** Active braille spinner glyph for timestamp `now` (ms). */
export function brailleFrame(now) {
  return ORBIT_FRAMES[animStep(now) % ORBIT_FRAMES.length];
}

/**
 * Shimmer wave center in terminal columns for `now` across `spanCols`.
 * Sweeps left-to-right with `span = spanCols + 6` and lead-in `-3`.
 */
export function shimmerCenter(now, spanCols) {
  const safeCols =
    typeof spanCols === "number" && Number.isFinite(spanCols)
      ? Math.max(1, Math.ceil(spanCols))
      : 1;
  const span = safeCols + SHIMMER_SPAN_PAD;
  return ((animStep(now) * SHIMMER_SPEED) % span) - SHIMMER_LEAD_IN;
}

/** Continuous `#rrggbb` shimmer color at column `col` for wave `center`. */
export function shimmerColorAt(col, center, radius = SHIMMER_RADIUS) {
  const r =
    typeof radius === "number" && Number.isFinite(radius) && radius > 0 ? radius : SHIMMER_RADIUS;
  const t = Math.max(0, 1 - Math.abs(col - center) / r) ** SHIMMER_GAMMA;
  const red = Math.trunc(BASE_RGB[0] + (PEAK_RGB[0] - BASE_RGB[0]) * t);
  const green = Math.trunc(BASE_RGB[1] + (PEAK_RGB[1] - BASE_RGB[1]) * t);
  const blue = Math.trunc(BASE_RGB[2] + (PEAK_RGB[2] - BASE_RGB[2]) * t);
  return `#${hexByte(red)}${hexByte(green)}${hexByte(blue)}`;
}

/**
 * Splits `text` into contiguous `{ text, color }` runs for a left-to-right blue
 * shimmer wave. Grapheme-safe and coalesced so adjacent identical colors share
 * one `Text` node while preserving exact text and terminal cell width.
 */
export function shimmerRuns(text, now, opts = {}) {
  const raw = String(text ?? "");
  if (!raw) return [];
  const offsetCols =
    typeof opts.offsetCols === "number" && Number.isFinite(opts.offsetCols) ? opts.offsetCols : 0;
  const spanCols =
    typeof opts.spanCols === "number" && Number.isFinite(opts.spanCols)
      ? opts.spanCols
      : offsetCols + displayWidth(raw);
  const center = shimmerCenter(now, spanCols);
  const radius = opts.radius ?? SHIMMER_RADIUS;
  const clusters = graphemesOf(raw);
  const runs = [];
  let col = offsetCols;
  for (const g of clusters) {
    const w = cellWidth(g);
    const pos = col + (w > 1 ? 0.5 : 0);
    const prev = runs[runs.length - 1];
    // Foreground color on plain ASCII spaces is invisible; keep spaces attached
    // to the preceding run so padded table columns do not emit per-space nodes.
    if (g === " " && prev) {
      prev.text += g;
    } else {
      const color = shimmerColorAt(pos, center, radius);
      if (prev && prev.color === color) {
        prev.text += g;
      } else {
        runs.push({ text: g, color });
      }
    }
    col += w;
  }
  return runs;
}

/** Builds a `Text` node for the active braille spinner glyph. */
export function spinnerNode(Text, now, suffix = " ") {
  return Text({
    color: SPINNER_COLOR,
    children: [`${brailleFrame(now)}${suffix}`],
  });
}

/** Builds coalesced shimmering `Text` nodes for an active working text segment. */
export function shimmerNodes(Text, text, now, opts = {}) {
  const runs = shimmerRuns(text, now, opts);
  const bold = opts.bold === true;
  return runs.map((run) =>
    Text({
      color: run.color,
      ...(bold ? { bold: true } : {}),
      children: [run.text],
    }),
  );
}

/**
 * Renders a fitted horizontal sequence of styled items where items with
 * `shimmer: true` share one continuous left-to-right shimmer wave across the
 * full row width, while non-shimmer items keep their theme styles (`error`,
 * `success`, `warning`, `dimColor`) and still advance the column offset.
 */
export function shimmerLineNodes(Text, items, now, opts = {}) {
  let totalCols = 0;
  const measured = [];
  for (const item of items) {
    const text = String(item?.text ?? "");
    const w = displayWidth(text);
    measured.push({ item, text, offsetCols: totalCols });
    totalCols += w;
  }
  const spanCols =
    typeof opts.spanCols === "number" && Number.isFinite(opts.spanCols) ? opts.spanCols : totalCols;
  const nodes = [];
  if (opts.spinner) {
    nodes.push(spinnerNode(Text, now, typeof opts.spinner === "string" ? opts.spinner : " "));
  }
  for (const { item, text, offsetCols } of measured) {
    if (!text) continue;
    if (item.shimmer) {
      nodes.push(
        ...shimmerNodes(Text, text, now, {
          offsetCols,
          spanCols,
          bold: item.bold === true,
          radius: opts.radius,
        }),
      );
    } else {
      const { text: _t, shimmer: _s, ...style } = item;
      nodes.push(Text({ ...style, children: [text] }));
    }
  }
  return nodes;
}
