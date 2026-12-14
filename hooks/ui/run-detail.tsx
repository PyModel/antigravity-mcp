/**
 * The selected run: its name and state, the view tabs, and the three views
 * that answer "what is happening", "what did it say" and "what can I
 * inspect", plus Details for everything that does not belong in the reading
 * flow (full prompt, ids, paths, versions, raw events).
 */
import type { RenderNode } from "claude-code";
import type { AgyRunEvent } from "../../types/index";
import { clipCols, displayWidth, formatClock, formatElapsed, sanitizeText } from "../parser.js";
import { ACTIVE_STATES } from "../store.js";
import type { MonitorView } from "../view-state.ts";
import { activeQueryFor, type Ctx } from "./context.ts";
import { activityLine, monitorState, runTitle, shortRunId, stateLine } from "./look.js";
import { modelBadge, spokenBadge } from "./model-badge.js";
import { detailsBody, bridgeRows, recoveryText } from "./run-facts.tsx";
import { pageBody } from "./page-body.tsx";
import { outputBody } from "./output-view.tsx";
import { shimmerNodes, spinnerNode, SPINNER_WIDTH } from "./shimmer.js";
import {
  baseName,
  blank,
  cycleControl,
  matchExcerpt,
  dim,
  hotkeyFor,
  line,
  middlePath,
  parentDir,
  sectionLabel,
  wrapLines,
} from "./ui.ts";

const VIEWS: ReadonlyArray<{ id: MonitorView; label: string; hotkey: string }> = [
  { id: "activity", label: "Activity", hotkey: "1" },
  { id: "output", label: "Output", hotkey: "2" },
  { id: "files", label: "Files", hotkey: "3" },
  { id: "details", label: "Details", hotkey: "d" },
];

const FILE_WORDS: Record<string, string> = {
  A: "added",
  M: "modified",
  D: "deleted",
  T: "type",
  R: "renamed",
};
const FILE_COLORS: Record<string, string> = {
  A: "success",
  M: "warning",
  D: "error",
  T: "ide",
  R: "ide",
};

/** The stop request's own row: confirming, waiting, or refused. */
function stopRows(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  if (!selected?.runId) return [];
  if (ctx.stopConfirm === selected.runId && ACTIVE_STATES.has(selected.state)) {
    const gap = cols < 34 ? 1 : 2;
    const compact = cols < 24;
    const promptBudget = cols - 16 - gap * 2;
    const promptText =
      promptBudget < 8
        ? clipCols("Stop?", promptBudget)
        : clipCols(`Stop ${runTitle(selected)}?`, promptBudget);
    const id = shortRunId(selected.runId);
    const target = compact
      ? `Stop ${id}?`
      : `${id} · ${selected.write ? "may write" : "read-only"}`;
    const workspace = selected.cwd ?? "workspace unknown";
    const inline = cols - displayWidth(target) - 3;
    return [
      line(ui, inline >= 10 ? `${target} · ${middlePath(workspace, inline)}` : target, cols, {
        color: "warning",
      }),
      ...(inline < 10
        ? [
            dim(
              ui,
              compact
                ? `${selected.write ? "write" : "read"} · ${middlePath(workspace, cols - 8)}`
                : middlePath(workspace, cols),
              cols,
            ),
          ]
        : []),
      ...(selected.write && ctx.bodyRows >= 7
        ? [dim(ui, "Stop leaves existing changes in place.", cols)]
        : []),
      ui.Box({
        flexDirection: "row",
        columnGap: gap,
        children: [
          ...(compact ? [] : [line(ui, promptText, promptBudget, { color: "warning" })]),
          ui.Button({
            key: "agy-stop-confirm",
            hotkey: hotkeyFor(ctx.search.open, "y"),
            plain: true,
            onPress: () => ctx.act.confirmStop(),
            children: [ui.Text({ color: "error", children: ["Stop"] })],
          }),
          ui.Button({
            key: "agy-stop-cancel",
            hotkey: hotkeyFor(ctx.search.open, "n"),
            plain: true,
            dimColor: true,
            autoFocus: true,
            onPress: () => ctx.act.cancelStop(),
            children: [ui.Text({ children: [compact ? "Back" : "Cancel"] })],
          }),
        ],
      }),
    ];
  }
  const request = ctx.stopRequest;
  if (!request || request.runId !== selected.runId) return [];
  if (request.error) {
    return [
      line(ui, `Stop request failed: ${sanitizeText(request.error, 120)}`, cols, {
        color: "error",
      }),
    ];
  }
  return [line(ui, "Stopping… waiting for the bridge to confirm", cols, { color: "warning" })];
}

