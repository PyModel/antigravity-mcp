/**
 * The selected run: its name and state, the view tabs, and the three views
 * that answer "what is happening", "what did it say" and "what can I
 * inspect", plus Details for everything that does not belong in the reading
 * flow (full prompt, ids, paths, versions, raw events).
 */
import type { RenderNode } from "claude-code";
import { displayWidth, formatClock, formatElapsed, sanitizeText } from "../parser.js";
import { ACTIVE_STATES } from "../store.js";
import type { MonitorView } from "../view-state.ts";
import type { Ctx } from "./context.ts";
import {
  activityLine,
  identityLine,
  monitorState,
  runTitle,
  shortRunId,
  stateLine,
} from "./look.js";
import { outputBody } from "./output-view.tsx";
import { baseName, dim, line, middlePath, sectionLabel, wrapLines } from "./ui.ts";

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

/** Hotkeys stand down while a search field is open, so typing is only typing. */
function hotkey(ctx: Ctx, key: string): string | undefined {
  return ctx.search.open ? undefined : key;
}

/** The stop request's own row: confirming, waiting, or refused. */
function stopRows(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  if (!selected) return [];
  if (ctx.stopConfirm === selected.id) {
    return [
      ui.Box({
        flexDirection: "row",
        columnGap: 2,
        children: [
          ui.Text({
            color: "warning",
            wrap: "truncate-end",
            children: [`Stop ${runTitle(selected)}?`],
          }),
          ui.Button({
            key: "agy-stop-confirm",
            hotkey: hotkey(ctx, "y"),
            plain: true,
            onPress: () => ctx.act.confirmStop(),
            children: [ui.Text({ color: "error", children: ["Stop"] })],
          }),
          ui.Button({
            key: "agy-stop-cancel",
            hotkey: hotkey(ctx, "n"),
            plain: true,
            onPress: () => ctx.act.cancelStop(),
            children: [ui.Text({ dimColor: true, children: ["Cancel"] })],
          }),
        ],
      }),
    ];
  }
  const request = ctx.stopRequest;
  if (!request || request.runId !== selected.id) return [];
  if (request.error) {
    return [
      line(ui, `Stop request failed: ${sanitizeText(request.error, 120)}`, cols, {
        color: "error",
      }),
    ];
  }
  return [line(ui, "Stopping… waiting for the bridge to confirm", cols, { color: "warning" })];
}

/** Name, state and elapsed: the three facts a supervisor reads first. */
export function runHeader(ctx: Ctx) {
  const { ui, cols, selected, now } = ctx;
  if (!selected) return [];
  const out = wrapLines(runTitle(selected), cols, 2).map((text) =>
    ui.Text({ bold: true, wrap: "truncate-end", children: [text] }),
  );
  const look = monitorState(selected.state);
  const parts = [stateLine(selected, now)];
  if (ACTIVE_STATES.has(selected.state) && typeof selected.updatedAt === "number" && cols >= 44) {
    parts.push(`activity ${formatElapsed(Math.max(0, now - selected.updatedAt))} ago`);
  }
  out.push(
    ui.Text({
      ...(look.color ? { color: look.color } : { dimColor: true }),
      wrap: "truncate-end",
      children: [parts.join(" · ").slice(0, cols)],
    }),
  );
  out.push(...stopRows(ctx));
  return out;
}

/** `1 Activity  2 Output  3 Files  d Details` */
export function viewTabs(ctx: Ctx) {
  const { ui, cols } = ctx;
  const compact = cols < 34;
  return ui.Box({
    flexDirection: "row",
    columnGap: compact ? 1 : 2,
    children: VIEWS.map((v) => {
      const on = ctx.view === v.id;
      return ui.Button({
        key: `agy-view-${v.id}`,
        hotkey: hotkey(ctx, v.hotkey),
        plain: true,
        onPress: () => ctx.act.setView(v.id),
        children: [
          ui.Text({
            bold: on,
            underline: on,
            dimColor: !on,
            children: [compact ? v.label.slice(0, 3) : v.label],
          }),
        ],
      });
    }),
  });
}

