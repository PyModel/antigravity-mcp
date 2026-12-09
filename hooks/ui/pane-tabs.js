/**
 * Tab bodies of the AGY monitor pane. Each builder returns an array of
 * elements sized to `ctx.cols` and, where the tab has a height budget, to
 * `ctx.budget` rows. Pure drawing: no state writes, no I/O; presses call
 * the handlers in `ctx.act`.
 */
import {
  clipCols,
  clipStart,
  displayWidth,
  fitCols,
  formatClock,
  formatTokens,
  sanitizeText,
  splitCellChunk,
  truncateCols,
} from "../parser.js";
import { ACTIVE_STATES, PROBLEM_STATES, lookOf } from "../store.js";
import {
  headerLine,
  metaLines,
  progressParts,
  rowSegments,
  shortRunId,
  taskTitle,
  workspaceLine,
} from "./look.js";
import { shimmerLineNodes, SPINNER_WIDTH } from "./shimmer.js";

const MAX_SCROLL_ROWS = 200;

function isFanoutTask(task) {
  return Boolean(task && (task.tool === "delegate_many" || task.fanout));
}

/**
 * Why a fan-out parent has no record. Only a call that returned its legs can say
 * the answers came back inline; a background call returned just a run id.
 */
function fanoutMissingHint(ctx, task) {
  return task?.callOutcome === "answered"
    ? dim(ctx, "Leg answers were returned inline to delegate_many.")
    : dim(ctx, "Each leg run keeps its own record.");
}

function isUnknownRunIdError(err) {
  return typeof err === "string" && /\bunknown run_id\b/i.test(err);
}

function dim(ctx, text) {
  return ctx.Text({
    dimColor: true,
    wrap: "truncate-end",
    children: [truncateCols(text, ctx.cols)],
  });
}

function plain(ctx, text, extra = {}) {
  return ctx.Text({ wrap: "truncate-end", ...extra, children: [truncateCols(text, ctx.cols)] });
}

/** A row of already-clean text whose spacing is part of its layout. */
function aligned(ctx, text, extra = {}) {
  return ctx.Text({ wrap: "truncate-end", ...extra, children: [clipCols(text, ctx.cols)] });
}

function blank(ctx) {
  return ctx.Text({ children: [" "] });
}

/** One selectable task row: colored selection cursor/ID, title, state, and active elapsed. */
export function taskRow(ctx, task) {
  const selected = ctx.selected?.id === task.id;
  const quiet = !selected && task.state === "completed";
  const activeTime = selected || task.state === "running";
  const animate = !ctx.isScreenReader && (task.state === "running" || task.state === "starting");
  const seg = rowSegments(task, ctx.cols, ctx.now, selected);
  const lead = `${seg.marker}${seg.id}`;
  const statusNodes = animate
    ? shimmerLineNodes(
        ctx.Text,
        [
          { text: seg.state, bold: selected, shimmer: true },
          ...(seg.tail
            ? [
                {
                  text: seg.tail,
                  bold: selected,
                  ...(activeTime ? { shimmer: true } : { dimColor: true }),
                },
              ]
            : []),
        ],
        ctx.now,
      )
    : [
        ctx.Text({ color: seg.color, bold: selected, children: [seg.state] }),
        ...(seg.tail
          ? [
              ctx.Text({
                ...(activeTime ? { color: seg.color, bold: selected } : { dimColor: true }),
                children: [seg.tail],
              }),
            ]
          : []),
      ];
  return ctx.Button({
    key: `agy-task-${task.id}`,
    plain: true,
    onPress: () => ctx.act.select(task.id),
    children: [
      ctx.Text({
        ...(selected ? { color: "success", bold: true } : { dimColor: quiet }),
        children: [lead],
      }),
      ctx.Text({ bold: selected, dimColor: quiet, children: [seg.title] }),
      ...statusNodes,
    ],
  });
}

function sepOf(ctx) {
  return typeof ctx.sep === "string" ? ctx.sep : " | ";
}

function progressRow(ctx, task) {
  const sep = sepOf(ctx);
  const sepW = displayWidth(sep);
  const parts = progressParts(task, ctx.now);
  const animate =
    !ctx.isScreenReader && (task.state === "running" || task.state === "starting") && ctx.cols >= 8;
  const fitted = [];
  let used = animate ? SPINNER_WIDTH : 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    const needSep = i > 0 ? sepW : 0;
    const room = ctx.cols - used - needSep;
    if (room < 3) break;
    const text = truncateCols(p.text, room);
    if (!text) break;
    if (i > 0) fitted.push({ text: sep, dimColor: true });
    if (animate && p.color !== "success" && !p.dimColor) {
      fitted.push({ text, ...(p.bold ? { bold: true } : {}), shimmer: true });
    } else {
      const { text: _ignored, ...style } = p;
      fitted.push({ text, ...style });
    }
    used += needSep + displayWidth(text);
  }
  const children = animate
    ? shimmerLineNodes(ctx.Text, fitted, ctx.now, { spinner: " " })
    : fitted.map(({ text, shimmer: _s, ...style }) => ctx.Text({ ...style, children: [text] }));
  return ctx.Box({ flexDirection: "row", children });
}

