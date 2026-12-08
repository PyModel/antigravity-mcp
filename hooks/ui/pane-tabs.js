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
  formatClock,
  formatTokens,
  sanitizeText,
  truncateCols,
} from "../parser.js";
import { ACTIVE_STATES, PROBLEM_STATES, lookOf } from "../store.js";
import {
  headerLine,
  metaLines,
  progressLine,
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

/** One selectable task row: a plain Button whose children are the row's segments. */
export function taskRow(ctx, task) {
  const selected = ctx.selected?.id === task.id;
  const quiet = !selected && task.state === "completed";
  const seg = rowSegments(task, ctx.cols, ctx.now, selected);
  return ctx.Button({
    key: `agy-task-${task.id}`,
    plain: true,
    onPress: () => ctx.act.select(task.id),
    children: [
      ctx.Text({ bold: selected, dimColor: quiet, children: [`${seg.marker}${seg.body}`] }),
      ctx.Text({ color: seg.color, bold: selected, dimColor: quiet, children: [seg.state] }),
      ...(seg.tail ? [ctx.Text({ dimColor: !selected, children: [seg.tail] })] : []),
    ],
  });
}

function progressRow(ctx, task) {
  const look = lookOf(task.state);
  const line = progressLine(task, ctx.now);
  const word = look.word;
  const rest = line.slice(word.length);
  return ctx.Box({
    flexDirection: "row",
    children: [
      ctx.Text({ color: look.color, bold: true, children: [truncateCols(word, ctx.cols)] }),
      // `rest` is built from clean parts and starts with " | ": keep its spacing.
      ctx.Text({
        wrap: "truncate-end",
        children: [clipCols(rest, Math.max(1, ctx.cols - word.length))],
      }),
    ],
  });
}

/** The selected task's whole name, wrapped to at most `maxRows` rows. */
function titleRows(ctx, task, maxRows) {
  const full = taskTitle(task);
  const rows = Math.min(maxRows, Math.max(1, Math.ceil(displayWidth(full) / ctx.cols)));
  const text = rows === 1 ? truncateCols(full, ctx.cols) : clipCols(full, rows * ctx.cols);
  return {
    rows,
    el: ctx.Text({ bold: true, wrap: rows === 1 ? "truncate-end" : "wrap", children: [text] }),
  };
}

function eventRows(ctx, task) {
  const list = task.runId && Array.isArray(ctx.events?.[task.runId]) ? ctx.events[task.runId] : [];
  return list
    .slice(-3)
    .reverse()
    .map((ev) => {
      const step = ev.step > 0 ? `s${ev.step}${ev.stepType ? ` ${ev.stepType}` : ""}` : "update";
      return dim(
        ctx,
        `${formatClock(ev.at)} ${step}: ${sanitizeText(ev.text, 300) || "(no preview)"}`,
      );
    });
}

function emptyState(ctx) {
  const lines = [plain(ctx, "No AGY tasks in this session yet.")];
  if (ctx.cols >= 40) {
    lines.push(dim(ctx, "Ask Claude to delegate work to AGY; each task shows here."));
  }
  return lines;
}

/** Finished rows for Live: problems first, then the newest successes; the selected one kept. */
function liveFinished(ctx, count) {
  const { finished } = ctx.tasks;
  const problems = finished.filter((t) => PROBLEM_STATES.has(t.state));
  const rest = finished.filter((t) => !PROBLEM_STATES.has(t.state));
  const ordered = [...problems, ...rest].slice(0, count);
  const sel = ctx.selected;
  if (sel && !ACTIVE_STATES.has(sel.state) && count > 0 && !ordered.some((t) => t.id === sel.id)) {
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
  if (tasks.active.length === 0 && tasks.finished.length === 0) return emptyState(ctx);
  let avail = ctx.budget;
  const out = [];
  const header = headerLine(ctx.cols);
  if (header && avail > 4) {
    out.push(ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] }));
    avail -= 1;
  }
  const primary = selected ? 2 : 0;
  const activeRows = tasks.active.slice(0, Math.max(tasks.active.length ? 1 : 0, avail - primary));
  avail -= activeRows.length + primary;
  const minFinished = tasks.active.length === 0 ? 1 : 0;
  const finishedRows = liveFinished(ctx, Math.max(minFinished, Math.min(3, avail)));
  avail -= finishedRows.length;
  for (const t of activeRows) out.push(taskRow(ctx, t));
  for (const t of finishedRows) out.push(taskRow(ctx, t));
  if (!selected) return out;

  if (avail >= 3) {
    out.push(blank(ctx));
    avail -= 1;
  }
  const title = titleRows(ctx, selected, avail >= 4 ? 2 : 1);
  avail -= title.rows - 1;
  out.push(title.el, progressRow(ctx, selected));
  const ws = workspaceLine(selected, ctx.cols);
  const secondary = [...(ws ? [ws] : []), ...metaLines(selected)];
  if (selected.error) secondary.push(`error: ${sanitizeText(selected.error, 400)}`);
  for (const line of secondary.slice(0, Math.max(0, avail))) {
    out.push(line.startsWith("error: ") ? plain(ctx, line, { color: "error" }) : dim(ctx, line));
  }
  avail -= Math.min(secondary.length, Math.max(0, avail));
  for (const row of eventRows(ctx, selected).slice(0, Math.max(0, avail))) out.push(row);
  return out;
}

