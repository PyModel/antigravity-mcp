import type { Capabilities } from "./capabilities.js";
import { AbortError, Admission, WriteConflictError, type QueueBlocker } from "./concurrency.js";
import { delegationDepth, type Config } from "./config.js";
import { resolveWriteLockKeys } from "./write-lock.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { BRIDGE_VERSION } from "./bridge-identity.js";
import { makeDenialTag, querySeatbeltDenials } from "./sandbox-denials.js";
import { redact } from "./egress.js";
import { writeScrubbedOutputFile } from "./file-io.js";
import { combineSnapshots, snapshotTree, treeChanged } from "./worktree.js";
import { InvalidRequestError, type FailureKind } from "./failure.js";
import type { FaultEntry } from "./fault-log.js";
import type { Effort, ModelInfo, ModelListError, ModelRegistry } from "./models.js";
import {
  MemoryPreferenceStore,
  type ModelPreference,
  type PreferenceStore,
} from "./preferences.js";
import type { AccountQuota } from "./account-quota.js";
import {
  executeAttemptWithRefresh,
  type AttemptHost,
  type AttemptInput,
} from "./delegation-attempt.js";
import { QuotaInventory } from "./delegation-quota.js";
import { CooldownRegistry } from "./quota.js";
import { resolveDefaultChoice, resolveRoute, type FanoutLeg, type Route } from "./routing.js";
import { executeFanout, wrapTrackedProgress } from "./delegation-fanout.js";
import type { AgyProcess } from "./runner.js";
import { applyBriefPrecedence, assertJsonSchemaIsSendable } from "./runner-args.js";
import { RunManager, type CancelResult } from "./run-manager.js";
import { MemoryRunStore, type RunRecord } from "./run-store.js";
import { UsageLedger } from "./usage.js";
import { WarmSessions } from "./warm.js";
import {
  addUsage,
  continueWithSteers,
  foldQueuedSteersForStart,
  SteerBox,
  steerRecord,
  steerRecords,
  type SteerBroadcastResult,
  type SteerMode,
  type SteerOutcome,
} from "./steering.js";
import {
  completedFromDelegation,
  completedFromError,
  LiveRunTracker,
  type CompletedRunRecord,
  type LiveRunSnapshot,
} from "./live-runs.js";
import {
  assertDelegationAllowed,
  assertDepthAllowed,
  awaitDispatchHandle,
  buildDelegatorStatus,
  buildUpdatedPreference,
  computeEffectiveRoutes,
  dirsForRequest,
  normalizeDelegationRequest,
  prepareDispatchPlan,
  rememberSessionModel,
  startWriteTracking,
  tryReprobeCapabilities,
  type DispatchOutcome,
  type SetPreferenceOptions,
} from "./delegation-policy.js";
import {
  drainingError,
  ModelNotChosenError,
  treeMovedWarning,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
  type DrainState,
} from "./delegation-types.js";
import { UpstreamBreaker } from "./upstream-breaker.js";

export type DelegatorStatus = ReturnType<Delegator["status"]>;
/**
 * Runs a tool's prompt through agy with dual-lane priority admission, persistent
 * run lifecycle tracking, read-only/write confinement, per-run write diffs &
 * backups, quota-group awareness, and warm session pooling.
 */
export class Delegator {
  private readonly cooldowns: CooldownRegistry;
  private readonly admission: Admission;
  private readonly ledger: UsageLedger;
  private readonly warm: WarmSessions;
  private readonly prefs: PreferenceStore;
  private readonly runs: RunManager;
  private readonly depth: number;
  private readonly live = new Set<AgyProcess>();
  private readonly conversationModels = new Map<string, string>();
  private readonly inventory: QuotaInventory;
  private readonly upstream: UpstreamBreaker;
  private readonly steers: SteerBox;
  private drainingSince: number | undefined;
  private lastReprobeAt = 0;
  readonly liveRuns: LiveRunTracker;