/** Columns the title wraps in: a spinning title gives up the spinner's cells. */
/** One width whether or not the title spins, so motion never re-wraps it. */
function titleCols(ctx: Pick<Ctx, "cols">) {
  return Math.max(4, ctx.cols - SPINNER_WIDTH);
}

/**
 * Name, state and elapsed: the three facts a supervisor reads first. While the
 * selected run runs (and motion is allowed), its first title line carries the
 * spinner and the shimmer, the pane's one moving thing.
 */
export function runHeader(ctx: Ctx) {
  const { ui, cols, selected, now } = ctx;
  if (!selected) return [];
  const lines = wrapLines(runTitle(selected), titleCols(ctx), ctx.bodyRows >= 7 ? 2 : 1);
  const out = lines.map((text, i) => {
    const heading = {
      weight: "semibold" as const,
      size: "heading" as const,
      wrap: "truncate-end" as const,
    };
    if (!ctx.animate) return ui.Text({ ...heading, children: [text] });
    if (i > 0) {
      // A hanging indent keeps the second line under the first line's text.
      return ui.Text({ ...heading, children: [`${" ".repeat(SPINNER_WIDTH)}${text}`] });
    }
    return ui.Text({
      ...heading,
      children: [spinnerNode(ui.Text, now), ...shimmerNodes(ui.Text, text, now)],
    });
  });
  const look = monitorState(selected.state);
  const outside = ctx.roomy && !ctx.list.some((t) => t.id === selected.id);
  const id = selected.runId ? shortRunId(selected.runId) : "";
  const parts = [stateLine(selected, now)];
  if (outside) parts.unshift("Pinned");
  if (id) {
    if (displayWidth([...parts, id].join(" · ")) > cols) {
      parts.splice(0, parts.length, `${outside ? "Pinned · " : ""}${look.word} ${id}`);
    } else parts.push(id);
  }
  if (ACTIVE_STATES.has(selected.state) && typeof selected.updatedAt === "number" && cols >= 44) {
    parts.push(`activity ${formatElapsed(Math.max(0, now - selected.updatedAt))} ago`);
  }
  // The model goes right after the state, only when the whole line still fits:
  // it never pushes the state, id or activity out of view.
  const badge = modelBadge(selected, ctx.snapshot?.models);
  const shown = badge ? (badge.legs?.text ?? badge.failover ?? badge.short) : "";
  const badgeText = badge && ctx.isScreenReader ? spokenBadge(badge) : shown;
  if (badgeText && displayWidth([...parts, badgeText].join(" · ")) <= cols) {
    parts.splice(1, 0, badgeText);
  }
  out.push(
    ui.Text({
      ...(look.color ? { color: look.color } : { dimColor: true }),
      tabular: true,
      wrap: "truncate-end",
      children: [clipCols(parts.join(" · "), cols)],
    }),
  );
  return out;
}

/** `1 Activity  2 Output  3 Files  d Details` */
export function viewTabs(ctx: Ctx, compactScope = false) {
  const { ui, cols } = ctx;
  const hkCols = ctx.search.open ? 0 : 3;
  const widthOf = (len: number, gap: number) =>
    VIEWS.reduce((sum, v) => sum + hkCols + Math.min(v.label.length, len), 0) +
    gap * (VIEWS.length - 1);
  const compact = widthOf(99, 2) > cols;
  const tight = compact && widthOf(3, 1) > cols;
  if (compactScope || (tight && widthOf(2, 1) > cols)) {
    const index = VIEWS.findIndex((v) => v.id === ctx.view);
    const next = VIEWS[(index + 1) % VIEWS.length]!;
    return cycleControl(
      ui,
      cols,
      compactScope ? "! SCOPE" : VIEWS[index]!.label,
      "agy-view-more",
      hotkeyFor(ctx.search.open, "m"),
      () => ctx.act.setView(next.id),
      compactScope,
    );
  }
  return ui.Box({
    flexDirection: "row",
    columnGap: compact ? 1 : 2,
    children: VIEWS.map((v) => {
      const on = ctx.view === v.id;
      const text = tight ? v.label.slice(0, 2) : compact ? v.label.slice(0, 3) : v.label;
      return ui.Button({
        key: `agy-view-${v.id}`,
        hotkey: hotkeyFor(ctx.search.open, v.hotkey),
        plain: true,
        onPress: () => ctx.act.setView(v.id),
        children: [
          ui.Text({
            ...(on ? { weight: "semibold" as const } : {}),
            underline: on,
            dimColor: !on,
            children: [text],
          }),
        ],
      });
    }),
  });
}

