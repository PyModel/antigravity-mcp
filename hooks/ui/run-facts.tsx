/** The display text and the search index always come from the same retained facts. */
import type { RenderNode } from "claude-code";
import { formatClock, formatElapsed, sanitizeText } from "../parser.js";
import { activeQueryFor, type Ctx } from "./context.ts";
import { identityLine, connectionWords } from "./look.js";
import { legModel, modelBadge } from "./model-badge.js";
import { dim, line, matchExcerpt, sectionLabel, wrapLines } from "./ui.ts";

/** Leg states that are not a problem: settled well, or still under way. */
const LEG_FINE = new Set(["answered", "completed", "done", "ok", "success", "running", "queued"]);

export function bridgeStatus(
  snapshot: Ctx["snapshot"],
  connection: Ctx["connection"] | null,
  fresh: Ctx["fresh"] | null,
  nextRefresh: number | null,
  now: number,
) {
  const lines: string[] = [];
  if (connection?.status === "unavailable") {
    const conn = connectionWords(connection);
    const phase = connection.phase === "startup" ? "Startup failed" : "Connection lost";
    lines.push(`${phase}: ${conn.word} · ${conn.hint}`);
    if (connection.message) lines.push(sanitizeText(connection.message, 200));
  } else if (fresh?.error) {
    lines.push(`Refresh: ${sanitizeText(fresh.error, 200)}`);
  }
  if (fresh?.lastSuccessAt != null) {
    lines.push(
      `Last contact: ${formatClock(fresh.lastSuccessAt)} · ${formatElapsed(now - fresh.lastSuccessAt)} ago`,
    );
  }
  if (nextRefresh !== null) lines.push(`Next refresh: ${formatClock(nextRefresh)}`);
  else if (fresh?.status === "refreshing") lines.push("Refresh in progress");
  const previous = Array.isArray(snapshot?.faults)
    ? [...snapshot.faults]
        .reverse()
        .find((f) => f?.component === "launcher" && typeof f.summary === "string")
    : undefined;
  if (previous) {
    const code = typeof previous.code === "string" ? ` (${previous.code})` : "";
    lines.push(sanitizeText(`Previous launcher fault${code}: ${previous.summary}`, 260));
  }
  return lines;
}

type Fact = {
  text: string;
  section?: boolean;
  copy?: { key: string; value: string };
  warning?: boolean;
};

function record(ctx: Ctx) {
  return ctx.detail?.runId === ctx.selected?.runId ? ctx.detail : null;
}

export function recoveryText(ctx: Ctx): string[] {
  const { selected } = ctx;
  if (!selected) return [];
  const detail = record(ctx);
  const rows: string[] = [];
  if ((detail?.resumed ?? selected.resumed) === false) {
    rows.push("Session not resumed. Supply the missing context before continuing.");
  }
  if (detail?.status === "error" && ctx.view === "details") {
    rows.push(`Could not load record: ${detail.error ?? "unknown error"}`);
  }
  const warning = detail?.warning ?? selected.warning;
  if (warning) rows.push(`Warning: ${warning}`);
  if (detail?.next) rows.push(`Next: ${detail.next}`);
  if (detail?.retry) rows.push(`Retry: ${detail.retry}`);
  if (detail?.resumable) rows.push(`Resume: ${detail.resumable}`);
  if (detail?.steering) rows.push(`Steering: ${detail.steering}`);
  if (selected.deniedActions)
    rows.push(`${selected.deniedActions} blocked actions. Review the result.`);
  for (const leg of selected.fanout?.legs ?? []) {
    if (leg.error || !LEG_FINE.has(leg.status)) {
      rows.push(`${leg.label} · ${leg.status}${leg.error ? " · " + leg.error : ""}`);
    }
  }
  return rows.map((text) => sanitizeText(text, 1000));
}

function bridgeFacts(ctx: Ctx): Fact[] {
  const snapshot = ctx.snapshot;
  const preference = snapshot?.preference as { model?: string; effort?: string } | undefined;
  const facts: Fact[] = [
    { text: "BRIDGE", section: true },
    ...bridgeStatus(snapshot, ctx.connection, ctx.fresh, ctx.nextRefresh, ctx.now).map((text) => ({
      text,
    })),
    { text: identityLine(snapshot, ctx.sep) },
    {
      text: `Saved default model: ${preference?.model || "not reported"}${preference?.effort ? " · " + preference.effort : ""}`,
    },
  ];
  const quota = snapshot?.quota as
    | {
        available?: boolean;
        groups?: Array<{
          name: string;
          buckets?: Array<{
            name: string;
            disabled: boolean;
            remainingFraction?: number;
            resetTime?: string;
          }>;
        }>;
      }
    | undefined;
  if (quota?.available && Array.isArray(quota.groups)) {
    for (const group of quota.groups) {
      if (!Array.isArray(group?.buckets)) continue;
      for (const bucket of group.buckets) {
        const fraction = bucket?.remainingFraction;
        if (!bucket?.disabled && typeof fraction === "number" && fraction >= 0 && fraction <= 1) {
          facts.push({
            text: `${group.name} · ${bucket.name}: ${Math.round(fraction * 100)}% left${bucket.resetTime ? " · resets " + bucket.resetTime : ""}`,
          });
        }
      }
    }
  }
  if (Array.isArray(snapshot?.cooldowns)) {
    for (const item of snapshot.cooldowns) {
      if (typeof item?.model === "string" && Number.isFinite(item.secondsLeft)) {
        facts.push({ text: `Cooldown: ${item.model} · ${item.secondsLeft}s at last sync` });
      }
    }
  }
  return facts;
}

