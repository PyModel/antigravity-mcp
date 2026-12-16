import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { Delegator } from "./delegation.js";
import { redactDeep } from "./egress.js";
import { failureStructuredOfRecord, structuredOfRecord, structuredRunSummary } from "./render.js";
import {
  RUN_ACTIVE_URI,
  RUN_EVENTS_URI,
  RUN_URI_TEMPLATE,
  runResourceUri,
  type RunEvent,
} from "./run-events.js";
import { clipPartialOutput } from "./run-manager.js";
import { isValidRunId, type RunRecord } from "./run-store.js";

const MAX_LEGACY_SUBSCRIPTIONS = 1_024;
const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 250;
const RESOURCE_LIST_LIMIT = 50;

export interface RegisterRunResourcesOptions {
  era?: "modern" | "legacy";
  redact?: boolean;
  listChangedDebounceMs?: number;
}

function isSupportedRunUri(uri: string): boolean {
  if (uri === RUN_ACTIVE_URI || uri === RUN_EVENTS_URI) return true;
  if (!uri.startsWith("agy://runs/")) return false;
  return isValidRunId(uri.slice("agy://runs/".length));
}

function serializeJson(payload: unknown, redactOutput: boolean): string {
  const safe = redactOutput ? redactDeep(payload).value : payload;
  return JSON.stringify(safe, null, 2);
}

function runPayload(rec: RunRecord, redactOutput: boolean): Record<string, unknown> {
  const summary = structuredRunSummary(rec);
  const details = structuredOfRecord(rec) ?? failureStructuredOfRecord(rec);
  const output =
    rec.output !== undefined
      ? rec.output
      : rec.partialOutput !== undefined
        ? clipPartialOutput(rec.partialOutput, redactOutput)
        : undefined;
  return {
    ...summary,
    ...(details ?? {}),
    resource_uri: runResourceUri(rec.runId),
    ...(rec.title ? { title: rec.title } : {}),
    ...(rec.error ? { error: rec.error } : {}),
    ...(rec.note ? { note: rec.note } : {}),
    ...(rec.writeSummary ? { write_summary: rec.writeSummary } : {}),
    ...(output !== undefined
      ? rec.output !== undefined
        ? { output }
        : { partial_output: output }
      : {}),
  };
}

function targetUrisFor(event: RunEvent): string[] {
  const uris: string[] = [];
  if (event.kind === "run_progress") {
    if (event.runId) uris.push(runResourceUri(event.runId));
    return uris;
  }
  uris.push(RUN_EVENTS_URI);
  if (
    event.kind === "run_started" ||
    event.kind === "run_paused" ||
    event.kind === "run_settled" ||
    event.kind === "run_stalled"
  ) {
    uris.push(RUN_ACTIVE_URI);
  }
  if (event.runId) uris.push(runResourceUri(event.runId));
  return uris;
}

/**
 * Registers MCP resources (`agy://runs/{runId}`, `agy://runs/active`,
 * `agy://runs/events`) and wires dual-era server-pushed update notifications
 * (`AG-25`):
 *
 * - On MCP `2025-11-25` (`era !== "modern"`), handles `resources/subscribe`
 *   and `resources/unsubscribe` with a 1,024-URI cap and sends
 *   `notifications/resources/updated` only for subscribed URIs.
 * - On MCP `2026-07-28` (`era === "modern"`), emits `sendResourceUpdated`
 *   unconditionally so `serveStdio`'s `StdioListenRouter` routes matching
 *   URIs to active `subscriptions/listen` streams and drops unmatched ones.
 * - Chains `server.server.onclose` without overwriting any prior handler.
 */