const HISTORY_SOURCE =
  "Source: this AGY server process, in memory since it started. Older runs: ask Claude for list_runs.";

/** History: finished runs, newest first, a page at a time; problems can be filtered. */
export function historyBody(ctx) {
  const { tasks, selected } = ctx;
  const onlyProblems = ctx.historyFilter === "failed";
  const all = tasks.finished;
  const list = onlyProblems ? all.filter((t) => PROBLEM_STATES.has(t.state)) : all;
  const problems = all.filter((t) => PROBLEM_STATES.has(t.state)).length;
  const out = [dim(ctx, HISTORY_SOURCE)];
  out.push(
    ctx.Box({
      flexDirection: "row",
      columnGap: 2,
      children: [
        ctx.Text({
          children: [
            truncateCols(`${all.length} finished, ${problems} need a look`, ctx.cols - 22),
          ],
        }),
        ctx.Button({
          key: "agy-history-filter",
          label: onlyProblems ? "Show all" : "Problems only",
          hotkey: "f",
          plain: true,
          onPress: ctx.act.toggleFilter,
        }),
      ],
    }),
  );
  if (list.length === 0) {
    out.push(
      dim(
        ctx,
        onlyProblems
          ? "No failed, timed-out, interrupted or unknown runs."
          : "No finished runs in this server process yet.",
      ),
    );
    return out;
  }
  const detail =
    selected && !ACTIVE_STATES.has(selected.state) && list.some((t) => t.id === selected.id);
  const header = headerLine(ctx.cols);
  const fixed = out.length + (header ? 1 : 0) + 1 + (detail ? 2 : 0);
  const pageSize = Math.max(2, ctx.budget - fixed);
  const pages = Math.max(1, Math.ceil(list.length / pageSize));
  const page = Math.min(ctx.historyPage ?? 0, pages - 1);
  if (header) out.push(ctx.Text({ dimColor: true, children: [clipCols(header, ctx.cols)] }));
  for (const t of list.slice(page * pageSize, (page + 1) * pageSize)) out.push(taskRow(ctx, t));
  const nav = [ctx.Text({ dimColor: true, children: [`page ${page + 1}/${pages}`] })];
  if (page + 1 < pages) {
    nav.push(
      ctx.Button({
        key: "agy-history-older",
        label: "Older",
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
        label: "Newer",
        hotkey: "p",
        plain: true,
        onPress: () => ctx.act.page(page - 1),
      }),
    );
  }
  out.push(ctx.Box({ flexDirection: "row", columnGap: 2, children: nav }));
  if (detail) {
    out.push(progressRow(ctx, selected));
    out.push(
      selected.error
        ? plain(ctx, `error: ${selected.error}`, { color: "error" })
        : dim(ctx, metaLines(selected)[0]),
    );
  }
  return out;
}

const FILE_WORDS = { A: "added", M: "modified", D: "deleted", T: "type", R: "renamed" };