/** `step 13 · tool`, or `update` for an event with no step. */
function stepWords(ev: AgyRunEvent) {
  if (!(ev.step > 0)) return "update";
  const type = ev.stepType ? sanitizeText(ev.stepType, 24) : "";
  return type ? `step ${ev.step} · ${type}` : `step ${ev.step}`;
}

/** `steps 8, 11, 13 · tool` for a run of events that reported no text. */
function foldedStepWords(group: AgyRunEvent[]) {
  if (group.length === 1) return stepWords(group[0] as AgyRunEvent);
  const steps = [...new Set(group.filter((ev) => ev.step > 0).map((ev) => ev.step))].sort(
    (a, b) => a - b,
  );
  if (steps.length === 0) return `${group.length} updates`;
  const types = new Set(group.map((ev) => (ev.stepType ? sanitizeText(ev.stepType, 24) : "")));
  const type = types.size === 1 ? [...types][0] : "";
  let list: string;
  if (steps.length === 1) list = `step ${steps[0]}`;
  else if (steps.length <= 5) list = `steps ${steps.join(", ")}`;
  else list = `steps ${steps[0]}–${steps[steps.length - 1]} (${steps.length})`;
  return type ? `${list} · ${type}` : list;
}

/**
 * RECENT rows, newest first. Consecutive events that reported no text fold
 * into one row stamped with the newest time, so opaque tool steps read as one
 * line instead of a column of "nothing to say". Events with text keep a row each.
 */
export function recentRows(events: AgyRunEvent[]): string[] {
  const rows: string[] = [];
  let group: AgyRunEvent[] = [];
  const flush = () => {
    if (group.length === 0) return;
    rows.push(`${formatClock((group[0] as AgyRunEvent).at)}  ${foldedStepWords(group)}`);
    group = [];
  };
  for (const ev of [...events].reverse()) {
    const text = sanitizeText(ev.text ?? "", 120);
    if (!text) {
      group.push(ev);
      continue;
    }
    flush();
    rows.push(`${formatClock(ev.at)}  ${stepWords(ev)}  ${text}`);
  }
  flush();
  return rows;
}

/** Activity: what is happening now, and the last events the bridge reported. */
export function activityBody(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  if (!selected) return [dim(ui, "Select a run to see what it is doing.", cols)];
  const query = activeQueryFor(ctx, "activity");
  const needle = query.toLowerCase();
  const active = ACTIVE_STATES.has(selected.state);
  const now = activityLine(selected);
  const summaryText = active
    ? now.text
    : selected.error
      ? sanitizeText(selected.error, 200)
      : now.grounded
        ? now.text
        : "Finished with no final activity line reported.";
  const summaryGrounded = active ? now.grounded : Boolean(selected.error || now.grounded);
  const rawEvents = selected.runId ? (ctx.events[selected.runId] ?? []) : [];
  const hints = recoveryText(ctx);
  const formattedEvents = [...hints, ...recentRows(rawEvents).slice(0, 4)];

  if (needle) {
    const matchedSummary = summaryText.toLowerCase().includes(needle);
    const matchedEvents = formattedEvents.filter((row) => row.toLowerCase().includes(needle));
    const total = 1 + formattedEvents.length;
    const matched = (matchedSummary ? 1 : 0) + matchedEvents.length;
    const out: RenderNode[] = [
      dim(ui, `${matched} of ${total} activity row(s) match "${query}"`, cols, { tabular: true }),
    ];
    if (matchedSummary) {
      out.push(
        sectionLabel(ui, active ? "NOW" : "OUTCOME", cols),
        line(
          ui,
          matchExcerpt(summaryText, query, cols),
          cols,
          summaryGrounded ? {} : { dimColor: true },
        ),
      );
    }
    if (matchedEvents.length > 0) {
      if (matchedSummary) out.push(blank(ui));
      out.push(sectionLabel(ui, "RECENT", cols));
      for (const row of matchedEvents)
        out.push(dim(ui, matchExcerpt(row, query, cols), cols, { tabular: true }));
    }
    if (matched === 0) out.push(dim(ui, "No activity row matches the search.", cols));
    return out;
  }

  const out: RenderNode[] = [
    sectionLabel(ui, active ? "NOW" : "OUTCOME", cols),
    line(
      ui,
      summaryText,
      cols,
      !active && selected.error ? { color: "error" } : summaryGrounded ? {} : { dimColor: true },
    ),
  ];
  for (const hint of hints) {
    for (const segment of wrapLines(hint, cols, 32))
      out.push(line(ui, segment, cols, { color: "warning" }));
  }
  if (formattedEvents.length > hints.length) {
    out.push(blank(ui), sectionLabel(ui, "RECENT", cols));
    for (const row of formattedEvents.slice(hints.length))
      out.push(dim(ui, row, cols, { tabular: true }));
  } else if (selected.state === "running") {
    out.push(blank(ui), dim(ui, "No earlier events reported for this run.", cols));
  }
  if (active && selected.error) {
    out.push(
      blank(ui),
      line(ui, `error: ${sanitizeText(selected.error, 200)}`, cols, { color: "error" }),
    );
  }
  return out;
}

