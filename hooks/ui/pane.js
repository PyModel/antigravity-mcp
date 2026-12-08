/**
 * `Pane` render-site hook (Terminal, Desktop, VS Code) plus plain-text
 * fallback renderer for headless / `claude -p` / `no-surface` runs.
 *
 * Interactive 3-tab inspector (`Live`, `History`, `Quota & Models`) with
 * unique string `key`s on every control so buttons work via click on VS Code
 * & Desktop as well as keyboard/hotkeys in Terminal.
 */
import { PANE_ID, formatElapsed, formatTokens, sanitizeText, truncateCols } from "../parser.js";
import { fetchStatusSnapshot, switchDefaultModel } from "../poller.js";
import {
  readActiveCalls,
  readCompletedCalls,
  readConnection,
  readLastError,
  readPaneTab,
  readPinnedBar,
  readSnapshot,
  writePaneTab,
  writePinnedBar,
} from "../state.js";

const MAX_MODEL_BUTTONS = 8;

function headerSummaryLines(snapshot, connection, cols) {
  const lines = [];
  if (connection?.status === "unavailable") {
    lines.push(
      truncateCols(
        `Server unavailable (${connection.reason ?? "disconnected"}): ${connection.message ?? "run /mcp to inspect"}`,
        cols,
      ),
    );
    return lines;
  }
  if (!snapshot) {
    lines.push("No snapshot yet. Press Refresh to query agy_status.");
    return lines;
  }
  const srv = snapshot.server ?? {};
  const pref = snapshot.preference;
  const spend = snapshot.spend ?? {};
  const conc = snapshot.concurrency ?? {};
  const ro = snapshot.readOnly ?? {};
  lines.push(
    truncateCols(
      `${srv.name ?? "antigravity-mcp"} ${srv.version ?? ""} · agy ${srv.agyVersion ?? "?"} · default: ${pref ? `${pref.model}${pref.effort ? ` (${pref.effort})` : ""}` : snapshot.askModel ? "unset (ask)" : "auto chains"}`,
      cols,
    ),
  );
  lines.push(
    truncateCols(
      `Runs: ${conc.inFlight ?? 0} active, ${conc.queued ?? 0} queued · Spend: ${formatTokens(spend.totalTokens ?? 0)}${spend.budgetTokens ? `/${formatTokens(spend.budgetTokens)}` : ""} tok · Warm: ${snapshot.warm?.resident ?? 0} · RO: ${ro.enforced ? "enforced" : (ro.policy ?? "watched")}`,
      cols,
    ),
  );
  if (snapshot.updateLine) lines.push(truncateCols(snapshot.updateLine, cols));
  return lines;
}

function buildLiveTabElements(Text, Box, snapshot, activeCalls, now, cols) {
  const rows = [];
  const serverRuns = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  if (serverRuns.length > 0) {
    rows.push(Text({ bold: true, children: [`Active delegations (${serverRuns.length})`] }));
    for (const run of serverRuns) {
      const line = truncateCols(
        `• ${run.tool} [${run.model ?? "routing"}] · ${run.state} · step ${run.stepIndex} (${run.stepType}) · ${formatTokens(run.tokens)} tok · ${formatElapsed(now - run.startedAt)}`,
        cols,
      );
      rows.push(Text({ children: [line] }));
      if (run.preview) {
        rows.push(Text({ dimColor: true, children: [truncateCols(`  ${run.preview}`, cols)] }));
      }
      if (run.fanout?.legs?.length) {
        for (const leg of run.fanout.legs) {
          rows.push(
            Text({
              dimColor: true,
              children: [
                truncateCols(
                  `  - ${leg.label}${leg.model ? ` (${leg.model})` : ""}: ${leg.state}${leg.tokens ? ` · ${formatTokens(leg.tokens)} tok` : ""}${leg.error ? ` · ${leg.error}` : ""}`,
                  cols,
                ),
              ],
            }),
          );
        }
      }
    }
    return rows;
  }

  const locals = Object.values(activeCalls ?? {});
  if (locals.length > 0) {
    rows.push(Text({ bold: true, children: [`In-flight calls (${locals.length})`] }));
    for (const call of locals) {
      rows.push(
        Text({
          children: [
            truncateCols(
              `• ${call.tool} (${call.requestedModel ?? "auto"}) · ${formatElapsed(now - call.startedAt)}`,
              cols,
            ),
          ],
        }),
      );
    }
    return rows;
  }

  rows.push(Text({ dimColor: true, children: ["No active Antigravity delegations."] }));
  const recent = Array.isArray(snapshot?.recentRuns) ? snapshot.recentRuns.slice(0, 3) : [];
  if (recent.length > 0) {
    rows.push(Text({ children: [" "] }));
    rows.push(Text({ bold: true, children: ["Latest completed"] }));
    for (const r of recent) {
      rows.push(
        Text({
          dimColor: true,
          children: [
            truncateCols(
              `• ${r.tool} [${r.model ?? "default"}] ${r.status} · ${formatTokens(r.usage?.totalTokens ?? 0)} tok · ${formatElapsed(r.durationMs)}${r.sessionId ? ` · ${r.sessionId}` : ""}`,
              cols,
            ),
          ],
        }),
      );
    }
  }
  return rows;
}