/** Files: what the selected run changed, as the server tracked it, never inferred. */
export function filesBody(ctx) {
  const { selected, detail } = ctx;
  if (!selected) return [dim(ctx, "No task selected. Pick one on the Live or History tab.")];
  const out = [
    plain(ctx, `${taskTitle(selected)} | ${lookOf(selected.state).word}`, { bold: true }),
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
  if (rec.length) out.push(dim(ctx, rec.join(" | ")));
  if (detail.cwd) out.push(dim(ctx, `workspace ${clipStart(detail.cwd, ctx.cols - 10)}`));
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
  out.push(
    plain(
      ctx,
      `${files.total} file(s) this run changed${files.truncated ? ", list cut by the server" : ""}`,
    ),
  );
  const room = Math.max(1, ctx.budget - out.length - 2);
  const shown = files.list.slice(0, room);
  for (const f of shown) {
    const word = (FILE_WORDS[f.code] ?? f.code).padEnd(8);
    const tag = f.gitignored ? " [gitignored]" : "";
    out.push(aligned(ctx, `${word} ${clipStart(f.path, ctx.cols - 9 - tag.length)}${tag}`));
  }
  if (files.list.length > shown.length || files.total > files.list.length) {
    out.push(dim(ctx, `... ${files.total - shown.length} more; get_run lists them all`));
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
  for (const g of quota.groups.slice(0, 4)) {
    out.push(plain(ctx, sanitizeText(g.name, 40), { bold: true }));
    for (const b of (g.buckets ?? []).slice(0, 4)) {
      const name = sanitizeText(b.window ?? b.name ?? "?", 6).padEnd(6);
      if (b.disabled) {
        out.push(aligned(ctx, `  ${name}off`, { dimColor: true }));
        continue;
      }
      const left =
        typeof b.remainingFraction === "number"
          ? `${String(Math.round(b.remainingFraction * 100)).padStart(3)}% left`
          : "left not reported";
      const reset = resetWords(b.resetTime, ctx.now);
      out.push(aligned(ctx, `  ${name}${left}${reset ? `  ${reset}` : ""}`));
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
  out.push(...quotaLines(ctx));
  const cooldowns = Array.isArray(snap?.cooldowns) ? snap.cooldowns : [];
  if (cooldowns.length) {
    out.push(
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
    out.push(
      dim(
        ctx,
        `this server: ${formatTokens(spend.totalTokens)}${spend.budgetTokens ? `/${formatTokens(spend.budgetTokens)}` : ""} tok over ${runs} run(s)${unknown ? `, ${unknown} with incomplete usage` : ""}`,
      ),
    );
  }
  const models = Array.isArray(snap?.models) ? snap.models.slice(0, MAX_MODEL_BUTTONS) : null;
  if (!models) {
    out.push(dim(ctx, "Model list: not loaded yet. Refresh (r) loads it."));
    return out;
  }
  out.push(dim(ctx, "Use sets the default on this machine; a model named in a call still wins."));
  const current = snap?.preference?.model;
  models.forEach((m, index) => {
    const isCurrent = current === m.id;
    out.push(
      ctx.Box({
        flexDirection: "row",
        columnGap: 1,
        children: [
          ctx.Button({
            key: `agy-model-${index}`,
            plain: true,
            onPress: () => ctx.act.setModel(m.id),
            children: [
              ctx.Text({ bold: isCurrent, children: [isCurrent ? "> Default" : "  Use    "] }),
            ],
          }),
          ctx.Text({
            wrap: "truncate-end",
            dimColor: !isCurrent,
            children: [
              truncateCols(
                `${m.id}${m.name && m.name !== m.id ? ` - ${m.name}` : ""}`,
                Math.max(10, ctx.cols - 11),
              ),
            ],
          }),
        ],
      }),
    );
  });
  return out;
}

/** Output view: the selected run's output, neutralized and cut to the rows that fit. */
export function outputBody(ctx) {
  const { selected, detail } = ctx;
  const runId = selected?.runId;
  const title = `Output | run ${shortRunId(runId)}${detail?.output?.partial ? " | partial" : ""}`;
  const out = [plain(ctx, title, { bold: true })];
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