/**
 * Word-wraps clean single-line text into at most `maxRows` lines of width
 * `<= cols`, cutting the final line with `...` when more text remains.
 */
function wrapToLines(raw, cols, maxRows) {
  const clean = sanitizeText(raw, 2000);
  if (!clean || cols <= 0 || maxRows <= 0) return [""];
  if (maxRows === 1 || displayWidth(clean) <= cols) return [clipCols(clean, cols)];
  const words = clean.split(" ");
  const lines = [];
  let cur = "";
  let i = 0;
  while (i < words.length && lines.length < maxRows) {
    const word = words[i];
    const isLast = lines.length === maxRows - 1;
    const candidate = cur ? `${cur} ${word}` : word;
    if (displayWidth(candidate) <= cols) {
      cur = candidate;
      i += 1;
      continue;
    }
    if (isLast) {
      const rest = [cur, ...words.slice(i)].filter(Boolean).join(" ");
      lines.push(clipCols(rest, cols));
      cur = "";
      i = words.length;
      break;
    }
    if (cur) {
      lines.push(cur);
      cur = "";
      continue;
    }
    // Single unbroken token wider than `cols`: slice by grapheme cells so
    // wide characters and UTF-16 surrogate pairs are never split.
    const [piece, rest] = splitCellChunk(word, cols);
    lines.push(piece);
    if (rest) words[i] = rest;
    else i += 1;
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [""];
}

/** The selected task's whole name, rendered as individual rows matching `wrapToLines`. */
function titleRows(ctx, task, maxRows) {
  const full = taskTitle(task);
  const lines = wrapToLines(full, ctx.cols, maxRows);
  return {
    rows: lines.length,
    els: lines.map((line) => ctx.Text({ bold: true, wrap: "truncate-end", children: [line] })),
  };
}

function eventRows(ctx, task) {
  const list = task.runId && Array.isArray(ctx.events?.[task.runId]) ? ctx.events[task.runId] : [];
  return list
    .slice(-3)
    .reverse()
    .map((ev) => {
      const step = ev.step > 0 ? `s${ev.step}${ev.stepType ? ` ${ev.stepType}` : ""}` : "update";
      const preview = sanitizeText(String(ev.text ?? "").replace(/^…+/, ""), 300) || "(no preview)";
      return dim(ctx, `${formatClock(ev.at)} ${step}: ${preview}`);
    });
}

function refusalSummaryLine(ctx) {
  const refused = Array.isArray(ctx.tasks.refused) ? ctx.tasks.refused : [];
  if (refused.length === 0) return null;
  const reason = refused.find((r) => r.error)?.error;
  const head = `${refused.length} ${refused.length === 1 ? "call" : "calls"} not started`;
  return dim(ctx, reason ? `${head}: ${sanitizeText(reason, 160)}` : head);
}

function emptyState(ctx) {
  const lines = [plain(ctx, "No AGY tasks in this session yet.")];
  if (ctx.cols >= 40) {
    lines.push(dim(ctx, "Ask Claude to delegate work to AGY; each task shows here."));
  }
  const faults = Array.isArray(ctx.hookFaults) ? ctx.hookFaults : [];
  const latest = faults.length > 0 ? faults[faults.length - 1] : null;
  if (latest && (ctx.connection?.status === "unavailable" || ctx.fresh?.status === "error")) {
    const repeat = latest.count > 1 ? ` (x${latest.count})` : "";
    lines.push(
      dim(ctx, `Last fault [${latest.kind}]: ${sanitizeText(latest.message, 120)}${repeat}`),
    );
  }
  return lines;
}

/** Active rows for Live: newest first, with the selected active task pinned. */
function liveActive(ctx, count) {
  if (count <= 0 || ctx.tasks.active.length === 0) return [];
  const ordered = ctx.tasks.active.slice(0, count);
  const sel = ctx.selected;
  if (sel && ACTIVE_STATES.has(sel.state) && !ordered.some((t) => t.id === sel.id)) {
    ordered[ordered.length - 1] = sel;
  }
  return ordered;
}

/** Finished rows for Live: problems first, then the newest successes; the selected one kept. */
function liveFinished(ctx, count) {
  if (count <= 0) return [];
  const { finished } = ctx.tasks;
  const problems = finished.filter((t) => PROBLEM_STATES.has(t.state));
  const rest = finished.filter((t) => !PROBLEM_STATES.has(t.state));
  const ordered = [...problems, ...rest].slice(0, count);
  const sel = ctx.selected;
  if (sel && !ACTIVE_STATES.has(sel.state) && !ordered.some((t) => t.id === sel.id)) {
    ordered[ordered.length - 1] = sel;
  }
  return ordered;
}

/**
 * Live on a host without body scrolling (Claude Code before 2.1.337): the list
 * and the selected task's detail share the row budget. Short panes drop events
 * first, then metadata, then extra finished rows; the selected task's name and
 * state always stay.
 */
function liveBodyBudgeted(ctx) {
  const { tasks, selected } = ctx;
  const refused = Array.isArray(tasks.refused) ? tasks.refused : [];
  if (tasks.active.length === 0 && tasks.finished.length === 0) {
    if (refused.length > 0) {
      const lines = [refusalSummaryLine(ctx)];
      if (ctx.cols >= 40 && ctx.budget >= 2) {
        lines.push(dim(ctx, "Ask Claude to delegate work to AGY; each task shows here."));
      }
      return lines;
    }
    return emptyState(ctx);
  }
  const sep = sepOf(ctx);
  let avail = ctx.budget;
  const out = [];
  const header = headerLine(ctx.cols);
  if (header && avail > 4) {
    out.push(ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] }));
    avail -= 1;
  }
  const primary = selected ? Math.min(2, avail) : 0;
  const refusalRow = refused.length > 0 && avail - primary >= 2 ? refusalSummaryLine(ctx) : null;
  if (refusalRow) avail -= 1;
  const activeCount = Math.max(0, Math.min(tasks.active.length, avail - primary));
  const activeRows = liveActive(ctx, activeCount);
  avail -= activeRows.length + primary;
  const finishedRows = liveFinished(ctx, Math.max(0, Math.min(3, avail)));
  avail -= finishedRows.length;
  for (const t of activeRows) out.push(taskRow(ctx, t));
  for (const t of finishedRows) out.push(taskRow(ctx, t));
  if (refusalRow) out.push(refusalRow);
  if (!selected || primary === 0) return out;

  if (avail >= 3) {
    out.push(blank(ctx));
    avail -= 1;
  }
  const title = titleRows(ctx, selected, avail >= 4 ? 2 : 1);
  avail -= title.rows - 1;
  out.push(...title.els);
  if (primary >= 2) out.push(progressRow(ctx, selected));
  const ws = workspaceLine(selected, ctx.cols);
  const secondary = [...(ws ? [ws] : []), ...metaLines(selected, sep)];
  for (const line of secondary.slice(0, Math.max(0, avail))) {
    out.push(dim(ctx, line));
  }
  avail -= Math.min(secondary.length, Math.max(0, avail));
  if (selected.error && avail > 0) {
    const errLines = wrapToLines(
      `error: ${sanitizeText(selected.error, 400)}`,
      ctx.cols,
      Math.min(3, avail),
    );
    for (const line of errLines) out.push(plain(ctx, line, { color: "error" }));
    avail -= errLines.length;
  }
  for (const row of eventRows(ctx, selected).slice(0, Math.max(0, avail))) out.push(row);
  return out;
}

