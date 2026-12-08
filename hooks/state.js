/**
 * Reactive `$.state` atoms and bounded `$.store` persistence for the
 * Antigravity MCP Claude Code mod.
 *
 * All `atom({ plugin, key }, ...)` declarations live in this file as top-level
 * constants with string literals so `claude plugin validate` statically checks
 * every state access against `types/index.d.ts`.
 */
import { atom, read, update } from "claude-code";

const MAX_COMPLETED_CALLS = 25;
const STORE_PREFS_KEY = "ui_prefs_v1";

const activeCallsAtom = atom({ plugin: "antigravity-mcp", key: "activeCalls" }, {});
const completedCallsAtom = atom({ plugin: "antigravity-mcp", key: "completedCalls" }, {});
const snapshotAtom = atom({ plugin: "antigravity-mcp", key: "snapshot" }, null);
const connectionAtom = atom(
  { plugin: "antigravity-mcp", key: "connection" },
  { status: "unknown", server: null },
);
const paneTabAtom = atom({ plugin: "antigravity-mcp", key: "paneTab" }, "live");
const pinnedBarAtom = atom({ plugin: "antigravity-mcp", key: "pinnedBar" }, false);
const lastErrorAtom = atom({ plugin: "antigravity-mcp", key: "lastError" }, null);

export async function readActiveCalls($) {
  return (await read($, activeCallsAtom)) ?? {};
}

export async function recordCallStart($, entry) {
  await update($, activeCallsAtom, (prev) => ({
    ...(prev ?? {}),
    [entry.toolUseId]: entry,
  }));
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

export async function readCompletedCall($, toolUseId) {
  const map = await readCompletedCalls($);
  return map[toolUseId] ?? null;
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

export async function readPaneTab($) {
  return (await read($, paneTabAtom)) ?? "live";
}

export async function writePaneTab($, tab) {
  const safe = tab === "history" || tab === "quota" ? tab : "live";
  await update($, paneTabAtom, () => safe);
  await savePrefsToStore($, { paneTab: safe });
}

export async function readPinnedBar($) {
  return Boolean(await read($, pinnedBarAtom));
}

export async function writePinnedBar($, pinned) {
  const value = Boolean(pinned);
  await update($, pinnedBarAtom, () => value);
  await savePrefsToStore($, { pinnedBar: value });
}

export async function readLastError($) {
  return (await read($, lastErrorAtom)) ?? null;
}

export async function writeLastError($, message) {
  await update($, lastErrorAtom, () => message);
}

/**
 * Hydrates UI preferences from `$.store` (only small non-sensitive toggles;
 * never stores prompts, files, or raw model output).
 */
export async function hydratePrefsFromStore($) {
  try {
    const saved = await $.store.get(STORE_PREFS_KEY);
    if (!saved || typeof saved !== "object") return;
    if (saved.paneTab === "live" || saved.paneTab === "history" || saved.paneTab === "quota") {
      await update($, paneTabAtom, () => saved.paneTab);
    }
    if (typeof saved.pinnedBar === "boolean") {
      await update($, pinnedBarAtom, () => saved.pinnedBar);
    }
  } catch {
    // Store may be unavailable in restricted/test environments; keep defaults.
  }
}

async function savePrefsToStore($, patch) {
  try {
    const prev = (await $.store.get(STORE_PREFS_KEY)) ?? {};
    const next = {
      paneTab:
        patch.paneTab ??
        (prev.paneTab === "history" || prev.paneTab === "quota" ? prev.paneTab : "live"),
      pinnedBar: patch.pinnedBar !== undefined ? Boolean(patch.pinnedBar) : Boolean(prev.pinnedBar),
    };
    await $.store.set(STORE_PREFS_KEY, next);
  } catch {
    // Best-effort preference persistence.
  }
}
