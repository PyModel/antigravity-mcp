/**
 * Reactive `$.state` atoms and bounded `$.store` persistence for the
 * Antigravity MCP Claude Code mod.
 *
 * Every `atom({ plugin, key }, ...)` is a top-level constant with literal
 * strings so `claude plugin validate` checks each state access against
 * `types/index.d.ts`. Render hooks only read these; writes happen in
 * handlers, timers and events.
 */
import { atom, read, update } from "claude-code";
import { redactSecrets, sanitizeText } from "./parser.js";
import { stampMissingDispatchedCalls } from "./store.js";

const MAX_COMPLETED_CALLS = 40;
const MAX_STORED_FAULTS = 10;
const STORE_PREFS_KEY = "ui_prefs_v1";
const STORE_FAULTS_KEY = "recent_faults_v1";

const activeCallsAtom = atom({ plugin: "antigravity-mcp", key: "activeCalls" }, {});
const completedCallsAtom = atom({ plugin: "antigravity-mcp", key: "completedCalls" }, {});
const snapshotAtom = atom({ plugin: "antigravity-mcp", key: "snapshot" }, null);
const connectionAtom = atom(
  { plugin: "antigravity-mcp", key: "connection" },
  { status: "unknown", server: null },
);
const freshnessAtom = atom(
  { plugin: "antigravity-mcp", key: "freshness" },
  { status: "idle", lastSuccessAt: null, observedAt: null, lastAttemptAt: null, error: null },
);
const eventsAtom = atom({ plugin: "antigravity-mcp", key: "events" }, {});
const paneTabAtom = atom({ plugin: "antigravity-mcp", key: "paneTab" }, "live");
const paneViewAtom = atom({ plugin: "antigravity-mcp", key: "paneView" }, "list");
const outputRunIdAtom = atom({ plugin: "antigravity-mcp", key: "outputRunId" }, null);
const paneOpenAtom = atom({ plugin: "antigravity-mcp", key: "paneOpen" }, false);
const selectedTaskAtom = atom({ plugin: "antigravity-mcp", key: "selectedTask" }, null);
const runDetailAtom = atom({ plugin: "antigravity-mcp", key: "runDetail" }, null);
const historyFilterAtom = atom({ plugin: "antigravity-mcp", key: "historyFilter" }, "all");
const historyPageAtom = atom({ plugin: "antigravity-mcp", key: "historyPage" }, 0);
const seenAtAtom = atom({ plugin: "antigravity-mcp", key: "seenAt" }, 0);
const hookFaultsAtom = atom({ plugin: "antigravity-mcp", key: "hookFaults" }, []);

/** Maps stored and typed tab names, including the pre-2.2 `quota`, to a current tab. */
export function normalizeTab(tab) {
  if (tab === "quota" || tab === "models") return "models";
  if (tab === "history" || tab === "files" || tab === "live") return tab;
  return null;
}

export async function readActiveCalls($) {
  return (await read($, activeCallsAtom)) ?? {};
}

export async function recordCallStart($, entry) {
  await update($, activeCallsAtom, (prev) => ({ ...(prev ?? {}), [entry.toolUseId]: entry }));
}

export async function recordCallFinish($, toolUseId, completed) {
  await update($, activeCallsAtom, (prev) => {
    const next = { ...(prev ?? {}) };
    delete next[toolUseId];
    return next;
  });
  await update($, completedCallsAtom, (prev) => {
    const entries = Object.entries(prev ?? {}).filter(([id]) => id !== toolUseId);
    entries.push([toolUseId, completed]);
    if (entries.length > MAX_COMPLETED_CALLS) {
      entries.splice(0, entries.length - MAX_COMPLETED_CALLS);
    }
    return Object.fromEntries(entries);
  });
}

export async function readCompletedCalls($) {
  return (await read($, completedCallsAtom)) ?? {};
}

export async function stampUnknownCalls($, snapshot, observedAt) {
  const current = await readCompletedCalls($);
  const next = stampMissingDispatchedCalls(current, snapshot, observedAt);
  if (next) await update($, completedCallsAtom, () => next);
}

export async function readSnapshot($) {
  return (await read($, snapshotAtom)) ?? null;
}

export async function writeSnapshot($, nextSnapshot) {
  await update($, snapshotAtom, () => nextSnapshot);
}

export async function readConnection($) {
  return (await read($, connectionAtom)) ?? { status: "unknown", server: null };
}

export async function writeConnection($, conn) {
  await update($, connectionAtom, () => conn);
}

export async function readFreshness($) {
  return (
    (await read($, freshnessAtom)) ?? {
      status: "idle",
      lastSuccessAt: null,
      observedAt: null,
      lastAttemptAt: null,
      error: null,
    }
  );
}

export async function patchFreshness($, patch) {
  await update($, freshnessAtom, (prev) => ({
    status: "idle",
    lastSuccessAt: null,
    observedAt: null,
    lastAttemptAt: null,
    error: null,
    ...(prev ?? {}),
    ...patch,
  }));
}

export async function readEvents($) {
  return (await read($, eventsAtom)) ?? {};
}

export async function updateEvents($, fn) {
  await update($, eventsAtom, (prev) => fn(prev ?? {}));
}

export async function readPaneTab($) {
  return normalizeTab(await read($, paneTabAtom)) ?? "live";
}

export async function writePaneTab($, tab) {
  const safe = normalizeTab(tab) ?? "live";
  await update($, paneTabAtom, () => safe);
  await update($, paneViewAtom, () => "list");
  await update($, outputRunIdAtom, () => null);
  await savePrefsToStore($, { paneTab: safe });
}