/**
 * Live: active tasks, a few finished ones, then the selected task's name,
 * state and step, its workspace and metadata, and its last three events.
 */
export function liveBody(ctx) {
  if (ctx.scrollable === false) return liveBodyBudgeted(ctx);
  const { tasks, selected } = ctx;
  const refused = Array.isArray(tasks.refused) ? tasks.refused : [];
  if (tasks.active.length === 0 && tasks.finished.length === 0) {
    if (refused.length > 0) {
      const lines = [refusalSummaryLine(ctx)];
      if (ctx.cols >= 40) {
        lines.push(dim(ctx, "Ask Claude to delegate work to AGY; each task shows here."));
      }
      return lines;
    }
    return emptyState(ctx);
  }
  const sep = sepOf(ctx);
  const out = [];
  const header = headerLine(ctx.cols);
  if (header) {
    out.push(ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] }));
  }
  const activeRows = liveActive(ctx, Math.min(tasks.active.length, MAX_SCROLL_ROWS));
  const finishedCap = Math.max(0, MAX_SCROLL_ROWS - activeRows.length);
  const finishedRows = liveFinished(ctx, Math.min(tasks.finished.length, finishedCap));
  for (const t of activeRows) out.push(taskRow(ctx, t));
  for (const t of finishedRows) out.push(taskRow(ctx, t));
  const refusalRow = refusalSummaryLine(ctx);
  if (refusalRow) out.push(refusalRow);
  if (!selected) return out;

  out.push(blank(ctx));
  const title = titleRows(ctx, selected, 2);
  out.push(...title.els);
  out.push(progressRow(ctx, selected));
  const ws = workspaceLine(selected, ctx.cols);
  const secondary = [...(ws ? [ws] : []), ...metaLines(selected, sep)];
  for (const line of secondary) {
    out.push(dim(ctx, line));
  }
  if (selected.error) {
    const errLines = wrapToLines(`error: ${sanitizeText(selected.error, 400)}`, ctx.cols, 4);
    for (const line of errLines) out.push(plain(ctx, line, { color: "error" }));
  }
  for (const row of eventRows(ctx, selected)) out.push(row);
  return out;
}