function buildHistoryTabElements(Text, snapshot, completedCalls, cols) {
  const rows = [];
  const serverRecent = Array.isArray(snapshot?.recentRuns) ? snapshot.recentRuns : [];
  const items =
    serverRecent.length > 0
      ? serverRecent.slice(0, 12)
      : Object.values(completedCalls ?? {})
          .slice(-12)
          .reverse();

  if (items.length === 0) {
    return [Text({ dimColor: true, children: ["No completed Antigravity runs recorded yet."] })];
  }
  rows.push(Text({ bold: true, children: [`Recent runs (${items.length})`] }));
  for (const r of items) {
    const total = r.usage?.totalTokens ?? r.tokens ?? 0;
    const inTok = r.usage?.inputTokens ?? r.inputTokens ?? 0;
    const outTok = r.usage?.outputTokens ?? r.outputTokens ?? 0;
    const thinkTok = r.usage?.thinkingTokens ?? r.thinkingTokens ?? 0;
    const cacheTok = r.usage?.cacheReadTokens ?? r.cacheReadTokens ?? 0;
    const status = r.status ?? (r.isError ? "error" : "ok");
    rows.push(
      Text({
        children: [
          truncateCols(
            `• ${r.tool} [${r.model ?? "default"}] ${status} · ${formatTokens(total)} tok · ${formatElapsed(r.durationMs ?? 0)}${r.warm ? " · warm" : ""}`,
            cols,
          ),
        ],
      }),
    );
    const details = [];
    if (inTok || outTok || thinkTok || cacheTok) {
      details.push(
        `in ${formatTokens(inTok)} / out ${formatTokens(outTok)} / think ${formatTokens(thinkTok)} / cache ${formatTokens(cacheTok)}`,
      );
    }
    if (r.sessionId) details.push(`session ${sanitizeText(r.sessionId, 28)}`);
    if (r.deniedActions > 0) details.push(`${r.deniedActions} denied`);
    if (r.redactions > 0) details.push(`${r.redactions} redacted`);
    if (r.fanout) details.push(`${r.fanout.answered}/${r.fanout.total} legs`);
    if (r.error) details.push(`err: ${sanitizeText(r.error, 60)}`);
    if (details.length > 0) {
      rows.push(
        Text({ dimColor: true, children: [truncateCols(`  ${details.join(" · ")}`, cols)] }),
      );
    }
  }
  return rows;
}

function buildQuotaTabElements($, Box, Text, Button, snapshot, cols) {
  const rows = [];
  const quota = snapshot?.quota;
  rows.push(Text({ bold: true, children: ["Account quota & cooldowns"] }));
  if (!quota) {
    rows.push(
      Text({ dimColor: true, children: ["Press Refresh to query account quota (agy usage)."] }),
    );
  } else if (!quota.available) {
    rows.push(
      Text({ dimColor: true, children: [truncateCols(`Unavailable: ${quota.reason}`, cols)] }),
    );
  } else if (quota.groups.length === 0) {
    rows.push(Text({ dimColor: true, children: ["No quota groups reported."] }));
  } else {
    for (const g of quota.groups) {
      const buckets = (g.buckets ?? []).map((b) => {
        if (b.disabled) return `${b.window ?? b.name}: off`;
        if (typeof b.remainingFraction !== "number") return `${b.window ?? b.name}: ?`;
        return `${b.window ?? b.name}: ${Math.round(b.remainingFraction * 100)}%`;
      });
      rows.push(Text({ children: [truncateCols(`• ${g.name}: ${buckets.join(" · ")}`, cols)] }));
    }
  }

  const cooldowns = Array.isArray(snapshot?.cooldowns) ? snapshot.cooldowns : [];
  if (cooldowns.length > 0) {
    rows.push(
      Text({
        dimColor: true,
        children: [
          truncateCols(
            `Cooldowns: ${cooldowns.map((c) => `${c.model} (${c.secondsLeft}s)`).join(", ")}`,
            cols,
          ),
        ],
      }),
    );
  }

  const byModel = Array.isArray(snapshot?.spend?.byModel) ? snapshot.spend.byModel : [];
  if (byModel.length > 0) {
    rows.push(Text({ children: [" "] }));
    rows.push(Text({ bold: true, children: ["Session spend by model"] }));
    for (const row of byModel.slice(0, 6)) {
      rows.push(
        Text({
          dimColor: true,
          children: [
            truncateCols(
              `• ${row.model}: ${row.runs} run(s), ${formatTokens(row.totalTokens)} tok`,
              cols,
            ),
          ],
        }),
      );
    }
  }

  const models = Array.isArray(snapshot?.models) ? snapshot.models.slice(0, MAX_MODEL_BUTTONS) : [];
  if (models.length > 0) {
    rows.push(Text({ children: [" "] }));
    rows.push(Text({ bold: true, children: ["Switch default model (set_model)"] }));
    const current = snapshot?.preference?.model;
    models.forEach((m, index) => {
      const isCurrent = current === m.id;
      rows.push(
        Box({
          flexDirection: "row",
          columnGap: 2,
          children: [
            Button({
              key: `agy-model-${index}`,
              label: isCurrent ? "Active" : "Use",
              plain: true,
              dimColor: isCurrent,
              onPress: async () => {
                await switchDefaultModel($, m.id);
              },
            }),
            Text({ children: [truncateCols(`${m.id} — ${m.name}`, Math.max(20, cols - 12))] }),
          ],
        }),
      );
    });
  }
  return rows;
}