function fileRow(
  ctx: Ctx,
  file: { code: string; path: string; gitignored?: boolean },
  index: number,
) {
  const { ui, cols } = ctx;
  const name = baseName(file.path);
  const dir = parentDir(file.path);
  const word = cols < 20 ? file.code : (FILE_WORDS[file.code] ?? file.code);
  // The record's path is sanitized and bounded; only an intact one is worth copying.
  const canCopy = file.path.length < 240 && !file.path.endsWith("...");
  const fixedW = displayWidth(word) + 1 + (canCopy ? 5 : 0);
  const avail = Math.max(4, cols - fixedW);
  let shownName: string;
  let shownDir = "";
  if (!dir) {
    shownName = clipCols(name, avail);
  } else {
    const maxNameW = Math.min(displayWidth(name), Math.max(8, Math.floor(avail * 0.6)));
    shownName = clipCols(name, Math.min(avail, maxNameW));
    const dirBudget = avail - displayWidth(shownName) - 1;
    if (dirBudget >= 4) shownDir = middlePath(dir, dirBudget);
  }
  const query = activeQueryFor(ctx, "files");
  if (
    query &&
    file.path.toLowerCase().includes(query.toLowerCase()) &&
    !`${shownName} ${shownDir}`.toLowerCase().includes(query.toLowerCase())
  ) {
    shownName = matchExcerpt(file.path, query, avail);
    shownDir = "";
  }
  const children: RenderNode[] = [
    ui.Text({
      ...(FILE_COLORS[file.code] ? { color: FILE_COLORS[file.code] } : { dimColor: true }),
      children: [word],
    }),
    ui.Text({ wrap: "truncate-end", children: [shownName] }),
  ];
  if (shownDir) {
    children.push(ui.Text({ dimColor: true, wrap: "truncate-end", children: [shownDir] }));
  }
  if (canCopy) {
    children.push(
      ui.Button({
        key: `agy-file-${index}`,
        plain: true,
        dimColor: true,
        onPress: (press) => ctx.act.copyPath(file.path, press.surface),
        children: [ui.Text({ children: ["copy"] })],
      }),
    );
  }
  return ui.Box({ flexDirection: "row", columnGap: 1, children });
}