const HISTORY_SOURCE =
  "Source: this AGY server process, in memory since it started. Older runs: ask Claude for list_runs.";

/** History: finished runs, newest first, a page at a time; problems can be filtered. */
export function historyBody(ctx) {
  const { tasks, selected } = ctx;
  const sep = sepOf(ctx);
  const onlyProblems = ctx.historyFilter === "failed";
  const all = tasks.finished;
  const list = onlyProblems ? all.filter((t) => PROBLEM_STATES.has(t.state)) : all;
  const problems = all.filter((t) => PROBLEM_STATES.has(t.state)).length;
  const out = [];
  const summary = `${all.length} finished, ${problems} ${problems === 1 ? "needs" : "need"} a look`;
  const filterLabel =
    ctx.cols < 34
      ? onlyProblems
        ? "All"
        : "Problems"
      : onlyProblems
        ? "Show all"
        : "Problems only";
  const filterBtn = ctx.Button({
    key: "agy-history-filter",
    label: filterLabel,
    hotkey: "f",
    plain: true,
    onPress: ctx.act.toggleFilter,
  });
  const filterGap = ctx.cols < 34 ? 1 : 2;
  const countRoom = ctx.cols - (3 + displayWidth(filterLabel)) - filterGap;
  const sourceRows = ctx.cols >= 24 || countRoom >= 8 ? [dim(ctx, HISTORY_SOURCE)] : [];
  const summaryRows =
    countRoom >= 8
      ? [
          ctx.Box({
            flexDirection: "row",
            columnGap: filterGap,
            children: [
              ctx.Text({ wrap: "truncate-end", children: [truncateCols(summary, countRoom)] }),
              filterBtn,
            ],
          }),
        ]
      : [plain(ctx, summary), filterBtn];
  const refLine = refusalSummaryLine(ctx);
  if (list.length === 0) {
    out.push(
      ...sourceRows,
      ...summaryRows,
      dim(
        ctx,
        onlyProblems
          ? "No failed, timed-out, interrupted or unknown runs."
          : "No finished runs in this server process yet.",
      ),
    );
    if (refLine) out.push(refLine);
    return out;
  }
  const showDetail =
    selected && !ACTIVE_STATES.has(selected.state) && list.some((t) => t.id === selected.id);
  const header = headerLine(ctx.cols);
  const headerRow = header
    ? ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] })
    : null;
  const detailRows = showDetail
    ? [
        progressRow(ctx, selected),
        selected.error
          ? plain(ctx, `error: ${selected.error}`, { color: "error" })
          : dim(ctx, metaLines(selected, sep)[0]),
      ]
    : [];
  // Without body scrolling the rows past the budget are cut, so place them by
  // what a person needs: a task row and the pager first, then the summary with
  // its filter, the selected run, the refusals, the column header, the source.
  let fits = { summary: true, detail: true, refusals: true, header: true, source: true };
  let pageSize;
  // A one-row pane holds the newest run alone; the pager needs a second row.
  const pagerFits = ctx.scrollable !== false || (ctx.budget ?? 20) >= 2;
  if (ctx.scrollable === false) {
    let room = Math.max(1, ctx.budget ?? 20) - (pagerFits ? 2 : 1);
    const take = (rows) => {
      if (rows <= room) {
        room -= rows;
        return true;
      }
      return false;
    };
    fits = {
      summary: take(summaryRows.length),
      detail: take(detailRows.length),
      refusals: take(refLine ? 1 : 0),
      header: take(headerRow ? 1 : 0),
      source: take(sourceRows.length),
    };
    pageSize = 1 + Math.max(0, room);
  } else {
    const fixedRows =
      sourceRows.length +
      summaryRows.length +
      (headerRow ? 1 : 0) +
      1 +
      detailRows.length +
      (refLine ? 1 : 0);
    pageSize = Math.min(MAX_SCROLL_ROWS, Math.max(10, (ctx.budget ?? 20) - fixedRows));
  }
  if (fits.source) out.push(...sourceRows);
  if (fits.summary) out.push(...summaryRows);
  const pages = Math.max(1, Math.ceil(list.length / pageSize));
  const page = Math.min(ctx.historyPage ?? 0, pages - 1);
  if (headerRow && fits.header) out.push(headerRow);
  for (const t of list.slice(page * pageSize, (page + 1) * pageSize)) out.push(taskRow(ctx, t));
  if (refLine && fits.refusals) out.push(refLine);
  const narrowNav = ctx.cols < 32;
  const tinyNav = ctx.cols < 20;
  const pageText = tinyNav
    ? `${page + 1}/${pages}`
    : narrowNav
      ? `p.${page + 1}/${pages}`
      : `page ${page + 1}/${pages}`;
  const nav = [ctx.Text({ dimColor: true, children: [pageText] })];
  if (page + 1 < pages) {
    nav.push(
      ctx.Button({
        key: "agy-history-older",
        label: tinyNav ? ">" : narrowNav ? "Old" : "Older",
        hotkey: "n",
        plain: true,
        onPress: () => ctx.act.page(page + 1),
      }),
    );
  }
  if (page > 0) {
    nav.push(
      ctx.Button({
        key: "agy-history-newer",
        label: tinyNav ? "<" : narrowNav ? "New" : "Newer",
        hotkey: "p",
        plain: true,
        onPress: () => ctx.act.page(page - 1),
      }),
    );
  }
  if (pagerFits) {
    out.push(ctx.Box({ flexDirection: "row", columnGap: narrowNav ? 1 : 2, children: nav }));
  }
  if (fits.detail) out.push(...detailRows);
  return out;
}