  constructor(
    private readonly cfg: Config,
    private readonly models: ModelRegistry,
    private caps: Capabilities,
    private readonly deps: DelegationDeps = {},
    env: Record<string, string | undefined> = process.env,
  ) {
    this.depth = delegationDepth(env);
    this.cooldowns = deps.cooldowns ?? new CooldownRegistry();
    const defaultWriteCap = cfg.maxConcurrency >= 2 ? cfg.maxConcurrency - 1 : 1;
    this.admission = new Admission(cfg.maxConcurrency, {
      maxWriteConcurrency: cfg.maxWriteConcurrency ?? defaultWriteCap,
      ...(cfg.maxQueueDepth !== undefined ? { maxQueueDepth: cfg.maxQueueDepth } : {}),
      priorityAgingMs: cfg.priorityAgingSec * 1000,
    });
    this.ledger = new UsageLedger(cfg.budgetTokens);
    this.warm = new WarmSessions(cfg, caps, { ...deps, env: this.childEnv() });
    this.prefs = deps.preferences ?? new MemoryPreferenceStore();
    this.runs = new RunManager(
      deps.runStore ?? new MemoryRunStore(),
      cfg.redact,
      deps.now,
      500,
      cfg.maxOutputChars,
    );
    this.liveRuns = new LiveRunTracker(cfg.redact, deps.now);
    this.inventory = new QuotaInventory(cfg, caps, models, this.cooldowns, deps);
    this.upstream = new UpstreamBreaker(deps.upstreamStore, {
      maxWaitMs: cfg.upstreamWaitSec * 1000,
      ...(deps.timing?.upstreamHoldMs !== undefined
        ? { baseHoldMs: deps.timing.upstreamHoldMs }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    this.steers = new SteerBox(deps.now ?? Date.now, cfg.redact);
  }

  /** Everything the `agy_status` tool reports, including live running/queued details. */
  status(opts: { includeRecent?: boolean } = {}) {
    return buildDelegatorStatus({
      ...(opts.includeRecent === false ? { includeRecent: false } : {}),
      cfg: this.cfg,
      caps: this.caps,
      confinement: this.deps.confinement,
      prefs: this.prefs,
      ledger: this.ledger,
      cooldowns: this.cooldowns,
      admission: this.admission,
      runs: this.runs,
      warm: this.warm,
      depth: this.depth,
      upstream: this.upstream.state(),
      drain: this.drainState(),
    });
  }

  /** Re-probes agy capabilities when currently degraded/notInstalled (bounded cooldown). */
  async maybeReprobeCapabilities(force = false): Promise<boolean> {
    const res = await tryReprobeCapabilities(
      this.caps,
      this.deps.reprobeCapabilities,
      this.lastReprobeAt,
      this.deps.now?.() ?? Date.now(),
      force,
    );
    this.lastReprobeAt = res.probedAt;
    if (!res.next) return false;
    this.caps = res.next;
    this.warm.updateCapabilities(res.next);
    this.inventory.updateCapabilities(res.next);
    if (res.improved) this.models.invalidate();
    return res.improved;
  }

  private decorateRunRecord(record: RunRecord) {
    const queueBlocker =
      record.state === "queued" ? this.admission.queueBlocker(record.runId) : undefined;
    return {
      record,
      ...(record.state === "queued"
        ? {
            queuePosition: this.admission.queuePosition(record.runId),
            ...(queueBlocker ? { queueBlocker } : {}),
          }
        : {}),
      ...(this.runs.isUnsaved(record.runId) ? { unsaved: true } : {}),
    };
  }

  getRun(
    runId: string,
    opts?: { waitSec?: number; signal?: AbortSignal },
  ): Promise<{
    done: boolean;
    record: RunRecord;
    queuePosition?: number;
    queueBlocker?: QueueBlocker;
    unsaved?: boolean;
  }> {
    return this.runs
      .waitFor(runId, opts?.waitSec ?? 0, opts?.signal)
      .then((res) => ({ done: res.done, ...this.decorateRunRecord(res.record) }));
  }

  async getRunsAny(
    runIds: readonly string[],
    opts?: { waitSec?: number; signal?: AbortSignal },
  ): Promise<{
    done: boolean;
    settledIds: string[];
    items: {
      record: RunRecord;
      queuePosition?: number;
      queueBlocker?: QueueBlocker;
      unsaved?: boolean;
    }[];
  }> {
    const res = await this.runs.waitForAny(runIds, opts?.waitSec ?? 0, opts?.signal);
    return {
      done: res.done,
      settledIds: res.settledIds,
      items: res.records.map((record) => this.decorateRunRecord(record)),
    };
  }

  listRuns(opts?: {
    state?: string;
    limit?: number;
    cwd?: string;
    failureKind?: FailureKind;
  }): RunRecord[] {
    return this.runs.list(opts);
  }

  cancelRun(opts: { runId?: string; allQueued?: boolean; all?: boolean }): Promise<CancelResult> {
    return this.runs.cancel(opts);
  }

  /** Enters (`true`) or exits (`false`) drain mode for graceful upgrades (`AG-21`). */
  setDraining(enabled: boolean): DrainState {
    if (enabled) this.drainingSince ??= this.deps.now?.() ?? Date.now();
    else this.drainingSince = undefined;
    return this.drainState();
  }

  /** Current drain-mode status, including whether the bridge has 0 active/queued runs. */
  drainState(): DrainState {
    const inFlight = this.admission.inFlight;
    const queued = this.admission.queued;
    const draining = this.drainingSince !== undefined;
    return {
      draining,
      ...(this.drainingSince !== undefined ? { since: this.drainingSince } : {}),
      inFlight,
      queued,
      safeToUpdate: draining && inFlight === 0 && queued === 0,
    };
  }

  /**
   * Queues a message for a queued or running run (or replaces a queued run's prompt
   * in place when `mode === "replace"`).
   */
  steerRun(
    runId: string,
    message: string,
    mode: SteerMode = "append",
  ): SteerOutcome & { record: RunRecord } {
    assertDepthAllowed(this.depth, this.cfg.maxDelegationDepth);
    return steerRecord(this.steers, this.runs, runId, message, {
      mode,
      allowLeadingDash: this.caps.has("--print"),
    });
  }

  /** Broadcasts a steering message to named `runIds` or every active run owned by this bridge. */
  steerRuns(
    targets: { runIds?: readonly string[]; allActive?: boolean },
    message: string,
    mode: SteerMode = "append",
  ): SteerBroadcastResult {
    assertDepthAllowed(this.depth, this.cfg.maxDelegationDepth);
    const ids = targets.allActive
      ? this.runs
          .list({ state: "active", limit: 200 })
          .filter((r) => this.steers.has(r.runId) && !r.fanoutParent && !r.fanout)
          .map((r) => r.runId)
      : (targets.runIds ?? []);
    return steerRecords(this.steers, this.runs, ids, message, {
      mode,
      allowLeadingDash: this.caps.has("--print"),
    });
  }

  /** See {@link QuotaInventory.accountQuota}. */
  accountQuota(forceRefresh = false): Promise<AccountQuota> {
    return this.inventory.accountQuota(forceRefresh);
  }

  /** Zero-spawn read of the last cached account quota snapshot (for live UI polling). */
  lastAccountQuota(): AccountQuota | null {
    return this.inventory.lastAccountQuota();
  }

  /** Live in-flight runs tracked in memory (zero subprocess spawns). */
  activeRuns(): LiveRunSnapshot[] {
    return this.liveRuns.activeRuns();
  }

  /** Bounded recent completed/failed run telemetry records. */
  recentRuns(limit = 25): CompletedRunRecord[] {
    return this.liveRuns.recentRuns(limit);
  }

  availableModels(): Promise<ModelInfo[] | null> {
    return this.models.available();
  }

  modelsLastError(): ModelListError | undefined {
    return this.models.lastError();
  }

  recentFaults(limit = 10): FaultEntry[] {
    return this.deps.faultLog?.recent(limit) ?? [];
  }

  /** Configured `agy agents` names, or empty when unavailable/older CLI. */
  availableAgents(forceRefresh = false): Promise<string[]> {
    return this.inventory.availableAgents(forceRefresh);
  }

  defaultChoice(): Promise<ModelPreference | null> {
    return resolveDefaultChoice(this.cfg, this.models);
  }

  async setPreference(
    model: string | undefined,
    effort: Effort | undefined,
    opts: SetPreferenceOptions = {},
  ): Promise<ModelPreference> {
    const available = await this.models.available();
    if (!available) {
      const why = this.models.lastError();
      throw new Error(
        `set_model could not verify the model: \`agy models\` failed${why ? ` (${why.message})` : ""}, so nothing was saved. ` +
          "Check that agy is installed and signed in, then call set_model again.",
      );
    }
    const pref = await buildUpdatedPreference(
      model,
      effort,
      opts,
      this.prefs.load(),
      this.cfg,
      this.models,
      available,
    );
    this.prefs.save(pref);
    return pref;
  }

  shutdown(): void {
    this.runs.shutdown();
    this.warm.shutdown();
    for (const proc of this.live) {
      proc.kill("SIGTERM");
      proc.kill("SIGKILL");
    }
    this.live.clear();
  }

  private childEnv(): Record<string, string> {
    return { AGY_DELEGATION_DEPTH: String(this.depth + 1) };
  }

  private rememberConversationModel(
    conversationId: string | undefined,
    model: string | undefined,
  ): void {
    rememberSessionModel(this.conversationModels, conversationId, model);
  }

  private lookupConversationModel(conversationId: string | undefined): string | undefined {
    if (!conversationId) return undefined;
    return (
      this.conversationModels.get(conversationId) ?? this.runs.findModelBySession(conversationId)
    );
  }

  /**
   * Primary execution entry point supporting synchronous, background (`background: true`),
   * and bounded-wait (`waitSec`) runs with persistent run IDs and deduplication.
   */
  async dispatch(
    rawReq: DelegationRequest,
    opts: { background?: boolean; waitSec?: number } = {},
  ): Promise<DispatchOutcome> {
    const req = normalizeDelegationRequest(rawReq);
    assertJsonSchemaIsSendable(req.jsonSchema);
    await this.maybeReprobeCapabilities();
    assertDelegationAllowed(req, this.cfg, this.depth, this.ledger);

    const {
      plan,
      roots,
      briefPrecedence,
      prompt,
      loadedPrompt,
      outputTarget,
      outputScope,
      readOnly,
      writePlan,
      mode,
      lane,
      priority,
      maxTokens,
      maxCacheReadTokens,
      queueWaitSec,
      fingerprint,
    } = prepareDispatchPlan(req, this.cfg, this.caps, this.deps.confinement);

    const pref = this.prefs.load();
    if (this.cfg.askModel && !pref && !req.model && !req.conversationId) {
      throw new ModelNotChosenError(await this.defaultChoice(), await this.models.available());
    }
    const excludeFamilies = [...(req.excludeModelFamilies ?? [])];
    if (req.differentFamilyFromSession) {
      const priorModel = this.lookupConversationModel(req.differentFamilyFromSession);
      if (!priorModel) {
        throw new InvalidRequestError(
          `Cannot determine model family for session "${req.differentFamilyFromSession}" ` +
            `(not recorded by this server). Pass \`exclude_model_family\` (e.g. "gemini-neon") ` +
            `or an explicit \`model\` instead.`,
        );
      }
      excludeFamilies.push(priorModel);
    }

    const route = await this.routeFor(
      { ...req, ...(excludeFamilies.length ? { excludeModelFamilies: excludeFamilies } : {}) },
      pref,
    );
    const parent = req.fanoutParent;

    // Resolved up front so a queued write run is parked for its queue position; errors rethrow in-run.
    const writeLockKeys: { keys?: string[]; error?: unknown } = plan
      ? {}
      : await resolveWriteLockKeys(
          roots,
          req.writePaths,
          writePlan,
          this.cfg.writeLock,
          req.signal,
          req.writableDirs,
        ).then(
          (keys) => ({ keys }),
          (error: unknown) => ({ error }),
        );

    const dup = this.runs.checkDuplicate({
      idempotencyKey: req.idempotencyKey,
      retryFailed: req.retryFailed,
      fingerprint,
      lane,
      allowDuplicate: req.allowDuplicate,
    });
    if (dup?.kind === "reuse-saved") {
      return { kind: "saved", record: dup.record, deduplicated: true };
    }
    if (dup?.kind === "reuse-live") {
      return awaitDispatchHandle({
        handle: dup.handle,
        runs: this.runs,
        admission: this.admission,
        signal: req.signal,
        opts,
        deduplicated: true,
        abortHandleOnSignal: false,
      });
    }
    const attempt = dup?.kind === "next-attempt" ? dup.attempt : req.idempotencyKey ? 1 : undefined;
    const priorAttemptRunId = dup?.kind === "next-attempt" ? dup.priorRunId : undefined;
    if (!parent && this.drainingSince !== undefined) {
      throw drainingError(this.drainState());
    }

    // Refuse before a run exists, so even a background caller learns it at once.
    const refuseOnWriteConflict = !plan && req.onWriteConflict === "refuse";
    if (refuseOnWriteConflict && writeLockKeys.keys?.length) {
      const blocker = this.admission.writeConflict(writeLockKeys.keys);
      if (blocker) throw new WriteConflictError(blocker);
    }

    const snap = this.deps.snapshot ?? snapshotTree;
    const snapOpts = req.writableDirs?.length ? { excludeDirs: req.writableDirs } : undefined;
    const fingerprintTree = async () =>
      combineSnapshots(await Promise.all(roots.map((r) => snap(r, snapOpts))));
    const startedAt = this.deps.now?.() ?? Date.now();
    const initialModel =
      route.candidates[0]?.model ?? this.lookupConversationModel(req.conversationId);
    const initialEffort = route.candidates[0]?.effort ?? req.effort;

    const handle = this.runs.start(
      {
        tool: req.tool.name,
        lane,
        priority,
        cwd: req.cwd,
        dirs: dirsForRequest(req),
        ...(req.referenceDirs?.length ? { referenceDirs: req.referenceDirs } : {}),
        model: initialModel,
        effort: initialEffort,
        sessionId: req.conversationId,
        idempotencyKey: req.idempotencyKey,
        ...(attempt !== undefined ? { attempt } : {}),
        ...(priorAttemptRunId ? { priorAttemptRunId } : {}),
        fingerprint,
        timeoutSec: req.timeoutSec,
        maxTokens,
        ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
        writableDirs: req.writableDirs,
        briefPrecedence,
        ...(loadedPrompt
          ? { promptFile: loadedPrompt.path, promptSha256: loadedPrompt.sha256 }
          : {}),
      },
      async (ctx) => {
        if (!parent) {
          this.liveRuns.start({
            runId: ctx.runId,
            tool: req.tool.name,
            ...(initialModel ? { model: initialModel } : {}),
            ...(initialEffort ? { effort: initialEffort } : {}),
            mode,
            ...(readOnly ? { readOnly } : {}),
            ...(req.conversationId ? { conversationId: req.conversationId } : {}),
            clientRef: req.clientRef,
          });
        }
        const liveRunId = parent ? parent.runId : ctx.runId;
        const trackedProgress = wrapTrackedProgress(req, this.liveRuns, liveRunId);
        const onSessionId = (id: string) => {
          ctx.onSessionId(id);
          if (!parent) this.liveRuns.update(ctx.runId, { conversationId: id });
        };
        // Opened before the first await, so before anyone can learn the run id.
        this.steers.open(ctx.runId);
        try {
          if (writeLockKeys.error !== undefined) throw writeLockKeys.error;
          const finished = await this.admission.run(
            req.conversationId,
            async () => {
              // A fan-out leg is dispatched detached: its parent's cancel reaches the
              // child's controller only after dispatch returns. Check it here too.
              if (parent && req.signal?.aborted) throw new AbortError();
              this.ledger.assertWithinBudget();
              ctx.markRunning(initialModel);
              const turnStartedAt = this.deps.now?.() ?? Date.now();
              if (parent) {
                this.liveRuns.updateFanoutLeg(parent.runId, parent.legIndex, { state: "running" });
              } else {
                this.liveRuns.update(ctx.runId, { state: "running", stepType: "starting" });
              }
              const beforeSnap = plan ? await fingerprintTree() : { method: "none" as const };
              const collectWriteSummary = plan
                ? undefined
                : await startWriteTracking({
                    runId: ctx.runId,
                    roots,
                    cwd: req.cwd,
                    writePaths: req.writePaths,
                    writableDirs: req.writableDirs,
                    backup: req.backup ?? this.cfg.writeBackup,
                    scopeLabel: writePlan.label,
                    allowedPaths: writePlan.allowedPaths,
                    scopeOnly: writePlan.spec?.scope === "paths",
                    onSummary: (summary) => ctx.onWriteSummary(summary),
                  });
              const acceptedTurns: string[] = [];
              let pendingScrubbed = "";
              let lastStreamedText = "";
              let priorUsage: AgyUsage = EMPTY_USAGE;
              let priorSteps = 0;
              let lastTurnSteps = 0;
              const onScrubbedOutput = outputTarget
                ? (text: string) => {
                    pendingScrubbed = text;
                  }
                : undefined;
              const denialTag =
                writePlan.spec || readOnly?.enforced ? makeDenialTag(ctx.runId) : undefined;
              const writeConfinementSpec =
                writePlan.spec && denialTag ? { ...writePlan.spec, denialTag } : writePlan.spec;
              const collectSeatbeltDenials = async () => {
                if (!denialTag) return undefined;
                const query =
                  this.deps.querySeatbeltDenials ??
                  (this.deps.spawn ? undefined : querySeatbeltDenials);
                if (!query) return undefined;
                const denials = await query(denialTag, turnStartedAt).catch(() => []);
                if (!denials.length) return undefined;
                const procs = [...new Set(denials.map((d) => d.process))].slice(0, 4).join(",");
                const ops = [...new Set(denials.map((d) => d.operation))].slice(0, 4).join(",");
                this.deps.faultLog?.record({
                  category: "sandbox_denied",
                  component: "confine",
                  version: BRIDGE_VERSION,
                  code: "seatbelt_denied",
                  summary: `macOS Seatbelt denied ${denials.length} path(s) (proc=${procs}; op=${ops})`,
                });
                return denials;
              };
              const managedReq: DelegationRequest = {
                ...req,
                signal: ctx.signal,
                maxTokens,
                ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
                ...(denialTag ? { denialTag } : {}),
                onProgress: (p) => {
                  if (outputTarget && p.text) lastStreamedText = p.text;
                  const turnSteps = p.modelSteps ?? 0;
                  if (turnSteps > lastTurnSteps) lastTurnSteps = turnSteps;
                  const totalSteps = priorSteps + lastTurnSteps;
                  const hasPriorUsage =
                    priorUsage.totalTokens > 0 || priorUsage.cacheReadTokens > 0;
                  const combinedUsage = p.usage
                    ? addUsage(priorUsage, p.usage)
                    : hasPriorUsage
                      ? priorUsage
                      : undefined;
                  if (combinedUsage !== undefined || totalSteps > 0) {
                    ctx.onLiveUsage(combinedUsage, totalSteps);
                  }
                  ctx.onPartialText(p.text);
                  trackedProgress({
                    ...p,
                    tokens: combinedUsage?.totalTokens ?? p.tokens,
                    ...(combinedUsage ? { usage: combinedUsage } : {}),
                    modelSteps: totalSteps,
                  });
                },
              };
              const folded = foldQueuedSteersForStart({
                runId: ctx.runId,
                box: this.steers,
                prompt,
                allowLeadingDash: this.caps.has("--print"),
                ...(briefPrecedence ? { transformReplacement: applyBriefPrecedence } : {}),
                onSteering: (log) => ctx.onSteering(log),
              });
              let childSpawned = false;
              const onTurnSpawn = (info: { pid: number; pgid?: number; logPath: string }) => {
                childSpawned = true;
                ctx.onChildSpawn(info);
              };
              type OutputFileMeta = {
                outputPath?: string;
                outputBytes?: number;
                outputError?: string;
              };
              /**
               * Writes the scrubbed answer to `output_path`. A run that ended early
               * says so in the file's first line, so a partial report is never
               * mistaken for a finished one (`AG-23`).
               */
              const writeOutputFile = (text: string, endedEarly?: string): OutputFileMeta => {
                if (!outputTarget || !outputScope) return {};
                const banner = endedEarly
                  ? `[antigravity-mcp] partial output: the run ended early (${endedEarly}); the text below may be incomplete.\n\n`
                  : "";
                try {
                  const written = writeScrubbedOutputFile(outputTarget, {
                    scope: outputScope,
                    text: `${banner}${text}`,
                    redact: this.cfg.redact,
                  });
                  return { outputPath: written.path, outputBytes: written.bytes };
                } catch (err) {
                  const rawMsg = err instanceof Error ? err.message : String(err);
                  return { outputError: this.cfg.redact ? redact(rawMsg).text : rawMsg };
                }
              };
              const joinTurns = (turns: string[]): string =>
                turns
                  .map((t, i) =>
                    i === 0
                      ? t
                      : `--- turn ${i + 1}, after the orchestrator's steering ---\n\n${t}`,
                  )
                  .join("\n\n");
              let result: Delegation;
              try {
                result = await this.attemptWithInventoryRefresh(managedReq, {
                  prompt: folded.prompt,
                  route,
                  runId: ctx.runId,
                  onSessionId,
                  readOnlyPlan: plan,
                  readOnlyEnforced: Boolean(readOnly?.enforced),
                  before: beforeSnap,
                  fingerprint: fingerprintTree,
                  writeConfinement: writeConfinementSpec,
                  onChildSpawn: onTurnSpawn,
                  onScrubbedOutput,
                });
              } catch (err) {
                // A run that never started neither moved the tree nor wrote: other
                // processes' edits during the wait are not this call's.
                const neverStarted =
                  (err as { finishedReason?: string }).finishedReason === "not_started";
                if (neverStarted || !childSpawned || ctx.signal.aborted) {
                  folded.rollback(
                    ctx.signal.aborted ? "the run was cancelled" : "the run failed before starting",
                  );
                }
                if (
                  !neverStarted &&
                  plan &&
                  err instanceof Error &&
                  treeChanged(beforeSnap, await fingerprintTree())
                ) {
                  err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
                }
                const seatbeltDenials = !neverStarted ? await collectSeatbeltDenials() : undefined;
                if (collectWriteSummary && !neverStarted) {
                  const writeSummary = await collectWriteSummary();
                  if (writeSummary) {
                    if (seatbeltDenials?.length) writeSummary.seatbeltDenials = seatbeltDenials;
                    if (err instanceof Error) Object.assign(err, { writeSummary });
                  }
                }
                if (seatbeltDenials?.length && err instanceof Error) {
                  Object.assign(err, { seatbeltDenials });
                }
                // Keep whatever the run produced: the streamed text, else the
                // error's own (already clipped and scrubbed) partial output.
                const errPartial = (err as { partialOutput?: unknown }).partialOutput;
                const partial =
                  pendingScrubbed ||
                  lastStreamedText ||
                  (typeof errPartial === "string" ? errPartial : "");
                if (outputTarget && !neverStarted && partial && err instanceof Error) {
                  const reason = ctx.signal.aborted
                    ? "cancelled"
                    : ((err as { finishedReason?: string }).finishedReason ?? "failed");
                  Object.assign(err, writeOutputFile(partial, reason));
                }
                throw err;
              }
              if (outputTarget) {
                acceptedTurns.push(
                  pendingScrubbed ||
                    (result.timedOut && lastStreamedText ? lastStreamedText : result.output),
                );
              }
              // Steers sent while the turn ran: further turns of the same conversation,
              // still under this slot, lock and tracking. Like follow_up, a steer turn
              // names no model: the conversation keeps its own.
              const { model: _model, effort: _effort, ...steerBase } = managedReq;
              result = await continueWithSteers({
                runId: ctx.runId,
                box: this.steers,
                first: result,
                signal: ctx.signal,
                ...(maxTokens !== undefined ? { maxTokens } : {}),
                ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
                maxOutputChars: this.cfg.maxOutputChars,
                secondsLeft: () =>
                  req.timeoutSec - ((this.deps.now?.() ?? Date.now()) - turnStartedAt) / 1000,
                onSteering: (log) => ctx.onSteering(log),
                onTurnMerged: outputTarget
                  ? (_turn, next) => {
                      acceptedTurns.push(
                        pendingScrubbed ||
                          (next.timedOut && lastStreamedText ? lastStreamedText : next.output),
                      );
                    }
                  : undefined,
                runTurn: (steerText, sessionId, budget) => {
                  pendingScrubbed = "";
                  lastStreamedText = "";
                  priorUsage = budget.spent;
                  priorSteps += lastTurnSteps;
                  lastTurnSteps = 0;
                  return this.attemptWithInventoryRefresh(
                    {
                      ...steerBase,
                      conversationId: sessionId,
                      timeoutSec: budget.timeoutSec,
                      ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
                      ...(budget.maxCacheReadTokens !== undefined
                        ? { maxCacheReadTokens: budget.maxCacheReadTokens }
                        : {}),
                    },
                    {
                      prompt: steerText,
                      route: { candidates: [{}] },
                      runId: ctx.runId,
                      // Only the run's own conversation may name the run's session.
                      onSessionId: (id) => {
                        if (id === sessionId) onSessionId(id);
                      },
                      readOnlyPlan: plan,
                      readOnlyEnforced: Boolean(readOnly?.enforced),
                      before: beforeSnap,
                      fingerprint: fingerprintTree,
                      writeConfinement: writeConfinementSpec,
                      onChildSpawn: ctx.onChildSpawn,
                      onScrubbedOutput,
                    },
                  );
                },
              });
              const durationMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - turnStartedAt);
              const [wrote, writeSummary, seatbeltDenials] = await Promise.all([
                plan
                  ? fingerprintTree().then((after) => treeChanged(beforeSnap, after))
                  : undefined,
                plan ? undefined : collectWriteSummary?.(),
                collectSeatbeltDenials(),
              ]);
              if (writeSummary && seatbeltDenials?.length) {
                writeSummary.seatbeltDenials = seatbeltDenials;
              }
              let outputFileMeta: OutputFileMeta = {};
              if (outputTarget && outputScope) {
                const fullOutput =
                  acceptedTurns.length > 1
                    ? joinTurns(acceptedTurns)
                    : (acceptedTurns[0] ?? result.output);
                outputFileMeta = writeOutputFile(
                  fullOutput,
                  result.timedOut ? (result.finishedReason ?? "timed out") : undefined,
                );
              }
              return {
                ...result,
                runId: ctx.runId,
                durationMs,
                ...(loadedPrompt
                  ? { promptFile: loadedPrompt.path, promptSha256: loadedPrompt.sha256 }
                  : {}),
                ...outputFileMeta,
                ...(plan && readOnly ? { readOnly } : {}),
                ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
                ...(writeSummary ? { writeSummary } : {}),
                ...(seatbeltDenials?.length ? { seatbeltDenials } : {}),
                ...(briefPrecedence ? { briefPrecedence: true } : {}),
                ...(plan && wrote !== undefined ? { wroteInReadOnlyMode: wrote } : {}),
              };
            },
            {
              lane,
              priority,
              signal: ctx.signal,
              id: ctx.runId,
              ...(writeLockKeys.keys?.length ? { writeLockKeys: writeLockKeys.keys } : {}),
              ...(refuseOnWriteConflict ? { refuseOnWriteConflict: true } : {}),
              ...(queueWaitSec !== undefined ? { queueWaitTimeoutMs: queueWaitSec * 1000 } : {}),
            },
          );
          this.steers.close(ctx.runId, "the run finished");
          if (!parent) {
            this.liveRuns.finish(ctx.runId, {
              ...completedFromDelegation(req.tool.name, mode, finished),
              startedAt,
            });
          }
          return finished;
        } catch (err) {
          const dropped = this.steers.close(
            ctx.runId,
            ctx.signal.aborted ? "the run was cancelled" : "the run failed before its turn ended",
          );
          if (dropped) {
            ctx.onSteering(dropped);
            if (err instanceof Error) Object.assign(err, { steering: dropped });
          }
          if (!parent) {
            this.liveRuns.finish(ctx.runId, {
              ...completedFromError(req.tool.name, mode, err, {
                model: initialModel,
                effort: initialEffort,
                readOnly,
              }),
              startedAt,
            });
          }
          throw err;
        }
      },
    );

    return awaitDispatchHandle({
      handle,
      runs: this.runs,
      admission: this.admission,
      signal: req.signal,
      opts,
      abortHandleOnSignal: true,
    });
  }

  async run(rawReq: DelegationRequest): Promise<Delegation> {
    const outcome = await this.dispatch(rawReq);
    if (outcome.kind === "completed") return outcome.delegation;
    throw new Error(`Unexpected non-blocking outcome (${outcome.kind}) from run().`);
  }

  private routeFor(req: DelegationRequest, pref: ModelPreference | null): Promise<Route> {
    return resolveRoute(
      {
        toolName: req.tool.name,
        conversationId: req.conversationId,
        model: req.model,
        effort: req.effort,
        chain: req.tool.chain,
        ...(req.excludeModelFamilies?.length ? { excludeFamilies: req.excludeModelFamilies } : {}),
      },
      pref,
      this.cfg,
      this.models,
    );
  }

  effectiveRoutes(): Promise<{ tool: string; models: string[]; error?: string }[]> {
    return computeEffectiveRoutes(this.cfg, this.models, this.prefs.load());
  }

  private attemptHost(): AttemptHost {
    return {
      cfg: this.cfg,
      caps: this.caps,
      deps: this.deps,
      models: this.models,
      ledger: this.ledger,
      warm: this.warm,
      live: this.live,
      liveRuns: this.liveRuns,
      inventory: this.inventory,
      upstream: this.upstream,
      childEnv: () => this.childEnv(),
      lookupConversationModel: (id) => this.lookupConversationModel(id),
      rememberConversationModel: (id, m) => this.rememberConversationModel(id, m),
    };
  }

  private attemptWithInventoryRefresh(
    req: DelegationRequest,
    input: Omit<AttemptInput, "req">,
  ): Promise<Delegation> {
    return executeAttemptWithRefresh(this.attemptHost(), { ...input, req });
  }

  async runMany(
    req: DelegationRequest,
    legs: FanoutLeg[],
    opts: { modelsChosen?: boolean; background?: boolean; waitSec?: number } = {},
  ) {
    const chosen = req.model !== undefined || opts.modelsChosen === true;
    if (this.cfg.askModel && !this.prefs.load() && !chosen && !req.conversationId) {
      throw new ModelNotChosenError(await this.defaultChoice(), await this.models.available());
    }
    return executeFanout({
      req,
      legs,
      models: this.models,
      liveRuns: this.liveRuns,
      runs: this.runs,
      now: () => this.deps.now?.() ?? Date.now(),
      assertNotDraining: () => {
        if (this.drainingSince !== undefined) throw drainingError(this.drainState());
      },
      dispatchLeg: (legReq) => this.dispatch(legReq, { background: true }),
      maxOutputChars: this.cfg.maxOutputChars,
      redact: this.cfg.redact,
      background: opts.background,
      waitSec: opts.waitSec,
    });
  }
}
