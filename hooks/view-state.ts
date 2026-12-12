/**
 * View state for the AGY Monitor: what the person is looking at.
 *
 * Kept apart from the run state (`hooks/state.js`) on purpose: a run's
 * execution state is the server's to say, while the filter, the selected run,
 * the open view, a search and an output reading position are the person's.
 * Every atom is a top-level constant with literal names so `claude plugin
 * validate` can check each access against `types/index.d.ts`.
 *
 * Reads and writes only: no I/O beyond the bounded preference store, and no
 * drawing. Render hooks read these; presses and events write them.
 */
import { atom, read, update } from "claude-code";
import type { EngineInterface, StateDollar } from "claude-code";
import type { AgyOutputReading } from "../types/index";

export type MonitorFilter = "active" | "attention" | "completed";
export type MonitorView = "activity" | "output" | "files" | "details";
export type MonitorSearch = {
  open: boolean;
  query: string;
  target?: "runs" | MonitorView;
  page?: number;
  helpPage?: number;
};
export type StopRequest = { runId: string; requestedAt: number; error?: string };

const STORE_PREFS_KEY = "ui_prefs_v1";

const filterAtom = atom({ plugin: "antigravity-mcp", key: "monitorFilter" }, "active");
const listPageAtom = atom({ plugin: "antigravity-mcp", key: "monitorListPage" }, 0);
const viewAtom = atom({ plugin: "antigravity-mcp", key: "monitorView" }, "activity");
const detailAtom = atom({ plugin: "antigravity-mcp", key: "monitorDetail" }, false);
const searchAtom = atom(
  { plugin: "antigravity-mcp", key: "monitorSearch" },
  {
    open: false,
    query: "",
  },
);
const selectedAtom = atom({ plugin: "antigravity-mcp", key: "selectedTask" }, null);
const readingAtom = atom({ plugin: "antigravity-mcp", key: "outputReading" }, {});
const stopConfirmAtom = atom({ plugin: "antigravity-mcp", key: "stopConfirm" }, null);
const stopRequestAtom = atom({ plugin: "antigravity-mcp", key: "stopRequest" }, null);
const helpAtom = atom({ plugin: "antigravity-mcp", key: "helpOpen" }, false);

const FILTERS: readonly MonitorFilter[] = ["active", "attention", "completed"];
const VIEWS: readonly MonitorView[] = ["activity", "output", "files", "details"];

export function normalizeFilter(value: unknown): MonitorFilter | null {
  return typeof value === "string" && (FILTERS as readonly string[]).includes(value)
    ? (value as MonitorFilter)
    : null;
}

export function normalizeView(value: unknown): MonitorView | null {
  return typeof value === "string" && (VIEWS as readonly string[]).includes(value)
    ? (value as MonitorView)
    : null;
}

export async function readFilter($: StateDollar): Promise<MonitorFilter> {
  return normalizeFilter(await read($, filterAtom)) ?? "active";
}

export async function writeFilter($: StateDollar, filter: MonitorFilter): Promise<void> {
  const safe = normalizeFilter(filter) ?? "active";
  await update($, filterAtom, () => safe);
  // A new filter starts at its newest rows.
  await update($, listPageAtom, () => 0);
}