const FILE_WORDS = { A: "added", M: "modified", D: "deleted", T: "type", R: "renamed" };
const FILE_COLORS = { A: "success", M: "warning", D: "error", T: "ide", R: "ide" };

/** Files: what the selected run changed, as the server tracked it, never inferred. */
export function filesBody(ctx) {
  const { selected, detail } = ctx;
  const sep = sepOf(ctx);
  if (!selected) return [dim(ctx, "No task selected. Pick one on the Live or History tab.")];
  const out = [
    plain(ctx, `${taskTitle(selected)}${sep}${lookOf(selected.state).word}`, { bold: true }),
  ];
  if (!selected.runId) {
    out.push(dim(ctx, "No run id yet; the file list shows once the server names the run."));
    return out;
  }
  if (!detail || detail.runId !== selected.runId) {
    out.push(dim(ctx, "Inspect (i) loads this run's record and the files it changed."));
    return out;
  }
  if (detail.status === "loading" && !detail.files) {
    out.push(dim(ctx, "Loading the run record..."));
    return out;
  }
  if (detail.status === "error") {
    if (isFanoutTask(selected) && isUnknownRunIdError(detail.error)) {
      out.push(
        plain(ctx, "Fan-out parent has no stored run record on this server.", { color: "warning" }),
        fanoutMissingHint(ctx, selected),
      );
      return out;
    }
    out.push(
      plain(ctx, `Could not load the run: ${detail.error ?? "unknown error"}`, { color: "error" }),
    );
    return out;
  }
  const rec = [];
  if (detail.runState) rec.push(`record: ${detail.runState}`);
  if (detail.finishedReason) rec.push(`finished: ${detail.finishedReason}`);
  if (rec.length) out.push(dim(ctx, rec.join(sep)));
  if (detail.cwd) {
    out.push(
      dim(
        ctx,
        ctx.cols > 14
          ? `workspace ${clipStart(detail.cwd, Math.max(4, ctx.cols - 10))}`
          : clipStart(detail.cwd, ctx.cols),
      ),
    );
  }
  if (detail.error) out.push(plain(ctx, `error: ${detail.error}`, { color: "error" }));
  if (detail.scopeViolation) {
    out.push(
      plain(ctx, "WRITE SCOPE VIOLATION: files changed outside the allowed scope", {
        color: "error",
      }),
    );
  }
  const files = detail.files;
  if (!files) {
    out.push(
      dim(
        ctx,
        selected.write
          ? "The server tracked no files for this run; none are guessed from timing or git."
          : "Read-only run: nothing attributed. Workspace git changes are not this run's.",
      ),
    );
    return out;
  }
  if (files.total === 0) {
    out.push(dim(ctx, `This run changed no files${files.reason ? ` (${files.reason})` : ""}.`));
    return out;
  }
  const shown = files.list.slice(0, MAX_SCROLL_ROWS);
  const paneHidden = Math.max(0, files.list.length - shown.length);
  const serverOmitted = Math.max(0, files.total - files.list.length);
  const hasOmissions = paneHidden > 0 || serverOmitted > 0 || Boolean(files.truncated);
  out.push(plain(ctx, `${files.total} file(s) this run changed`));
  const compactFiles = ctx.cols < 40;
  for (const f of shown) {
    const word = compactFiles ? sanitizeText(f.code, 1) : (FILE_WORDS[f.code] ?? f.code).padEnd(8);
    const tag = f.gitignored ? (compactFiles ? " [ign]" : " [gitignored]") : "";
    const prefixW = displayWidth(word) + 1;
    const pathRoom = Math.max(4, ctx.cols - prefixW - tag.length);
    const color = FILE_COLORS[f.code];
    out.push(
      ctx.Box({
        flexDirection: "row",
        children: [
          ctx.Text({ ...(color ? { color } : {}), children: [word] }),
          ctx.Text({ wrap: "truncate-end", children: [` ${clipStart(f.path, pathRoom)}`] }),
          ...(tag ? [ctx.Text({ dimColor: true, children: [tag] })] : []),
        ],
      }),
    );
  }
  if (hasOmissions) {
    const note =
      paneHidden > 0 && serverOmitted > 0
        ? `... ${paneHidden} more hidden here (get_run shows them); server cut ${serverOmitted}`
        : paneHidden > 0 && files.truncated
          ? `... ${paneHidden} more hidden here (get_run shows them); list cut by server`
          : paneHidden > 0
            ? `... ${paneHidden} more hidden here; get_run shows them`
            : serverOmitted > 0
              ? `... ${serverOmitted} more cut by the server`
              : "... list cut by the server";
    out.push(dim(ctx, note));
  }
  out.push(dim(ctx, "Server write tracking; names only, no diff preview."));
  return out;
}