export async function renderPane($, e, next) {
  if (e.requestId !== PANE_ID) return next(e);
  const { Box, Text, Button } = $.ui.resolve(e);
  const cols = typeof e.props.bodyColumns === "number" ? e.props.bodyColumns : 72;

  const [tab, pinned, snapshot, activeCalls, completedCalls, connection, lastError, now] =
    await Promise.all([
      readPaneTab($),
      readPinnedBar($),
      readSnapshot($),
      readActiveCalls($),
      readCompletedCalls($),
      readConnection($),
      readLastError($),
      $.clock.now(),
    ]);

  const tabButton = (id, label, hotkey) =>
    Button({
      key: `agy-tab-${id}`,
      label,
      hotkey,
      plain: true,
      dimColor: tab !== id,
      onPress: async () => {
        await writePaneTab($, id);
      },
    });

  const body =
    tab === "history"
      ? buildHistoryTabElements(Text, snapshot, completedCalls, cols)
      : tab === "quota"
        ? buildQuotaTabElements($, Box, Text, Button, snapshot, cols)
        : buildLiveTabElements(Text, Box, snapshot, activeCalls, now, cols);

  const headerLines = headerSummaryLines(snapshot, connection, cols).map((line) =>
    Text({ dimColor: true, children: [line] }),
  );
  if (lastError) {
    headerLines.push(
      Text({ dimColor: true, children: [truncateCols(`Note: ${lastError}`, cols)] }),
    );
  }

  return Box({
    flexDirection: "column",
    children: [
      Box({
        flexDirection: "row",
        columnGap: 2,
        children: [
          tabButton("live", "Live", "1"),
          tabButton("history", "History", "2"),
          tabButton("quota", "Quota & Models", "3"),
          Button({
            key: "agy-refresh",
            label: "Refresh",
            hotkey: "r",
            plain: true,
            onPress: async () => {
              await fetchStatusSnapshot($, { detail: "full", forceRefresh: true });
            },
          }),
          Button({
            key: "agy-pin-bar",
            label: pinned ? "Unpin bar" : "Pin bar",
            hotkey: "p",
            plain: true,
            onPress: async () => {
              await writePinnedBar($, !pinned);
            },
          }),
        ],
      }),
      Text({ children: [" "] }),
      ...headerLines,
      Text({ children: [" "] }),
      ...body,
    ],
  });
}

/** Plain-text fallback returned by `/antigravity` when no UI surface is attached (`claude -p`). */
export function renderPlainStatusText(snapshot, activeCalls, connection, now) {
  const lines = ["Antigravity MCP Status"];
  lines.push(...headerSummaryLines(snapshot, connection, 120));
  const active = Array.isArray(snapshot?.activeRuns) ? snapshot.activeRuns : [];
  if (active.length > 0) {
    lines.push("", `Active runs (${active.length}):`);
    for (const run of active) {
      lines.push(
        `- ${run.tool} [${run.model ?? "routing"}] ${run.state} step ${run.stepIndex} · ${formatTokens(run.tokens)} tok · ${formatElapsed(now - run.startedAt)}`,
      );
    }
  } else {
    const locals = Object.values(activeCalls ?? {});
    if (locals.length > 0) {
      lines.push("", `In-flight calls (${locals.length}):`);
      for (const c of locals) {
        lines.push(
          `- ${c.tool} (${c.requestedModel ?? "auto"}) · ${formatElapsed(now - c.startedAt)}`,
        );
      }
    }
  }
  const recent = Array.isArray(snapshot?.recentRuns) ? snapshot.recentRuns.slice(0, 5) : [];
  if (recent.length > 0) {
    lines.push("", `Recent runs (${recent.length}):`);
    for (const r of recent) {
      lines.push(
        `- ${r.tool} [${r.model ?? "default"}] ${r.status} · ${formatTokens(r.usage?.totalTokens ?? 0)} tok · ${formatElapsed(r.durationMs)}`,
      );
    }
  }
  return lines.join("\n");
}