export function registerRunResources(
  server: McpServer,
  delegatorOrReady: Delegator | Promise<Delegator>,
  options: RegisterRunResourcesOptions = {},
): void {
  const redactOutput = options.redact !== false;
  const isModern = options.era === "modern";
  const debounceMs = options.listChangedDebounceMs ?? DEFAULT_LIST_CHANGED_DEBOUNCE_MS;
  const resolveDelegator = (): Promise<Delegator> =>
    delegatorOrReady instanceof Promise ? delegatorOrReady : Promise.resolve(delegatorOrReady);

  const legacySubs = new Set<string>();
  let closed = false;
  let unsubscribeEvents: (() => void) | undefined;
  let listChangedTimer: ReturnType<typeof setTimeout> | undefined;

  server.registerResource(
    "active-runs",
    RUN_ACTIVE_URI,
    {
      title: "Active Antigravity Runs",
      description:
        "Live JSON snapshot of currently queued and running Antigravity delegations owned by this bridge.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri) => {
      const delegator = await resolveDelegator();
      const active = delegator.listRuns({ state: "active", limit: RESOURCE_LIST_LIMIT });
      const payload = {
        capturedAt: Date.now(),
        runs: active.map(structuredRunSummary),
        live: delegator.activeRuns(),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: serializeJson(payload, redactOutput),
          },
        ],
      };
    },
  );

  server.registerResource(
    "run-events",
    RUN_EVENTS_URI,
    {
      title: "Antigravity Run Events",
      description:
        "Bounded ring of recent run_started, run_paused, run_settled, run_stalled, and budget_threshold events. Subscribe to receive push notifications for every run.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri) => {
      const delegator = await resolveDelegator();
      const payload = {
        capturedAt: Date.now(),
        events: delegator.runEvents.recent(100),
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: serializeJson(payload, redactOutput),
          },
        ],
      };
    },
  );

  const template = new ResourceTemplate(RUN_URI_TEMPLATE, {
    list: async () => {
      const delegator = await resolveDelegator();
      const rows = delegator.listRuns({ limit: RESOURCE_LIST_LIMIT });
      return {
        resources: rows.map((r) => ({
          uri: runResourceUri(r.runId),
          name: r.runId,
          title: r.title ? `${r.title} (${r.state})` : `${r.tool} [${r.state}]`,
          description: `${r.tool} (${r.lane}) state=${r.state}${r.model ? ` model=${r.model}` : ""}`,
          mimeType: "application/json",
        })),
      };
    },
    complete: {
      runId: async (prefix: string) => {
        const delegator = await resolveDelegator();
        return delegator
          .listRuns({ limit: RESOURCE_LIST_LIMIT })
          .map((r) => r.runId)
          .filter((id) => id.startsWith(prefix))
          .slice(0, 50);
      },
    },
  });

  server.registerResource(
    "run",
    template,
    {
      title: "Antigravity Run Record",
      description:
        "Detailed JSON state, checkpoint metadata, write summary, and output/partial output for a single run_id.",
      mimeType: "application/json",
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    async (uri, variables) => {
      const rawId = variables.runId;
      const runId = Array.isArray(rawId) ? rawId[0] : rawId;
      if (typeof runId !== "string" || !isValidRunId(runId)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid run_id in URI "${uri.href}".`,
        );
      }
      const delegator = await resolveDelegator();
      const rec = delegator.peekRun(runId);
      if (!rec) {
        throw new ResourceNotFoundError(uri.href);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: serializeJson(runPayload(rec, redactOutput), redactOutput),
          },
        ],
      };
    },
  );

  if (!isModern) {
    server.server.setRequestHandler("resources/subscribe", (request) => {
      const uri = request.params.uri;
      if (!isSupportedRunUri(uri)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Unsupported Antigravity resource URI "${uri}".`,
        );
      }
      if (!legacySubs.has(uri) && legacySubs.size >= MAX_LEGACY_SUBSCRIPTIONS) {
        throw new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Subscription limit reached (${MAX_LEGACY_SUBSCRIPTIONS}).`,
        );
      }
      legacySubs.add(uri);
      return {};
    });
    server.server.setRequestHandler("resources/unsubscribe", (request) => {
      legacySubs.delete(request.params.uri);
      return {};
    });
  }

  const scheduleListChanged = () => {
    if (closed) return;
    if (listChangedTimer) return;
    listChangedTimer = setTimeout(() => {
      listChangedTimer = undefined;
      if (closed) return;
      server.server.sendResourceListChanged().catch(() => {});
    }, debounceMs);
    listChangedTimer.unref?.();
  };

  const onEvent = (event: RunEvent) => {
    if (closed) return;
    const uris = targetUrisFor(event);
    for (const uri of uris) {
      if (isModern || legacySubs.has(uri)) {
        server.server.sendResourceUpdated({ uri }).catch(() => {});
      }
    }
    if (
      event.kind === "run_started" ||
      event.kind === "run_paused" ||
      event.kind === "run_settled"
    ) {
      scheduleListChanged();
    }
  };

  if (delegatorOrReady instanceof Promise) {
    void delegatorOrReady.then(
      (delegator) => {
        if (closed) return;
        unsubscribeEvents = delegator.runEvents.subscribe(onEvent);
      },
      () => {},
    );
  } else {
    unsubscribeEvents = delegatorOrReady.runEvents.subscribe(onEvent);
  }

  const prevOnClose = server.server.onclose;
  server.server.onclose = () => {
    if (!closed) {
      closed = true;
      legacySubs.clear();
      if (listChangedTimer) {
        clearTimeout(listChangedTimer);
        listChangedTimer = undefined;
      }
      unsubscribeEvents?.();
      unsubscribeEvents = undefined;
    }
    prevOnClose?.();
  };
}