function spanWords(ms) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** agy reports ISO reset times; show how long until them. Other shapes pass through. */
export function resetWords(raw, now) {
  if (typeof raw !== "string" || !raw) return "";
  const at = /^\d{4}-\d{2}-\d{2}T/.test(raw) ? Date.parse(raw) : Number.NaN;
  if (!Number.isFinite(at)) return `resets ${sanitizeText(raw, 24)}`;
  return at <= now ? "reset due" : `resets in ${spanWords(at - now)}`;
}

/** Quota as agy reports it: one line per bucket, "not reported" where a figure is missing. */
function quotaLines(ctx) {
  const quota = ctx.snapshot?.quota;
  if (!quota) return [dim(ctx, "Quota: not loaded yet. Refresh (r) asks agy.")];
  if (!quota.available) {
    return [dim(ctx, `Quota: unavailable (${sanitizeText(quota.reason ?? "not reported", 100)})`)];
  }
  if (!Array.isArray(quota.groups) || quota.groups.length === 0) {
    return [dim(ctx, "Quota: not reported by agy.")];
  }
  const out = [];
  for (const g of quota.groups.slice(0, 20)) {
    out.push(plain(ctx, sanitizeText(g.name, 40), { bold: true }));
    for (const b of (g.buckets ?? []).slice(0, 10)) {
      const name = fitCols(b.window ?? b.name ?? "?", 6);
      if (b.disabled) {
        out.push(aligned(ctx, `  ${name} off`, { dimColor: true }));
        continue;
      }
      const pct =
        typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)
          ? Math.round(b.remainingFraction * 100)
          : null;
      const prefix = `  ${name} `;
      const prefixW = displayWidth(prefix);
      const leftRoom = Math.max(0, ctx.cols - prefixW);
      const rawLeft = pct !== null ? `${String(pct).padStart(3)}% left` : "left not reported";
      const shownLeft =
        pct === null && displayWidth(rawLeft) > leftRoom
          ? clipCols("n/a", leftRoom)
          : clipCols(rawLeft, leftRoom);
      const leftColor =
        pct === null ? undefined : pct >= 50 ? "success" : pct >= 15 ? "warning" : "error";
      const reset = resetWords(b.resetTime, ctx.now);
      const resetRoom = Math.max(0, ctx.cols - prefixW - displayWidth(shownLeft));
      const shownReset = reset && resetRoom >= 6 ? clipCols(`  ${reset}`, resetRoom) : "";
      out.push(
        ctx.Box({
          flexDirection: "row",
          children: [
            ctx.Text({ dimColor: true, children: [prefix] }),
            ...(shownLeft
              ? [
                  ctx.Text({
                    ...(leftColor ? { color: leftColor } : { dimColor: true }),
                    children: [shownLeft],
                  }),
                ]
              : []),
            ...(shownReset ? [ctx.Text({ dimColor: true, children: [shownReset] })] : []),
          ],
        }),
      );
    }
  }
  return out;
}

