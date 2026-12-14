/**
 * Run and transport state for the Antigravity MCP Claude Code mod.
 *
 * What the server said (`snapshot`), what this session asked for and how each
 * call ended (`activeCalls`, `completedCalls`), the transport (`connection`),
 * its freshness (`freshness`), the per-run event log (`events`) and the one
 * loaded run record (`runDetail`). The person's view state lives apart, in
 * `hooks/view-state.ts`.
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
const sessionCwdAtom = atom({ plugin: "antigravity-mcp", key: "sessionCwd" }, null);
const paneOpenAtom = atom({ plugin: "antigravity-mcp", key: "paneOpen" }, false);
const runDetailAtom = atom({ plugin: "antigravity-mcp", key: "runDetail" }, null);
const seenAtAtom = atom({ plugin: "antigravity-mcp", key: "seenAt" }, 0);
const hookFaultsAtom = atom({ plugin: "antigravity-mcp", key: "hookFaults" }, []);

export async function readActiveCalls($) {
  return (await read($, activeCallsAtom)) ?? {};
}

export async function recordCallStart($, entry) {
  await update($, activeCallsAtom, (prev) => ({ ...(prev ?? {}), [entry.toolUseId]: entry }));
}

export async function releaseCall($, toolUseId) {
  await update($, activeCallsAtom, (prev) => {
    const next = { ...(prev ?? {}) };
    delete next[toolUseId];
    return next;
  });
}

export async function recordCallFinish($, toolUseId, completed) {
  await releaseCall($, toolUseId);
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
  // Every write redraws each view that reads the atom: skip one that changes nothing.
  const current = await read($, completedCallsAtom);
  if (!stampMissingDispatchedCalls(current, snapshot, observedAt)) return;
  await update(
    $,
    completedCallsAtom,
    (current) => stampMissingDispatchedCalls(current, snapshot, observedAt) ?? current,
  );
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
  const current = (await read($, eventsAtom)) ?? {};
  if (fn(current) === current) return;
  await update($, eventsAtom, (prev) => fn(prev ?? {}));
}

/** The session's working directory, kept for the monitor's project line. */
export async function readSessionCwd($) {
  const value = await read($, sessionCwdAtom);
  return typeof value === "string" && value ? value : null;
}

export async function writeSessionCwd($, cwd) {
  await update($, sessionCwdAtom, () =>
    typeof cwd === "string" && cwd ? sanitizeText(cwd, 400) : null,
  );
}

export async function readPaneOpen($) {
  return Boolean(await read($, paneOpenAtom));
}

export async function writePaneOpen($, open) {
  await update($, paneOpenAtom, () => Boolean(open));
}

export async function readRunDetail($) {
  return (await read($, runDetailAtom)) ?? null;
}

export async function writeRunDetail($, detail) {
  await update($, runDetailAtom, () => detail);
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
 *
 * @param {{ kind: string, message: string, at?: number }} fault
 */
export async function recordHookFault($, fault) {
  try {
    const { kind, message, at } = fault ?? {};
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
