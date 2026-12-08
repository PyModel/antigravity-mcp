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

const MAX_MODEL_BUTTONS = 8;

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
  const seg = rowSegments(task, ctx.cols, ctx.now, selected);
  const lead = `${seg.marker}${seg.id}`;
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
      ctx.Text({ color: seg.color, bold: selected, children: [seg.state] }),
      ...(seg.tail
        ? [
            ctx.Text({
              ...(activeTime ? { color: seg.color, bold: selected } : { dimColor: true }),
              children: [seg.tail],
            }),
          ]
        : []),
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
  const children = [];
  let used = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i];
    const needSep = i > 0 ? sepW : 0;
    const room = ctx.cols - used - needSep;
    if (room < 3) break;
    const text = truncateCols(p.text, room);
    if (!text) break;
    if (i > 0) children.push(ctx.Text({ dimColor: true, children: [sep] }));
    const { text: _ignored, ...style } = p;
    children.push(ctx.Text({ ...style, children: [text] }));
    used += needSep + displayWidth(text);
  }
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
    // Single unbroken token wider than `cols`: take a cell chunk and continue.
    const chunk = clipCols(word, cols);
    const takeLen = chunk.endsWith("...") ? chunk.length - 3 : chunk.length;
    const piece = word.slice(0, Math.max(1, takeLen));
    lines.push(piece);
    words[i] = word.slice(piece.length);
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
 * Live: active tasks, a few finished ones, then the selected task's name,
 * state and step, its workspace and metadata, and its last three events.
 * Short panes drop events first, then metadata, then extra finished rows;
 * the selected task's name and state always stay.
 */