function defaultWords(snap) {
  const pref = snap?.preference;
  if (pref?.model) {
    return `${sanitizeText(pref.model, 40)}${pref.effort ? ` (${sanitizeText(pref.effort, 10)})` : ""}`;
  }
  if (!snap) return "not loaded yet";
  return snap.askModel ? "ask each time" : "routing chains (no fixed default)";
}

/** Models: who runs the work, the configured default vs what ran, quota, and the switch. */
export function modelsBody(ctx) {
  const snap = ctx.snapshot;
  const agy = snap?.server?.agyVersion;
  const allModels = Array.isArray(snap?.models) ? snap.models : null;
  const current = snap?.preference?.model;
  const out = [
    plain(ctx, `Provider: Antigravity via agy ${agy ? sanitizeText(agy, 20) : "(not reported)"}`),
    plain(ctx, `Default for new tasks: ${defaultWords(snap)}`),
  ];
  if (ctx.selected) {
    out.push(
      plain(
        ctx,
        `Selected task ran on: ${ctx.selected.model ? sanitizeText(ctx.selected.model, 40) : "not reported"}`,
      ),
    );
  }
  for (const el of quotaLines(ctx)) out.push(el);
  const cooldowns = Array.isArray(snap?.cooldowns)
    ? snap.cooldowns.filter((c) => c && typeof c.model === "string")
    : [];
  if (cooldowns.length) {
    const fmtCooldown = (c) => {
      const name = sanitizeText(c.model, 30);
      return typeof c.secondsLeft === "number" && Number.isFinite(c.secondsLeft)
        ? `${name} ${Math.max(0, Math.round(c.secondsLeft))}s`
        : name;
    };
    out.push(
      plain(ctx, `cooldown: ${cooldowns.map(fmtCooldown).join(", ")}`, { color: "warning" }),
    );
  }
  const spend = snap?.spend;
  if (spend && typeof spend.totalTokens === "number" && Number.isFinite(spend.totalTokens)) {
    const byModel = Array.isArray(spend.byModel) ? spend.byModel : [];
    const runs = byModel.reduce((n, r) => n + (Number.isFinite(r?.runs) ? r.runs : 0), 0);
    const unknown = byModel.reduce(
      (n, r) => n + (Number.isFinite(r?.unknownRuns) ? r.unknownRuns : 0),
      0,
    );
    const budgetPart =
      typeof spend.budgetTokens === "number" &&
      Number.isFinite(spend.budgetTokens) &&
      spend.budgetTokens > 0
        ? `/${formatTokens(spend.budgetTokens)}`
        : "";
    out.push(
      dim(
        ctx,
        `this server: ${formatTokens(spend.totalTokens)}${budgetPart} tok over ${runs} run(s)${unknown ? `, ${unknown} with incomplete usage` : ""}`,
      ),
    );
  }
  if (!allModels) {
    out.push(dim(ctx, "Model list: not loaded yet. Refresh (r) loads it."));
    return out;
  }
  if (allModels.length > 0) {
    out.push(dim(ctx, "Use sets the machine default; a model named in a call wins."));
  }
  const indexed = allModels.map((m, index) => ({ m, index }));
  const shown = indexed.slice(0, MAX_SCROLL_ROWS);
  if (current && shown.length > 0 && !shown.some(({ m }) => m.id === current)) {
    const savedIdx = allModels.findIndex((m) => m.id === current);
    if (savedIdx >= 0) {
      shown[shown.length - 1] = { m: allModels[savedIdx], index: savedIdx };
    }
  }
  let cutModels = allModels.length - shown.length;
  if (ctx.scrollable === false) {
    // No body scrolling (Claude Code before 2.1.337): the rows past the budget
    // are cut, so give model rows their room first, with at least one row that
    // switches the default, then a line saying how many models did not fit,
    // then fill what is left with the lines above.
    const budget = Math.max(1, ctx.budget ?? 20);
    const reserve = Math.min(shown.length, Math.max(1, budget - 2));
    const firstSwitch = shown.findIndex(({ m }) => m.id !== current);
    const picked = shown.slice(0, reserve);
    if (firstSwitch >= reserve) picked[picked.length - 1] = shown[firstSwitch];
    shown.splice(0, shown.length, ...picked);
    cutModels = allModels.length - shown.length;
    const noteRow = cutModels > 0 && budget - reserve >= 2 ? 1 : 0;
    if (!noteRow) cutModels = 0;
    out.splice(Math.max(0, budget - reserve - noteRow));
  }
  const narrow = ctx.cols < 24;
  const labelRoom = Math.max(4, ctx.cols - (narrow ? 6 : 10));
  for (const { m, index } of shown) {
    const isCurrent = current === m.id;
    const btnText = narrow
      ? isCurrent
        ? "> Def"
        : "  Use"
      : isCurrent
        ? "> Default"
        : "  Use    ";
    out.push(
      ctx.Box({
        flexDirection: "row",
        columnGap: 1,
        children: [
          ctx.Button({
            key: `agy-model-${index}`,
            plain: true,
            onPress: isCurrent ? () => {} : () => ctx.act.setModel(m.id),
            children: [
              ctx.Text({
                ...(isCurrent ? { color: "success", bold: true } : { color: "ide" }),
                children: [btnText],
              }),
            ],
          }),
          ctx.Text({
            wrap: "truncate-end",
            dimColor: !isCurrent,
            children: [
              truncateCols(`${m.id}${m.name && m.name !== m.id ? ` - ${m.name}` : ""}`, labelRoom),
            ],
          }),
        ],
      }),
    );
  }
  if (cutModels > 0) {
    const where = ctx.scrollable === false ? "; a taller pane shows them" : "";
    out.push(dim(ctx, `... ${cutModels} more model(s)${where}`));
  }
  return out;
}