/** Files: what this run changed, as the bridge tracked it. Names first, directories second. */
function filesBody(ctx: Ctx) {
  const { ui, cols, selected, detail } = ctx;
  const only = (rows: RenderNode[]) => ({ head: rows, rows: [] as RenderNode[] });
  if (!selected) return only([dim(ui, "Select a run to see what it changed.", cols)]);
  if (!selected.runId) {
    return only([
      dim(ui, "No run id yet; the file list shows once the bridge names the run.", cols),
    ]);
  }
  if (!detail || detail.runId !== selected.runId) {
    return only([dim(ui, "Opening Files loads this run's record.", cols)]);
  }
  if (detail.status === "loading" && !detail.files)
    return only([dim(ui, "Loading the run record…", cols)]);
  if (detail.status === "error") {
    return only([
      line(
        ui,
        `Could not load the run: ${sanitizeText(detail.error ?? "unknown error", 140)}`,
        cols,
        {
          color: "error",
        },
      ),
    ]);
  }
  const out = [];
  if (detail.scopeViolation) {
    out.push(
      line(ui, "WRITE SCOPE VIOLATION: files changed outside the allowed scope", cols, {
        color: "error",
      }),
    );
  }
  const files = detail.files;
  if (!files) {
    out.push(
      dim(
        ui,
        selected.write
          ? "The bridge tracked no files under this run's roots; none are guessed from timing or git."
          : "Read-only run: nothing attributed. Workspace git changes are not this run's.",
        cols,
      ),
    );
    return { head: out, rows: [] };
  }
  if (files.total === 0) {
    out.push(
      dim(
        ui,
        files.reason
          ? `${files.reason} · no changes observed. Verify the workspace.`
          : ACTIVE_STATES.has(selected.state)
            ? "No changes observed so far."
            : "No file changed under this run's roots.",
        cols,
      ),
    );
    return { head: out, rows: [] };
  }
  out.push(
    dim(ui, `${files.total} file(s) changed under this run's roots while it ran`, cols, {
      tabular: true,
    }),
  );
  // The caveats lead: they stay visible while the file rows scroll.
  if (files.truncated) {
    out.push(
      dim(
        ui,
        `The server cut this list; ${Math.max(0, files.total - files.list.length)} more not returned`,
        cols,
        { tabular: true },
      ),
    );
  }
  out.push(dim(ui, "Names only; changes are not attributed to the run.", cols));
  const query = activeQueryFor(ctx, "files");
  const needle = query.toLowerCase();
  const matchedList = needle
    ? files.list.filter((f) => {
        const word = FILE_WORDS[f.code] ?? f.code;
        return f.path.toLowerCase().includes(needle) || word.toLowerCase().includes(needle);
      })
    : files.list;
  if (needle) {
    out.push(
      dim(ui, `${matchedList.length} of ${files.list.length} file(s) match "${query}"`, cols, {
        tabular: true,
      }),
    );
  }
  if (matchedList.length === 0) {
    return { head: out, rows: [dim(ui, "No file matches the search.", cols)] };
  }
  const rows = matchedList.map((file, index) => () => fileRow(ctx, file, index));
  return { head: out, rows };
}

/** Reserve the actual fixed rows, including confirmation, before sizing each body. */
export function selectedRun(ctx: Ctx) {
  const { ui, cols, selected, bodyRows } = ctx;
  if (!selected) {
    return [dim(ui, "No run selected.", cols), blank(ui), ...bridgeRows(ctx)].slice(0, bodyRows);
  }
  const stop = stopRows(ctx);
  const header = runHeader(ctx);
  if (stop.length && bodyRows <= header.length + stop.length + 1) {
    return [...header.slice(0, Math.max(0, bodyRows - stop.length)), ...stop].slice(-bodyRows);
  }
  const fixed = [...header, ...stop, viewTabs(ctx)];
  // Leave room for the reader or a page of results and its pager before spending rows on the title.
  const minBody = ctx.view === "files" && ctx.detail?.scopeViolation ? 3 : 2;
  while (fixed.length > 1 && bodyRows - fixed.length < minBody) fixed.shift();
  const room = Math.max(1, bodyRows - fixed.length);
  const bodyCtx = { ...ctx, bodyRows: room };
  if (ctx.view === "files") {
    const { head, rows } = filesBody(bodyCtx);
    const reserve = rows.length
      ? Math.min(room, rows.length > (ctx.scrollable ? 50 : 1) ? 2 : 1)
      : 0;
    const shown = head.slice(0, room - reserve);
    // Both content rows may be needed for files and navigation. Move the warning into the tabs.
    if (!shown.length && ctx.detail?.scopeViolation && ctx.detail.runId === selected.runId) {
      fixed[fixed.length - 1] = viewTabs(ctx, true);
    }
    return [...fixed, ...shown, ...pageBody(bodyCtx, rows, room - shown.length, "files")];
  }
  if (ctx.view === "output") return [...fixed, ...outputBody(bodyCtx)];
  if (ctx.view === "details") {
    return [...fixed, ...pageBody(bodyCtx, detailsBody(bodyCtx), room, "details")];
  }
  const activity = activityBody(bodyCtx);
  if (room < 3 && !activeQueryFor(ctx, "activity")) activity.shift();
  return [...fixed, ...pageBody(bodyCtx, activity, room, "activity")];
}