/** Which page of the run list is shown; 0 is the newest rows. */
export async function readListPage($: StateDollar): Promise<number> {
  const value = await read($, listPageAtom);
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

export async function writeListPage($: StateDollar, page: number): Promise<void> {
  await update($, listPageAtom, () =>
    typeof page === "number" && Number.isInteger(page) && page > 0 ? page : 0,
  );
}

export async function readView($: StateDollar): Promise<MonitorView> {
  return normalizeView(await read($, viewAtom)) ?? "activity";
}

export async function writeView($: StateDollar, view: MonitorView): Promise<void> {
  const safe = normalizeView(view) ?? "activity";
  await update($, viewAtom, () => safe);
}

export async function readDetailOpen($: StateDollar): Promise<boolean> {
  return Boolean(await read($, detailAtom));
}

export async function writeDetailOpen($: StateDollar, open: boolean): Promise<void> {
  await update($, detailAtom, () => Boolean(open));
}

export async function readSearch($: StateDollar): Promise<MonitorSearch> {
  const raw = (await read($, searchAtom)) as Partial<MonitorSearch> | null;
  return {
    open: Boolean(raw?.open),
    target: raw?.target === "runs" ? "runs" : (normalizeView(raw?.target) ?? undefined),
    page: Number.isSafeInteger(raw?.page) ? Math.max(0, raw?.page ?? 0) : 0,
    helpPage: Number.isSafeInteger(raw?.helpPage) ? Math.max(0, raw?.helpPage ?? 0) : 0,
    query: typeof raw?.query === "string" ? raw.query : "",
  };
}

export async function writeSearch($: StateDollar, patch: Partial<MonitorSearch>): Promise<void> {
  await update($, searchAtom, (prev) => {
    const base = (prev ?? { open: false, query: "" }) as Partial<MonitorSearch>;
    return {
      open: patch.open ?? Boolean(base.open),
      target: patch.target ?? base.target,
      page: patch.page ?? (patch.query !== undefined ? 0 : (base.page ?? 0)),
      helpPage: patch.helpPage ?? base.helpPage ?? 0,
      query: typeof patch.query === "string" ? patch.query : (base.query ?? ""),
    };
  });
}

/** The selected run, by id: a run id, or `call:<tool_use_id>` for a call with none yet. */
export async function readSelectedTask($: StateDollar): Promise<string | null> {
  const value = await read($, selectedAtom);
  return typeof value === "string" ? value : null;
}

export async function writeSelectedTask($: StateDollar, id: string | null): Promise<void> {
  await update($, selectedAtom, () => (typeof id === "string" && id ? id : null));
}

function normalizeReading(raw: unknown): AgyOutputReading {
  const r = (raw ?? {}) as Partial<AgyOutputReading>;
  return {
    follow: r.follow !== false,
    offset: typeof r.offset === "number" && Number.isFinite(r.offset) ? Math.max(0, r.offset) : 0,
    pendingNew:
      typeof r.pendingNew === "number" && Number.isFinite(r.pendingNew)
        ? Math.max(0, r.pendingNew)
        : 0,
    pendingExact: r.pendingExact !== false,
    frozenLines: Array.isArray(r.frozenLines) ? r.frozenLines : null,
  };
}

/** Every run's reading state, or one run's when `runId` is given. */
export async function readOutputReading(
  $: StateDollar,
  runId?: string,
): Promise<Record<string, AgyOutputReading>> {
  const all = (await read($, readingAtom)) as Record<string, unknown> | null;
  if (!all || typeof all !== "object") return {};
  if (runId === undefined) {
    const out: Record<string, AgyOutputReading> = {};
    for (const [id, value] of Object.entries(all)) out[id] = normalizeReading(value);
    return out;
  }
  return { [runId]: normalizeReading(all[runId]) };
}

/** How many runs keep a reading position; the oldest are dropped. */
export const MAX_READING_ENTRIES = 20;

/** Keeps the newest entries of a reading map, in insertion order. */
export function capReadingEntries(
  all: Record<string, AgyOutputReading>,
): Record<string, AgyOutputReading> {
  const entries = Object.entries(all);
  if (entries.length <= MAX_READING_ENTRIES) return all;
  return Object.fromEntries(entries.slice(entries.length - MAX_READING_ENTRIES));
}

export async function writeOutputReading(
  $: StateDollar,
  runId: string,
  patch: Partial<AgyOutputReading>,
): Promise<void> {
  if (!runId) return;
  await update($, readingAtom, (prev) => {
    const all: Record<string, AgyOutputReading> = { ...(prev ?? {}) };
    const current = normalizeReading(all[runId]);
    // Re-insert so the run just written is the newest entry.
    delete all[runId];
    all[runId] = {
      follow: patch.follow ?? current.follow,
      offset: patch.offset ?? current.offset,
      pendingNew: patch.pendingNew ?? current.pendingNew,
      pendingExact: patch.pendingExact ?? current.pendingExact,
      frozenLines: patch.frozenLines === undefined ? current.frozenLines : patch.frozenLines,
    };
    return capReadingEntries(all);
  });
}

export async function readStopConfirm($: StateDollar): Promise<string | null> {
  const value = await read($, stopConfirmAtom);
  return typeof value === "string" && value ? value : null;
}

export async function writeStopConfirm($: StateDollar, runId: string | null): Promise<void> {
  await update($, stopConfirmAtom, () => (typeof runId === "string" && runId ? runId : null));
}

export async function readStopRequest($: StateDollar): Promise<StopRequest | null> {
  const raw = (await read($, stopRequestAtom)) as Partial<StopRequest> | null;
  if (!raw || typeof raw.runId !== "string" || !raw.runId) return null;
  return {
    runId: raw.runId,
    requestedAt: typeof raw.requestedAt === "number" ? raw.requestedAt : 0,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

export async function writeStopRequest(
  $: StateDollar,
  request: StopRequest | null,
  expected?: StopRequest,
): Promise<void> {
  await update($, stopRequestAtom, (current) => {
    if (
      expected &&
      (current?.runId !== expected.runId ||
        current.requestedAt !== expected.requestedAt ||
        current.error !== expected.error)
    )
      return current;
    return request && typeof request.runId === "string" && request.runId
      ? {
          runId: request.runId,
          requestedAt: request.requestedAt,
          ...(request.error ? { error: request.error } : {}),
        }
      : null;
  });
}

export async function readHelpOpen($: StateDollar): Promise<boolean> {
  return Boolean(await read($, helpAtom));
}

export async function writeHelpOpen($: StateDollar, open: boolean): Promise<void> {
  await update($, helpAtom, () => Boolean(open));
}

/**
 * Restores the saved filter from `$.store`. Holds only that preference: never
 * prompts, files, run ids or model output.
 */
export async function hydratePrefsFromStore($: EngineInterface): Promise<void> {
  try {
    const saved = await $.store.get(STORE_PREFS_KEY);
    if (!saved || typeof saved !== "object") return;
    const filter = normalizeFilter((saved as { monitorFilter?: unknown }).monitorFilter);
    if (filter) await update($, filterAtom, () => filter);
  } catch {
    // Store may be unavailable in restricted/test environments; keep defaults.
  }
}

export async function savePrefsToStore($: EngineInterface, filter: MonitorFilter): Promise<void> {
  try {
    await $.store.set(STORE_PREFS_KEY, { monitorFilter: normalizeFilter(filter) ?? "active" });
  } catch {
    // Best-effort preference persistence.
  }
}