export function bridgeRows(ctx: Ctx) {
  return bridgeFacts(ctx).map((f) =>
    f.section
      ? sectionLabel(ctx.ui, f.text, ctx.cols)
      : dim(ctx.ui, sanitizeText(f.text, 400), ctx.cols),
  );
}

function runFacts(ctx: Ctx): Fact[] {
  const { selected, events } = ctx;
  if (!selected) return bridgeFacts(ctx);
  const detail = record(ctx);
  const facts: Fact[] = [];
  const add = (key: string, value: string | undefined, copy = false) => {
    const clean = value ? sanitizeText(value, 2000) : "not reported";
    const intact =
      copy && value && value === clean && !clean.endsWith("...") && !clean.includes("[REDACTED]");
    facts.push({ text: `${key}: ${clean}`, ...(intact ? { copy: { key, value: clean } } : {}) });
  };
  const hints = recoveryText(ctx);
  if (hints.length || selected.error || detail?.error) {
    facts.push({ text: "RECOVERY", section: true });
    if (selected.error) add("error", selected.error);
    if (detail?.status === "ok" && detail.error && detail.error !== selected.error)
      add("error", detail.error);
    for (const text of hints) facts.push({ text, warning: true });
  }
  facts.push({ text: "RUN", section: true });
  add("run id", selected.runId, true);
  add("session", detail?.sessionId || selected.sessionId, true);
  const requestedSession = detail?.requestedSession ?? selected.requestedSession;
  if (requestedSession) add("requested session", requestedSession, true);
  if (detail?.resumed ?? selected.resumed) add("continuation", "Session resumed");
  add("workspace", selected.cwd ?? detail?.cwd, true);
  if (detail?.title) add("dispatched title", detail.title);
  add("tool", selected.tool);
  add("mode", selected.write ? "may write" : "read-only");
  add("Requested model", detail?.requestedModel ?? selected.requestedModel);
  const actualModel = detail?.actualModel ?? selected.actualModel;
  if (actualModel) add("Actual model", actualModel);
  else add("Planned model", detail?.model ?? selected.model);
  add("effort", detail?.effort ?? selected.effort);
  const lastStep = detail?.lastStep ?? selected.stepIndex;
  if (lastStep !== undefined) add("Last step", String(lastStep));
  if (selected.updatedAt != null) add("Last activity", formatClock(selected.updatedAt));
  if (detail?.deadline != null) {
    const remaining = detail.deadline - ctx.now;
    const suffix = remaining > 0 ? `${formatElapsed(remaining)} left` : "elapsed";
    add("Deadline", `${formatClock(detail.deadline)} · ${suffix}`);
  }
  if (detail?.route) add("route", detail.route);
  if (detail?.note) add("note", detail.note);
  if (selected.fanout) {
    const { done, total, kind } = selected.fanout;
    add("fan-out", `${done}/${total} legs ${kind ?? "answered"}`);
    for (const leg of selected.fanout.legs ?? []) {
      const model = legModel(leg);
      if (model) add(`${leg.label} model`, model);
    }
  }
  const badge = modelBadge(selected, ctx.snapshot?.models);
  if (badge?.failover) add("failover", badge.failover);
  if (badge?.conflict) add("effort conflict", badge.conflict);
  facts.push(...bridgeFacts(ctx));
  const prompt = selected.prompt ?? selected.label ?? "";
  facts.push(
    { text: "PROMPT", section: true },
    { text: prompt || "Not captured by this session." },
  );
  if (selected.promptTruncated)
    facts.push({ text: "The prompt was cut at 2000 characters. The full brief is unavailable." });
  facts.push(
    { text: "CHECKS", section: true },
    { text: "verification: not reported by this bridge" },
    { text: "review: not reported by this bridge" },
    { text: "RAW EVENTS", section: true },
  );
  const samples = selected.runId ? (events[selected.runId] ?? []) : [];
  if (!samples.length) facts.push({ text: "none reported" });
  for (const ev of samples)
    facts.push({
      text: `${formatClock(ev.at)} step ${ev.step} ${ev.stepType ?? ""} ${ev.text ?? ""}`,
    });
  return facts;
}

export function detailsBody(ctx: Ctx) {
  const { ui, cols } = ctx;
  const query = activeQueryFor(ctx, "details");
  const needle = query.toLowerCase();
  const facts = runFacts(ctx).map((f) => ({ ...f, text: sanitizeText(f.text, 2000) }));
  const matches = query ? facts.filter((f) => f.text.toLowerCase().includes(needle)) : facts;
  const rows: RenderNode[] = [];
  if (query)
    rows.push(
      dim(ui, `${matches.length} of ${facts.length} detail line(s) match "${query}"`, cols, {
        tabular: true,
      }),
    );
  if (!matches.length) rows.push(dim(ui, "No detail line matches the search.", cols));
  for (const { text, section, copy, warning } of matches) {
    if (section) {
      rows.push(sectionLabel(ui, text, cols));
    } else if (copy) {
      rows.push(
        ui.Box({
          flexDirection: "row",
          columnGap: 1,
          children: [
            dim(ui, matchExcerpt(text, query, cols - 5), cols - 5),
            ui.Button({
              key: `agy-copy-${copy.key.replace(/ /g, "-")}`,
              plain: true,
              onPress: (press) => ctx.act.copyPath(copy.value, press.surface, copy.key),
              children: [ui.Text({ children: ["copy"] })],
            }),
          ],
        }),
      );
    } else {
      const lines = query ? [matchExcerpt(text, query, cols)] : wrapLines(text, cols, 2000);
      for (const segment of lines)
        rows.push(line(ui, segment, cols, warning ? { color: "warning" } : {}));
    }
  }
  return rows;
}