/** Activity: what is happening now, and the last events the bridge reported. */
export function activityBody(ctx: Ctx) {
  const { ui, cols, selected } = ctx;
  if (!selected) return [dim(ui, "Select a run to see what it is doing.", cols)];
  const now = activityLine(selected);
  const out = [
    sectionLabel(ui, "NOW", cols),
    line(ui, now.text, cols, now.grounded ? {} : { dimColor: true }),
  ];
  const events = selected.runId ? (ctx.events[selected.runId] ?? []) : [];
  if (events.length > 0) {
    out.push(sectionLabel(ui, "RECENT", cols));
    for (const ev of [...events].reverse().slice(0, 4)) {
      const step =
        ev.step > 0 ? `step ${ev.step}${ev.stepType ? ` ${ev.stepType}` : ""}` : "update";
      const text = sanitizeText(ev.text ?? "", 120) || "no text reported";
      out.push(dim(ui, `${formatClock(ev.at)}  ${step}  ${text}`, cols));
    }
  } else if (selected.state === "running") {
    out.push(dim(ui, "No earlier events reported for this run.", cols));
  }
  if (selected.error) {
    out.push(line(ui, `error: ${sanitizeText(selected.error, 200)}`, cols, { color: "error" }));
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
  const path = middlePath(file.path, Math.max(8, cols - displayWidth(name) - 12));
  const word = FILE_WORDS[file.code] ?? file.code;
  const children: RenderNode[] = [
    ui.Text({
      ...(FILE_COLORS[file.code] ? { color: FILE_COLORS[file.code] } : { dimColor: true }),
      children: [`${word} `],
    }),
    ui.Text({ wrap: "truncate-end", children: [name] }),
    ui.Text({ dimColor: true, wrap: "truncate-end", children: [` ${path}`] }),
  ];
  // The record's path is sanitized and bounded; only an intact one is worth copying.
  if (file.path.length < 240 && !file.path.endsWith("...")) {
    children.push(
      ui.Button({
        key: `agy-file-${index}`,
        plain: true,
        dimColor: true,
        onPress: () => ctx.act.copyPath(file.path),
        children: [ui.Text({ dimColor: true, children: ["copy"] })],
      }),
    );
  }
  return ui.Box({ flexDirection: "row", columnGap: 1, children });
}

/** Files: what this run changed, as the bridge tracked it. Names first, paths second. */
export function filesBody(ctx: Ctx): { head: RenderNode[]; rows: RenderNode[] } {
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
        `No file changed under this run's roots${files.reason ? ` (${files.reason})` : ""}.`,
        cols,
      ),
    );
    return { head: out, rows: [] };
  }
  out.push(dim(ui, `${files.total} file(s) changed under this run's roots while it ran`, cols));
  // The caveats lead: they stay visible while the file rows scroll.
  if (files.truncated) {
    out.push(
      dim(
        ui,
        `The server cut this list; ${Math.max(0, files.total - files.list.length)} more not returned`,
        cols,
      ),
    );
  }
  out.push(dim(ui, "Names only; changes are not attributed to the run.", cols));
  const shown = files.list.slice(0, 50);
  const rows = shown.map((file, index) => fileRow(ctx, file, index));
  const hidden = files.list.length - shown.length;
  if (hidden > 0) rows.push(dim(ui, `+${hidden} more in this run's record`, cols));
  return { head: out, rows };
}

