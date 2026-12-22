import { formatUntil, renderAccountQuota, type AccountQuota } from "./account-quota.js";
import { renderBridgeSpend, renderBurnRate } from "./bridge-spend.js";
import { formatQueueBlocker } from "./concurrency.js";
import type { Delegator } from "./delegation.js";
import { sessionDrainNote } from "./delegation-types.js";
import { authRecoveryAdvice } from "./failure.js";
import type { FaultEntry } from "./fault-log.js";
import { SERVER_NAME } from "./identity.js";
import { formatTokenCount } from "./progress.js";
import { changedCount } from "./render-ops.js";
import { COUNCIL_SLOTS } from "./routing.js";
import type { LoginStatus } from "./status-view.js";
import { headerSafe } from "./steering.js";
import { TOOLS } from "./tools.js";
import { UPSTREAM_AGY_RELEASE_URL, UPSTREAM_AGY_VERSION } from "./upstream-agy.js";
import { AUTH_FAIL_FAST_THRESHOLD, type UpstreamState } from "./upstream-breaker.js";

export function formatAgeSec(from: number, to = Date.now()): string {
  const s = Math.max(0, Math.round((to - from) / 1000));
  return `${s}s`;
}

/** Renders the `login:` status line with conditional recovery advice. */
export function loginStatusLine(login?: LoginStatus): string | undefined {
  if (!login || login.status === "authenticated") return undefined;
  const reason = login.reason ? ` (${headerSafe(login.reason, 200)})` : "";
  if (login.status === "unauthenticated") {
    return `login: not signed in${reason} - ${authRecoveryAdvice("signed_out")}`;
  }
  if (!login.reason) return "login: unknown";
  const advice = /authentication/i.test(login.reason)
    ? ` - ${authRecoveryAdvice("ambiguous")}`
    : "";
  return `login: unknown${reason}${advice}`;
}

/** The breaker's state in one line, worded for what it does at this failure count. */
function upstreamLine(u: UpstreamState, login?: LoginStatus): string {
  if (u.kind === "unauthenticated") {
    const head = `upstream: ${u.failures} run(s) in a row failed authentication; `;
    // The breaker fails waiting runs at once only from the second sign-in failure.
    if (u.failures >= AUTH_FAIL_FAST_THRESHOLD) {
      const mode = login?.status === "unauthenticated" ? "signed_out" : "ambiguous";
      return `${head}one run at a time checks the login, the rest fail at once (${authRecoveryAdvice(mode)})`;
    }
    return head + "the next run checks the login while the rest wait for it";
  }
  const head = u.shared
    ? "upstream: another bridge on this machine saw network failures; "
    : `upstream: ${u.failures} failure(s) in a row while unreachable; `;
  if (u.holdSec > 0) return `${head}new runs wait ${u.holdSec}s, then one probes`;
  return `${head}the next run probes before the rest start`;
}

function preflightLine(
  status: ReturnType<Delegator["status"]>,
  diagnostics?: { modelsError?: string; login?: LoginStatus },
): string {
  const blockers: string[] = [];
  if (status.notInstalled) blockers.push("agy not installed");
  if (diagnostics?.login?.status === "unauthenticated") blockers.push("not signed in");
  else if (
    diagnostics?.login?.status === "unknown" &&
    !status.upstream &&
    /authentication/i.test(diagnostics.login.reason ?? "")
  ) {
    blockers.push("login status unknown");
  }
  if (status.drain?.draining) blockers.push("draining");
  if (status.upstream) {
    blockers.push(
      status.upstream.shared
        ? `upstream ${status.upstream.kind} (shared hold)`
        : `upstream ${status.upstream.kind} (${status.upstream.failures} failure(s))`,
    );
  }
  if (status.budget !== undefined && status.spent >= status.budget) {
    blockers.push(`budget exhausted (${status.spent}/${status.budget})`);
  }
  if (status.cooldowns.length > 0) {
    blockers.push(`${status.cooldowns.length} model(s) on cooldown`);
  }
  return blockers.length === 0
    ? "preflight: ready"
    : `preflight: attention (${blockers.join("; ")})`;
}