export function liveBody(ctx) {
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
  // Drop the source note only when stacked filter rows would crowd out the list.
  if (countRoom >= 8 || ctx.budget > 4) out.push(dim(ctx, HISTORY_SOURCE));
  if (countRoom >= 8) {
    out.push(
      ctx.Box({
        flexDirection: "row",
        columnGap: filterGap,
        children: [
          ctx.Text({ wrap: "truncate-end", children: [truncateCols(summary, countRoom)] }),
          filterBtn,
        ],
      }),
    );
  } else {
    out.push(plain(ctx, summary), filterBtn);
  }
  if (list.length === 0) {
    out.push(
      dim(
        ctx,
        onlyProblems
          ? "No failed, timed-out, interrupted or unknown runs."
          : "No finished runs in this server process yet.",
      ),
    );
    const refLine = refusalSummaryLine(ctx);
    if (refLine && out.length < ctx.budget) out.push(refLine);
    return out;
  }
  const refLine = refusalSummaryLine(ctx);
  let showRefusals = Boolean(refLine);
  let showDetail =
    selected && !ACTIVE_STATES.has(selected.state) && list.some((t) => t.id === selected.id);
  let header = headerLine(ctx.cols);
  const fixedRows = () =>
    out.length + (header ? 1 : 0) + 1 + (showDetail ? 2 : 0) + (showRefusals ? 1 : 0);
  if (ctx.budget - fixedRows() < 1) showRefusals = false;
  if (ctx.budget - fixedRows() < 1) showDetail = false;
  if (ctx.budget - fixedRows() < 1) header = null;
  const pageSize = Math.max(1, ctx.budget - fixedRows());
  const pages = Math.max(1, Math.ceil(list.length / pageSize));
  const page = Math.min(ctx.historyPage ?? 0, pages - 1);
  if (header) out.push(ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] }));
  for (const t of list.slice(page * pageSize, (page + 1) * pageSize)) out.push(taskRow(ctx, t));
  if (showRefusals && refLine) out.push(refLine);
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
  out.push(ctx.Box({ flexDirection: "row", columnGap: narrowNav ? 1 : 2, children: nav }));
  if (showDetail) {
    out.push(progressRow(ctx, selected));
    out.push(
      selected.error
        ? plain(ctx, `error: ${selected.error}`, { color: "error" })
        : dim(ctx, metaLines(selected, sep)[0]),
    );
  }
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
  const avail = Math.max(0, ctx.budget - out.length - 1);
  const showFooter = avail >= 4;
  const listBudget = Math.max(0, avail - (showFooter ? 1 : 0));
  const hasServerCuts = files.truncated || files.total > files.list.length;
  const needsOverflow = files.list.length > listBudget || hasServerCuts;
  const canShowOverflowRow = needsOverflow && listBudget >= 2;
  const room =
    listBudget === 0
      ? 0
      : canShowOverflowRow
        ? listBudget - 1
        : Math.min(listBudget, files.list.length);
  const shown = files.list.slice(0, room);
  const paneHidden = Math.max(0, files.list.length - shown.length);
  const serverOmitted = Math.max(0, files.total - files.list.length);
  const inlineOmit = !canShowOverflowRow
    ? paneHidden > 0 && serverOmitted > 0
      ? `, ${paneHidden} hidden here (get_run shows them), ${serverOmitted} cut by server`
      : paneHidden > 0 && files.truncated
        ? `, ${paneHidden} hidden here (get_run shows them), list cut by server`
        : paneHidden > 0
          ? `, ${paneHidden} hidden here (get_run shows them)`
          : serverOmitted > 0
            ? `, ${serverOmitted} cut by server`
            : files.truncated
              ? ", list cut by server"
              : ""
    : "";
  out.push(plain(ctx, `${files.total} file(s) this run changed${inlineOmit}`));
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
  if (canShowOverflowRow) {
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
  if (showFooter) out.push(dim(ctx, "Server write tracking; names only, no diff preview."));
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
  for (const g of quota.groups.slice(0, 4)) {
    out.push(plain(ctx, sanitizeText(g.name, 40), { bold: true }));
    for (const b of (g.buckets ?? []).slice(0, 4)) {
      const name = fitCols(b.window ?? b.name ?? "?", 6);
      if (b.disabled) {
        out.push(aligned(ctx, `  ${name} off`, { dimColor: true }));
        continue;
      }
      const pct =
        typeof b.remainingFraction === "number" ? Math.round(b.remainingFraction * 100) : null;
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
  const budget = Math.max(2, ctx.budget ?? 20);
  const allModels = Array.isArray(snap?.models) ? snap.models : null;
  const current = snap?.preference?.model;
  // Find the saved default in the full snapshot before applying the visible cap,
  // preserving at least one switchable alternative whenever available.
  let models = null;
  if (allModels) {
    const indexed = allModels.map((m, index) => ({ m, index }));
    const limited = indexed.slice(0, MAX_MODEL_BUTTONS);
    if (current && limited.length > 0 && !limited.some(({ m }) => m.id === current)) {
      const savedIdx = allModels.findIndex((m) => m.id === current);
      if (savedIdx >= 0) {
        limited[limited.length - 1] = { m: allModels[savedIdx], index: savedIdx };
      }
    }
    models = limited;
  }
  const hasSwitchable = Boolean(models && models.some(({ m }) => m.id !== current));
  // Reserve at least one actionable switch row whenever models exist, even at
  // the default inline height (4 body rows).
  const reserveForSwitch =
    models && models.length > 0 ? (budget >= 6 ? 2 : hasSwitchable && budget >= 3 ? 2 : 1) : 0;
  const out = [];
  const pushInfo = (el) => {
    if (out.length < budget - reserveForSwitch) out.push(el);
  };
  if (budget - reserveForSwitch >= 2) {
    pushInfo(
      plain(ctx, `Provider: Antigravity via agy ${agy ? sanitizeText(agy, 20) : "(not reported)"}`),
    );
    pushInfo(plain(ctx, `Default for new tasks: ${defaultWords(snap)}`));
  } else {
    pushInfo(plain(ctx, `Default for new tasks: ${defaultWords(snap)}`));
    pushInfo(
      plain(ctx, `Provider: Antigravity via agy ${agy ? sanitizeText(agy, 20) : "(not reported)"}`),
    );
  }
  if (ctx.selected) {
    pushInfo(
      plain(
        ctx,
        `Selected task ran on: ${ctx.selected.model ? sanitizeText(ctx.selected.model, 40) : "not reported"}`,
      ),
    );
  }
  for (const el of quotaLines(ctx)) pushInfo(el);
  const cooldowns = Array.isArray(snap?.cooldowns) ? snap.cooldowns : [];
  if (cooldowns.length) {
    pushInfo(
      plain(
        ctx,
        `cooldown: ${cooldowns.map((c) => `${sanitizeText(c.model, 30)} ${c.secondsLeft}s`).join(", ")}`,
        { color: "warning" },
      ),
    );
  }
  const spend = snap?.spend;
  if (spend && typeof spend.totalTokens === "number") {
    const byModel = Array.isArray(spend.byModel) ? spend.byModel : [];
    const runs = byModel.reduce((n, r) => n + (r.runs ?? 0), 0);
    const unknown = byModel.reduce((n, r) => n + (r.unknownRuns ?? 0), 0);
    pushInfo(
      dim(
        ctx,
        `this server: ${formatTokens(spend.totalTokens)}${spend.budgetTokens ? `/${formatTokens(spend.budgetTokens)}` : ""} tok over ${runs} run(s)${unknown ? `, ${unknown} with incomplete usage` : ""}`,
      ),
    );
  }
  if (!models) {
    if (out.length < budget)
      out.push(dim(ctx, "Model list: not loaded yet. Refresh (r) loads it."));
    return out;
  }
  const roomAfterInfo = Math.max(0, budget - out.length);
  if (roomAfterInfo === 0) return out;
  const showNote = roomAfterInfo > models.length || roomAfterInfo >= 3;
  if (showNote) {
    out.push(dim(ctx, "Use sets the machine default; a model named in a call wins."));
  }
  const listRoom = Math.max(0, budget - out.length);
  const totalModels = allModels.length;
  const needsMore = totalModels > listRoom;
  const showCount = needsMore && listRoom > 1 ? listRoom - 1 : Math.min(listRoom, models.length);
  let shown = models.slice(0, showCount);
  if (shown.length > 0 && current) {
    const hasCurrent = shown.some(({ m }) => m.id === current);
    const hasAlt = shown.some(({ m }) => m.id !== current);
    if (!hasCurrent) {
      const savedEntry = models.find(({ m }) => m.id === current);
      if (savedEntry) {
        if (shown.length === 1 && hasSwitchable) {
          // One button slot left: keep an actionable switch target rather than a no-op Default.
        } else {
          shown[shown.length - 1] = savedEntry;
        }
      }
    } else if (!hasAlt && hasSwitchable) {
      const altEntry = models.find(({ m }) => m.id !== current);
      if (altEntry) {
        shown = shown.length === 1 ? [altEntry] : [...shown.slice(0, shown.length - 1), altEntry];
      }
    }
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
  if (needsMore && out.length < budget) {
    out.push(dim(ctx, `... ${totalModels - shown.length} more model(s)`));
  }
  return out;
}

/** Output view: the selected run's output, neutralized and cut to the rows that fit. */
export function outputBody(ctx) {
  const { selected, detail } = ctx;
  const sep = sepOf(ctx);
  const runId = ctx.outputRunId ?? selected?.runId;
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
    return [
      ...out,
      plain(ctx, `Could not load output: ${detail.error ?? "unknown error"}`, { color: "error" }),
    ];
  }
  const o = detail.output;
  if (!o || o.lines.length === 0) return [...out, dim(ctx, "The run has no output yet.")];
  const room = Math.max(1, ctx.budget - 2);
  const lines = o.lines.slice(-room);
  const hidden = o.lines.length - lines.length + o.cutLines;
  if (hidden > 0 || o.cutChars > 0) {
    out.push(dim(ctx, `last ${lines.length} line(s); ${hidden} earlier line(s) not shown`));
  }
  for (const l of lines) {
    out.push(ctx.Text({ wrap: "truncate-end", children: [clipCols(l || " ", ctx.cols)] }));
  }
  return out;
}