/** Details: everything that stays out of the reading flow. */
export function detailsBody(ctx: Ctx) {
  const { ui, cols, selected, snapshot, detail } = ctx;
  if (!selected) return [dim(ui, "Select a run to see its details.", cols)];
  const out = [];
  const prompt = selected.prompt ?? selected.label ?? "";
  out.push(sectionLabel(ui, "PROMPT", cols));
  if (prompt) {
    for (const text of wrapLines(prompt, cols, 40)) out.push(line(ui, text, cols));
    if (prompt.includes("[prompt cut")) {
      out.push(
        dim(ui, "The prompt was cut at 2000 characters; the full brief is not stored.", cols),
      );
    }
  } else {
    out.push(dim(ui, "Not captured by this session.", cols));
  }
  out.push(sectionLabel(ui, "RUN", cols));
  const recordTitle =
    detail && detail.runId === selected.runId && detail.title
      ? sanitizeText(detail.title, 80)
      : null;
  const facts: Array<[string, string]> = [
    ["run id", selected.runId ?? "none yet"],
    ...(recordTitle ? ([["dispatched title", recordTitle]] as Array<[string, string]>) : []),
    ["tool", String(selected.tool ?? "unknown")],
    ["model", selected.model ? sanitizeText(selected.model, 60) : "not reported"],
    ["effort", selected.effort ? sanitizeText(selected.effort, 20) : "not reported"],
    ["mode", selected.write ? "may write" : "read-only"],
    ["workspace", selected.cwd ? sanitizeText(selected.cwd, 200) : "not reported"],
    ["session", selected.sessionId ? sanitizeText(selected.sessionId, 60) : "not reported"],
  ];
  for (const [key, value] of facts) out.push(dim(ui, `${key}: ${value}`, cols));
  out.push(sectionLabel(ui, "CHECKS", cols));
  out.push(dim(ui, "verification: not reported by this bridge", cols));
  out.push(dim(ui, "review: not reported by this bridge", cols));
  out.push(sectionLabel(ui, "RAW EVENTS", cols));
  const events = selected.runId ? (ctx.events[selected.runId] ?? []) : [];
  if (events.length === 0) {
    out.push(dim(ui, "none reported", cols));
  } else {
    for (const ev of events) {
      out.push(
        dim(
          ui,
          `${formatClock(ev.at)} step ${ev.step} ${sanitizeText(ev.stepType ?? "", 24)} ${sanitizeText(ev.text ?? "", 80)}`,
          cols,
        ),
      );
    }
  }
  out.push(sectionLabel(ui, "BRIDGE", cols));
  out.push(dim(ui, identityLine(snapshot, ctx.sep), cols));
  const preference = snapshot?.preference as { model?: string; effort?: string } | undefined;
  out.push(
    dim(
      ui,
      `default model: ${preference?.model ? sanitizeText(preference.model, 40) : "not reported"} — ask Claude to change it`,
      cols,
    ),
  );
  out.push(
    dim(ui, `run ${shortRunId(selected.runId)} · ${monitorState(selected.state).word}`, cols),
  );
  return out;
}

/** The whole selected-run section: header, tabs, and the open view. */
export function selectedRun(ctx: Ctx) {
  const { ui, cols } = ctx;
  if (!ctx.selected) {
    return [dim(ui, "No run selected.", cols)];
  }
  // Output owns the one scrolling Box. Files scrolls only its rows, so the
  // count and caveats stay on screen; every other view scrolls as a whole.
  if (ctx.view === "files") {
    const { head, rows } = filesBody(ctx);
    return [
      ...runHeader(ctx),
      viewTabs(ctx),
      ...head,
      ...(ctx.scrollable
        ? [ui.Box({ flexDirection: "column", overflowY: "scroll", children: rows })]
        : rows),
    ];
  }
  let body = activityBody(ctx);
  if (ctx.view === "output") body = outputBody(ctx);
  else if (ctx.view === "details") body = detailsBody(ctx);
  return [
    ...runHeader(ctx),
    viewTabs(ctx),
    ...(ctx.view !== "output" && ctx.scrollable
      ? [ui.Box({ flexDirection: "column", overflowY: "scroll", children: body })]
      : body),
  ];
}
