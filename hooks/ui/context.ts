/**
 * What every AGY Monitor view draws from, and what it may do.
 *
 * One context is built per drawing by `monitor.tsx` from state alone: render
 * hooks read, they never write and never call out. Presses run the `act`
 * handlers, which write view state or start I/O outside the drawing.
 */
import type { RenderSurface } from "claude-code";
import type { AgyOutputReading, AgyRunDetail, AgyRunEvent } from "../../types/index";
import type { Task, Tasks } from "../store.js";
import type { MonitorFilter, MonitorSearch, MonitorView, StopRequest } from "../view-state.ts";
import type { Ui } from "./ui.ts";

export type SearchTarget = "runs" | "activity" | "output" | "files" | "details";

export type Connection = {
  status: "unknown" | "connected" | "unavailable";
  server: string | null;
  phase?: "startup" | "lost";
  reason?: string;
  message?: string;
};

export type Freshness = {
  status: "idle" | "refreshing" | "ok" | "timed_out" | "error";
  lastSuccessAt: number | null;
  observedAt?: number | null;
  lastAttemptAt: number | null;
  error: string | null;
};

export type FreshLook = { word: string; color: string; age?: number };

export type Actions = {
  select: (id: string) => Promise<void>;
  setFilter: (filter: MonitorFilter) => Promise<void>;
  /** Show another page of the run list; 0 is the newest rows. */
  page: (page: number) => Promise<void>;
  bodyPage: (page: number) => Promise<void>;
  setView: (view: MonitorView) => Promise<void>;
  backToList: () => Promise<void>;
  openSearch: () => Promise<void>;
  /** Dismisses the search input while keeping its active query. */
  commitSearch: (query?: string) => Promise<void>;
  /** Closes search and clears any active filter query. */
  clearSearch: () => Promise<void>;
  setQuery: (query: string) => Promise<void>;
  toggleFollow: () => Promise<void>;
  askStop: () => Promise<void>;
  confirmStop: () => Promise<void>;
  cancelStop: () => Promise<void>;
  copyPath: (path: string, surface?: RenderSurface, label?: string) => Promise<void>;
  toggleHelp: () => Promise<void>;
};

export type Ctx = {
  ui: Ui;
  /** Horizontal outer padding in cells (kept identical to the `cols` deduction). */
  pad: number;
  /** Columns the body may use, inside the pane's own padding. */
  cols: number;
  /** Rows the body may use. */
  rows: number;
  now: number;
  isScreenReader: boolean;
  sep: string;
  snapshot: Record<string, unknown> | null;
  connection: Connection;
  fresh: Freshness;
  freshLook: FreshLook;
  nextRefresh: number | null;
  /** The session's project, for the header. */
  project: string;
  tasks: Tasks;
  /** The rows the current filter shows, newest first. */
  list: Task[];
  selected: Task | null;
  detail: AgyRunDetail | null;
  events: Record<string, AgyRunEvent[]>;
  /** Recent sanitized hook/connection faults, oldest first. */
  hookFaults: Array<{ kind: string; message: string; count: number }>;
  filter: MonitorFilter;
  /** Which page of the run list is shown, 0 = newest. */
  listPage: number;
  view: MonitorView;
  detailOpen: boolean;
  showDetail: boolean;
  search: MonitorSearch;
  /** Which surface the active search query filters. */
  searchTarget: SearchTarget;
  reading: AgyOutputReading | null;
  stopConfirm: string | null;
  stopRequest: StopRequest | null;
  helpOpen: boolean;
  /** True when the pane is wide and tall enough to stack the list above the run. */
  roomy: boolean;
  /** True when this host scrolls an inner Box; older or non-terminal hosts draw the body whole. */
  scrollable: boolean;
  /** Rows the open view's body may take on a host that does not scroll it. */
  bodyRows: number;
  /**
   * Motion may play on this surface: the `motion` option is on, the surface
   * is the terminal, and no screen reader is in use.
   */
  motionOk: boolean;
  /**
   * The pane animates this drawing: motion is allowed and the selected run is
   * running. Only then does the pane ask for another frame, so an idle or
   * finished monitor runs no timer.
   */
  animate: boolean;
  act: Actions;
};

/** Returns the trimmed search query when active for `target`, else empty string. */
export function activeQueryFor(
  ctx: Pick<Ctx, "search" | "searchTarget">,
  target: SearchTarget,
): string {
  if (ctx.searchTarget !== target) return "";
  return ctx.search.query.trim();
}