export async function readPaneView($) {
  return (await read($, paneViewAtom)) === "output" ? "output" : "list";
}

export async function writePaneView($, view) {
  await update($, paneViewAtom, () => (view === "output" ? "output" : "list"));
  if (view !== "output") await update($, outputRunIdAtom, () => null);
}

export async function readOutputRunId($) {
  const v = await read($, outputRunIdAtom);
  return typeof v === "string" ? v : null;
}

export async function writeOutputRunId($, runId) {
  await update($, outputRunIdAtom, () => (typeof runId === "string" && runId ? runId : null));
}

export async function readPaneOpen($) {
  return Boolean(await read($, paneOpenAtom));
}

export async function writePaneOpen($, open) {
  await update($, paneOpenAtom, () => Boolean(open));
}

export async function readSelectedTask($) {
  const v = await read($, selectedTaskAtom);
  return typeof v === "string" ? v : null;
}

export async function writeSelectedTask($, id) {
  await update($, selectedTaskAtom, () => (typeof id === "string" ? id : null));
}

export async function readRunDetail($) {
  return (await read($, runDetailAtom)) ?? null;
}

export async function writeRunDetail($, detail) {
  await update($, runDetailAtom, () => detail);
}

export async function readHistoryFilter($) {
  return (await read($, historyFilterAtom)) === "failed" ? "failed" : "all";
}

export async function writeHistoryFilter($, filter) {
  await update($, historyFilterAtom, () => (filter === "failed" ? "failed" : "all"));
  await update($, historyPageAtom, () => 0);
}

export async function readHistoryPage($) {
  const v = await read($, historyPageAtom);
  return Number.isInteger(v) && v > 0 ? v : 0;
}

export async function writeHistoryPage($, page) {
  await update($, historyPageAtom, () => (Number.isInteger(page) && page > 0 ? page : 0));
}

/** When the person last had the monitor open: problems after it reach the band. */
export async function readSeenAt($) {
  const v = await read($, seenAtAtom);
  return typeof v === "number" ? v : 0;
}

export async function writeSeenAt($, at) {
  await update($, seenAtAtom, () => (typeof at === "number" ? at : 0));
}

function normalizeFaultEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const kind = sanitizeText(String(raw.kind ?? ""), 32);
  const message = sanitizeText(redactSecrets(String(raw.message ?? "")), 140);
  if (!kind || !message) return null;
  const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0;
  const lastAt = typeof raw.lastAt === "number" && Number.isFinite(raw.lastAt) ? raw.lastAt : at;
  const count =
    typeof raw.count === "number" && Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1;
  return { at, lastAt, count, kind, message };
}

export async function readHookFaults($) {
  const list = await read($, hookFaultsAtom);
  return Array.isArray(list) ? list : [];
}

/** Restores recent sanitized hook/connection faults from `$.store`. */
export async function hydrateFaultsFromStore($) {
  try {
    const saved = await $.store.get(STORE_FAULTS_KEY);
    if (!Array.isArray(saved)) return;
    const cleaned = saved.map(normalizeFaultEntry).filter(Boolean).slice(-MAX_STORED_FAULTS);
    await update($, hookFaultsAtom, () => cleaned);
  } catch {
    // Store may be unavailable in restricted/test environments.
  }
}

/**
 * Records a bounded, sanitized hook or connection fault in `$.state` and `$.store`
 * so faults from an unattended session remain visible after the session closes.
 */
export async function recordHookFault($, { kind, message, at }) {
  try {
    const now = typeof at === "number" && Number.isFinite(at) ? at : await $.clock.now();
    const entry = normalizeFaultEntry({ kind, message, at: now, lastAt: now, count: 1 });
    if (!entry) return;
    let persisted = null;
    await update($, hookFaultsAtom, (prev) => {
      const list = Array.isArray(prev) ? [...prev] : [];
      const idx = list.findIndex((f) => f && f.kind === entry.kind && f.message === entry.message);
      if (idx >= 0) {
        const hit = list[idx];
        list.splice(idx, 1);
        list.push({
          ...hit,
          lastAt: Math.max(hit.lastAt ?? 0, entry.lastAt),
          count: (hit.count ?? 1) + 1,
        });
      } else {
        list.push(entry);
      }
      persisted = list.slice(-MAX_STORED_FAULTS);
      return persisted;
    });
    if (persisted) {
      await $.store.set(STORE_FAULTS_KEY, persisted);
    }
  } catch {
    // Best-effort fault persistence; never disrupt hook execution.
  }
}

/**
 * Restores the saved tab from `$.store`. Holds only the tab name: never
 * prompts, files, run ids or model output.
 */
export async function hydratePrefsFromStore($) {
  try {
    const saved = await $.store.get(STORE_PREFS_KEY);
    if (!saved || typeof saved !== "object") return;
    const tab = normalizeTab(saved.paneTab);
    if (tab) await update($, paneTabAtom, () => tab);
  } catch {
    // Store may be unavailable in restricted/test environments; keep defaults.
  }
}

async function savePrefsToStore($, patch) {
  try {
    const prev = (await $.store.get(STORE_PREFS_KEY)) ?? {};
    await $.store.set(STORE_PREFS_KEY, {
      paneTab: normalizeTab(patch.paneTab ?? prev.paneTab) ?? "live",
    });
  } catch {
    // Best-effort preference persistence.
  }
}