/** Output view: the selected run's output, neutralized for scrolling. */
export function outputBody(ctx) {
  const { selected, detail } = ctx;
  const sep = sepOf(ctx);
  const runId = ctx.outputRunId ?? selected?.runId;
  const task = (runId && ctx.tasks?.byId?.get(runId)) || selected;
  const tabLabel = ctx.tab ? ctx.tab[0].toUpperCase() + ctx.tab.slice(1) : null;
  const titleParts = ["Output", `run ${shortRunId(runId)}`];
  if (detail?.output?.partial) titleParts.push("partial");
  if (tabLabel && ctx.cols >= 44) titleParts.push(`from ${tabLabel}`);
  const out = [plain(ctx, titleParts.join(sep), { bold: true })];
  if (!runId) return [...out, dim(ctx, "This task has no run id yet.")];
  if (!detail || detail.runId !== runId || (detail.status === "loading" && !detail.output)) {
    return [...out, dim(ctx, "Loading output...")];
  }
  if (detail.status === "error") {
    if (isFanoutTask(task) && isUnknownRunIdError(detail.error)) {
      return [
        ...out,
        plain(ctx, "Fan-out parent has no stored output on this server.", { color: "warning" }),
        fanoutMissingHint(ctx, task),
      ];
    }
    return [
      ...out,
      plain(ctx, `Could not load output: ${detail.error ?? "unknown error"}`, { color: "error" }),
    ];
  }
  const o = detail.output;
  if (!o || o.lines.length === 0) return [...out, dim(ctx, "The run has no output yet.")];
  // Without body scrolling, the newest lines that fit: under the title, and under
  // the notice when a row is left for it. One row holds the newest line alone.
  const unscrolled = ctx.scrollable === false;
  const underTitle = unscrolled ? Math.max(0, (ctx.budget ?? 20) - 1) : MAX_SCROLL_ROWS;
  const cut = o.cutLines > 0 || o.cutChars > 0 || o.lines.length > underTitle;
  const noticeFits = !unscrolled || underTitle >= 2;
  const room = unscrolled
    ? Math.max(1, cut && noticeFits ? underTitle - 1 : underTitle)
    : underTitle;
  const lines = o.lines.slice(-room);
  const hidden = o.lines.length - lines.length + o.cutLines;
  const rows = lines.map((l) =>
    ctx.Text({ wrap: "truncate-end", children: [clipCols(l || " ", ctx.cols)] }),
  );
  if (unscrolled && underTitle === 0) return rows;
  if ((hidden > 0 || o.cutChars > 0) && noticeFits) {
    out.push(dim(ctx, `last ${lines.length} line(s); ${hidden} earlier line(s) not shown`));
  }
  return [...out, ...rows];
}