export function renderStatus(
  status: ReturnType<Delegator["status"]>,
  available: { id: string; name: string }[] | null,
  nonce: string,
  version: string,
  protocolLabel: string,
  effective: Awaited<ReturnType<Delegator["effectiveRoutes"]>> = [],
  account?: AccountQuota,
  agents: string[] = [],
  extraLines: readonly string[] = [],
  diagnostics?: { modelsError?: string; login?: LoginStatus; faults?: FaultEntry[] },
): string {
  const now = Date.now();
  const loginLine = loginStatusLine(diagnostics?.login);
  const lines: string[] = [
    `server: ${SERVER_NAME} ${version} (${protocolLabel})`,
    ...extraLines,
    preflightLine(status, diagnostics),
    `agy ${status.agyVersion}`,
    `tracked upstream agy CLI: ${UPSTREAM_AGY_VERSION} (${UPSTREAM_AGY_RELEASE_URL})`,
    status.preference
      ? `model choice (set_model): ${status.preference.model}` +
        (status.preference.effort ? ` at ${status.preference.effort} effort` : "") +
        ", placed ahead of every tool chain"
      : status.askModel
        ? "model choice (set_model): none yet - tools refuse to run until the user picks one"
        : "model choice (set_model): none; AGY_ASK_MODEL is off, tool chains route on their own",
    ...(status.preference?.reviewerModel || status.reviewerModel
      ? [
          `reviewer model (adversarial_review): ${status.preference?.reviewerModel ?? status.reviewerModel}` +
            (status.preference?.reviewerEffort
              ? ` at ${status.preference.reviewerEffort} effort`
              : ""),
        ]
      : []),
    ...(status.preference?.toolEfforts || Object.keys(status.perToolEfforts).length
      ? [
          `per-tool effort defaults: ${Object.entries({
            ...status.perToolEfforts,
            ...status.preference?.toolEfforts,
          })
            .map(([t, e]) => `${t}=${e}`)
            .join(", ")}`,
        ]
      : []),
    status.missingFlags.length
      ? `flags this agy lacks: ${status.missingFlags.join(", ")}`
      : "all flags this bridge uses are supported",
    `runs: ${status.inFlight} in flight (${status.inFlightRead} read, ${status.inFlightWrite} write), ${status.queued} queued`,
    `concurrency: max=${status.concurrency.max} (AGY_MAX_CONCURRENCY), max_write=${status.concurrency.maxWrite} (AGY_MAX_WRITE_CONCURRENCY)` +
      (status.concurrency.maxQueueDepth !== undefined
        ? `, max_queue=${status.concurrency.maxQueueDepth} (AGY_MAX_QUEUE_DEPTH)`
        : "") +
      (status.concurrency.maxQueueWaitSec !== undefined
        ? `, max_queue_wait=${status.concurrency.maxQueueWaitSec}s (AGY_MAX_QUEUE_WAIT_SEC)`
        : "") +
      (status.concurrency.maxHostLoad !== undefined
        ? `, max_host_load=${status.concurrency.maxHostLoad} (AGY_MAX_HOST_LOAD)`
        : ""),
    `delegation depth: ${status.depth}`,
    (status.budget !== undefined
      ? `reported tokens: ${status.spent} of ${status.budget} admission budget (in-flight/unknown usage may exceed it)`
      : `reported tokens: ${status.spent} (no budget set)`) +
      (status.maxTokensPerRun !== undefined
        ? ` | per-run limit: ${status.maxTokensPerRun} (AGY_MAX_TOKENS_PER_RUN)`
        : "") +
      (status.maxCacheReadTokensPerRun !== undefined
        ? ` | per-run cache-read limit: ${status.maxCacheReadTokensPerRun} (AGY_MAX_CACHE_READ_TOKENS_PER_RUN)`
        : ""),
    ...renderBridgeSpend(status.bridgeSpend),
    ...renderBurnRate(status.burnRate),
    ...(status.drain?.draining
      ? [
          status.drain.safeToUpdate
            ? `drain mode: ON - SAFE TO UPDATE (0 in flight, 0 queued${status.drain.since ? `; draining ${formatAgeSec(status.drain.since, now)}` : ""})`
            : `drain mode: ON - refusing new dispatches; waiting for ${status.drain.inFlight} in flight, ${status.drain.queued} queued before safe_to_update`,
          ...sessionDrainNote(status.drain),
        ]
      : []),
    ...(status.upstream ? [upstreamLine(status.upstream, diagnostics?.login)] : []),
    ...(loginLine ? [loginLine] : []),
    ...(status.runStore && status.runStore.failedWrites > 0
      ? [
          `run store: degraded (${status.runStore.failedWrites} failed write(s)${status.runStore.lastError ? `, last error: ${headerSafe(status.runStore.lastError, 200)}` : ""}) - finished runs are held in memory fallback until disk writes recover`,
        ]
      : []),
    `warm sessions: ${status.warm.resident} resident`,
    `read-only runs: ${
      status.readOnly.enforced
        ? status.readOnly.mode === "strict"
          ? "enforced, writes blocked outside agy state/temp"
          : "enforced, workspace writes blocked"
        : status.readOnly.policy === "require" || status.readOnly.policy === "strict"
          ? `refused, they cannot be confined - ${headerSafe(status.readOnly.reason ?? "", 200)}`
          : `watched, not enforced - ${headerSafe(status.readOnly.reason ?? "", 200)}`
    } (AGY_READ_ONLY_ENFORCEMENT=${status.readOnly.policy})`,
    `write confinement default: ${status.writeConfinement} (AGY_WRITE_CONFINEMENT) | brief precedence default: ${status.briefPrecedence ? "on" : "off"} (AGY_BRIEF_PRECEDENCE)`,
  ];

  if (status.activeRuns.running.length) {
    lines.push("", "in-flight runs:");
    for (const r of status.activeRuns.running) {
      const runElapsed = formatAgeSec(r.startedAt ?? r.enqueuedAt, now);
      const qElapsed = r.startedAt ? formatAgeSec(r.enqueuedAt, r.startedAt) : "0s";
      const liveUsage = r.liveUsage;
      const stepPart = r.liveSteps ? ` | ${r.liveSteps} step(s)` : "";
      const tokPart = liveUsage?.totalTokens ? ` | ${liveUsage.totalTokens} tok` : "";
      const cachePart = liveUsage?.cacheReadTokens
        ? ` | ${formatTokenCount(liveUsage.cacheReadTokens)} cache`
        : "";
      lines.push(
        `  ${headerSafe(r.runId, 80)} | ${headerSafe(r.tool, 60)} (${r.lane}/${r.priority}) | model=${headerSafe(r.model ?? "pending", 120)} | running=${runElapsed} (queued=${qElapsed})${stepPart}${tokPart}${cachePart} | cwd=${headerSafe(r.cwd, 300)}${r.sessionId ? ` | session=${headerSafe(r.sessionId, 160)}` : ""}`,
      );
    }
  }
  if (status.activeRuns.queued.length) {
    lines.push("", "queued runs (priority order):");
    for (const r of status.activeRuns.queued) {
      const blocker = r.queueBlocker ? ` | ${formatQueueBlocker(r.queueBlocker)}` : "";
      lines.push(
        `  #${r.queuePosition ?? "?"} ${headerSafe(r.runId, 80)} | ${headerSafe(r.tool, 60)} (${r.lane}/${r.priority}) | model=${headerSafe(r.model ?? "pending", 120)} | queued=${formatAgeSec(r.enqueuedAt, now)}${blocker} | cwd=${headerSafe(r.cwd, 300)}`,
      );
    }
  }
  if (status.recentRuns.length) {
    lines.push("", "recent finished runs (fetch full result via get_run):");
    for (const r of status.recentRuns.slice(0, 5)) {
      const end = r.finishedAt ?? now;
      const elapsed = r.startedAt
        ? `run=${formatAgeSec(r.startedAt, end)}${r.startedAt > r.enqueuedAt ? ` (q=${formatAgeSec(r.enqueuedAt, r.startedAt)})` : ""}`
        : `queued=${formatAgeSec(r.enqueuedAt, end)} (not started)`;
      lines.push(
        `  ${headerSafe(r.runId, 80)} [${headerSafe(r.state, 30)}] ${headerSafe(r.tool, 60)} | model=${headerSafe(r.model ?? "unknown", 120)} | ${elapsed}${r.usage?.totalTokens ? ` | ${r.usage.totalTokens} tok` : ""}${r.usage?.cacheReadTokens ? ` (${formatTokenCount(r.usage.cacheReadTokens)} cache)` : ""}${r.writeSummary ? ` | ${changedCount(r.writeSummary)} file(s)` : ""}`,
      );
    }
  }

  if (status.usage.length) {
    lines.push("", "usage by model:");
    for (const row of status.usage) {
      lines.push(
        `  ${headerSafe(row.model, 120)}: ${row.runs} run(s), ${row.totalTokens} reported tokens${row.cacheReadTokens ? `, ${row.cacheReadTokens} cache read` : ""}${row.unknownRuns ? `, ${row.unknownRuns} run(s) with incomplete usage` : ""}`,
      );
      for (const detail of row.incompleteDetails.slice(-3)) {
        lines.push(
          `    incomplete: ${headerSafe(detail.runId ?? "run", 80)}${detail.tool ? ` (${headerSafe(detail.tool, 60)})` : ""} - ${headerSafe(detail.reason, 200)} (${detail.reportedTokens} reported tokens)`,
        );
      }
    }
  }
  lines.push("", status.cooldowns.length ? "quota cooldowns:" : "quota cooldowns: none");
  for (const c of status.cooldowns) {
    lines.push(`  ${headerSafe(c.model, 120)}: ${formatUntil(c.secondsLeft, now)}`);
  }
  if (account) lines.push("", ...renderAccountQuota(account));
  lines.push("", "configured tool chains (selectors, not observed model use):");
  for (const tool of TOOLS) {
    if (tool.chain) lines.push(`  ${tool.name}: ${tool.chain.join(" -> ")}`);
  }
  lines.push("", "effective single-call routes (listed IDs, subject to cooldown):");
  for (const row of effective) {
    lines.push(
      `  ${row.tool}: ${row.error ? headerSafe(row.error, 240) : row.models.map((m) => headerSafe(m, 120)).join(" -> ")}`,
    );
  }
  lines.push(
    "default council policy (separate paid legs): " +
      COUNCIL_SLOTS.map((slot) => `${slot.label} (${slot.selectors.join(" | ")})`).join(", "),
  );
  lines.push(
    "",
    available
      ? "models agy offers:"
      : diagnostics?.modelsError
        ? `models agy offers: could not be listed (${headerSafe(diagnostics.modelsError, 240)})`
        : "models agy offers: could not be listed",
  );
  for (const m of available ?? []) {
    lines.push(`  ${headerSafe(m.id, 120)} - ${headerSafe(m.name, 160)}`);
  }
  if (agents.length) {
    lines.push(
      "",
      `agents available (agy agents): ${agents.map((a) => headerSafe(a, 80)).join(", ")}`,
    );
  }
  if (diagnostics?.faults && diagnostics.faults.length > 0) {
    lines.push("", "recent bridge diagnostics:");
    for (const f of diagnostics.faults.slice(0, 10)) {
      const repeat = f.count > 1 ? ` (x${f.count})` : "";
      const code = f.code ? ` [${headerSafe(f.code, 60)}]` : "";
      lines.push(
        `  [${headerSafe(f.category, 40)}/${headerSafe(f.component, 40)}]${code} ${headerSafe(f.summary, 240)}${repeat}`,
      );
    }
  }
  return `[${SERVER_NAME} ${nonce}] status\n${lines.join("\n")}`;
}
