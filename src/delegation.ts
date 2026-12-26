import { CapabilityReprober, type Capabilities } from "./capabilities.js";
import { FileCheckpointStore, MemoryCheckpointStore, type CheckpointStore } from "./checkpoint.js";
import { Admission, WriteConflictError, type QueueBlocker } from "./concurrency.js";
import { delegationDepth, type Config } from "./config.js";
import { resolveWriteLockKeys } from "./write-lock.js";
import { PreAdmissionGates } from "./admission-gates.js";
import { combineSnapshots, snapshotTree } from "./worktree.js";
import { InvalidRequestError, type FailureKind } from "./failure.js";
import { withGitEnv } from "./git-safe.js";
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
import { executeManagedRun, type ManagedRunHost } from "./delegation-execution.js";
import { QuotaInventory } from "./delegation-quota.js";
import { CooldownRegistry } from "./quota.js";
import { resolveDefaultChoice, resolveRoute, type FanoutLeg, type Route } from "./routing.js";
import { executeFanout } from "./delegation-fanout.js";
import type { AgyProcess } from "./runner.js";
import { assertJsonSchemaIsSendable } from "./runner-args.js";
import { RunEventHub } from "./run-events.js";
import { RunManager, type CancelResult } from "./run-manager.js";
import {
  resumeBulkRuns,
  resumeSingleRun,
  type BulkResumeRequest,
  type BulkResumeResult,
  type ResumeSingleRequest,
} from "./run-resume.js";
import { MemoryRunStore, type RunRecord, type RunStore } from "./run-store.js";
import { UsageLedger } from "./usage.js";
import { WarmSessions } from "./warm.js";
import {
  SteerBox,
  steerRecord,
  steerRecords,
  type SteerBroadcastResult,
  type SteerMode,
  type SteerOutcome,
} from "./steering.js";
import { LiveRunTracker, type CompletedRunRecord, type LiveRunSnapshot } from "./live-runs.js";
import {
  assertDelegationAllowed,
  assertDepthAllowed,
  awaitDispatchHandle,
  buildDelegatorStatus,
  buildUpdatedPreference,
  computeEffectiveRoutes,
  normalizeDelegationRequest,
  prepareDispatchPlan,
  rememberSessionModel,
  type DispatchOutcome,
  type SetPreferenceOptions,
} from "./delegation-policy.js";
import {
  drainingError,
  ModelNotChosenError,
  type ClientSession,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
  type DrainState,
} from "./delegation-types.js";
import { dirsForRequest } from "./read-only-policy.js";
import { UpstreamBreaker } from "./upstream-breaker.js";

export type DelegatorStatus = ReturnType<Delegator["status"]>;
interface DispatchOptions {
  background?: boolean;
  waitSec?: number;
  keepAliveOnDisconnect?: () => boolean;
  onDispatched?: (runId: string) => void;
}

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
  private readonly checkpoints: CheckpointStore;
  private readonly depth: number;
  private readonly live = new Set<AgyProcess>();
  private readonly conversationModels = new Map<string, string>();
  private readonly inventory: QuotaInventory;
  private readonly upstream: UpstreamBreaker;
  private readonly steers: SteerBox;
  private readonly preGates: PreAdmissionGates;
  private readonly reprober: CapabilityReprober;
  private readonly claimingResumes = new Set<string>();
  /** Drain of the bridge itself: a direct server's only session, or a daemon that is stopping. */
  private readonly bridgeDrain: ClientSession = {};
  private drainLocked = false;
  readonly liveRuns: LiveRunTracker;
  readonly runEvents: RunEventHub;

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
    this.runEvents = new RunEventHub(cfg.redact, deps.now);
    this.ledger = new UsageLedger(cfg.budgetTokens, (spent, limit, runId) => {
      this.runEvents.checkSessionBudget(spent, limit, runId);
    });
    this.warm = new WarmSessions(cfg, caps, { ...deps, env: this.childEnv() });
    this.prefs = deps.preferences ?? new MemoryPreferenceStore();
    const store: RunStore = deps.runStore ?? new MemoryRunStore();
    this.runs = new RunManager(
      store,
      cfg.redact,
      deps.now,
      500,
      cfg.maxOutputChars,
      this.runEvents,
    );
    const cpDir = store.checkpointDir?.();
    this.checkpoints =
      deps.checkpointStore ??
      (cpDir ? new FileCheckpointStore(cpDir) : new MemoryCheckpointStore());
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
    this.preGates = new PreAdmissionGates(deps.readLoadAvg, deps.gatePollMs, deps.now);
    this.reprober = new CapabilityReprober({
      reprobe: deps.reprobeCapabilities,
      now: deps.now,
      onUpdate: (next, improved) => {
        this.caps = next;
        this.warm.updateCapabilities(next);
        this.inventory.updateCapabilities(next);
        if (improved) this.models.invalidate();
      },
    });
  }

  /** Everything the `agy_status` tool reports, including live running/queued details. */
  status(opts: { includeRecent?: boolean; client?: ClientSession } = {}) {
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
      drain: this.drainState(opts.client),
      preGateBlocker: (id) => this.preGates.blockerFor(id),
      preGateWaiting: this.preGates.waitingCount,
    });
  }

  /** Re-probes agy capabilities when currently degraded/notInstalled (bounded cooldown, coalesced). */
  maybeReprobeCapabilities(force = false): Promise<boolean> {
    return this.reprober.maybeReprobe(this.caps, force);
  }

  private decorateRunRecord(record: RunRecord) {
    const queueBlocker =
      record.state === "queued"
        ? (this.preGates.blockerFor(record.runId) ?? this.admission.queueBlocker(record.runId))
        : undefined;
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

  peekRun(runId: string): RunRecord | null {
    return this.runs.get(runId);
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

  cancelRun(opts: {
    runId?: string;
    allQueued?: boolean;
    all?: boolean;
    pause?: boolean;
    client?: ClientSession;
  }): Promise<CancelResult> {
    return this.runs.cancel(opts);
  }

  /** Resumes one paused, interrupted, timed-out, or failed run from its checkpoint (`AG-22`). */
  resumeRun(req: ResumeSingleRequest): Promise<DispatchOutcome> {
    assertDepthAllowed(this.effectiveDepth(req.depthOverride), this.cfg.maxDelegationDepth);
    return withGitEnv(req.client?.env, () => resumeSingleRun(this.resumeHost(), req));
  }

  /** Bulk-recovers paused/interrupted runs into the admission queue (`AG-22`). */
  resumeRuns(req: BulkResumeRequest): Promise<BulkResumeResult> {
    assertDepthAllowed(this.effectiveDepth(req.depthOverride), this.cfg.maxDelegationDepth);
    return withGitEnv(req.client?.env, () => resumeBulkRuns(this.resumeHost(), req));
  }

  /** Checks `AGY_ASK_MODEL` before bulk checkpoint dispatch so capable clients see the model form once. */
  async ensureModelSelected(explicitModel?: string): Promise<void> {
    if (this.cfg.askModel && !this.prefs.load() && !explicitModel) {
      const available = await this.models.available();
      throw new ModelNotChosenError(await this.defaultChoice(available), available);
    }
  }

  private resumeHost() {
    return {
      cfg: this.cfg,
      runs: this.runs,
      checkpoints: this.checkpoints,
      cooldowns: this.cooldowns,
      allowLeadingDash: () => this.caps.has("--print"),
      now: () => this.deps.now?.() ?? Date.now(),
      tryClaimResume: (priorRunId: string) => {
        if (this.claimingResumes.has(priorRunId)) return false;
        this.claimingResumes.add(priorRunId);
        return true;
      },
      releaseResumeClaim: (priorRunId: string) => {
        this.claimingResumes.delete(priorRunId);
      },
      dispatch: (
        req: DelegationRequest,
        opts?: {
          background?: boolean;
          waitSec?: number;
          keepAliveOnDisconnect?: () => boolean;
          onDispatched?: (runId: string) => void;
        },
      ) => this.dispatch(req, opts),
    };
  }

  /**
   * Enters (`true`) or exits (`false`) drain mode for graceful upgrades (`AG-21`).
   * With a `client`, only that session's new runs are refused.
   */
  setDraining(enabled: boolean, opts?: { lock?: boolean; client?: ClientSession }): DrainState {
    const scope: ClientSession = opts?.client ?? this.bridgeDrain;
    if (enabled) {
      scope.drainingSince ??= this.deps.now?.() ?? Date.now();
      if (opts?.lock) this.drainLocked = true;
    } else if (this.drainLocked) {
      throw new InvalidRequestError(
        "Drain mode was initiated by daemon shutdown and cannot be cleared via cancel_run.",
      );
    } else {
      delete scope.drainingSince;
    }
    return this.drainState(opts?.client);
  }

  /**
   * Current drain-mode status. The counts are those of the whole bridge, also for
   * one session's drain: an update restarts the bridge for every session.
   */
  drainState(client?: ClientSession): DrainState {
    const active = this.runs.active();
    const inFlight = Math.max(this.admission.inFlight, active.running.length);
    const queued = Math.max(
      this.admission.queued + this.preGates.waitingCount,
      active.queued.length,
    );
    const since = this.bridgeDrain.drainingSince ?? client?.drainingSince;
    const draining = since !== undefined;
    const sessionOnly = draining && this.bridgeDrain.drainingSince === undefined;
    return {
      draining,
      ...(sessionOnly ? { sessionOnly } : {}),
      ...(since !== undefined ? { since } : {}),
      inFlight,
      queued,
      safeToUpdate:
        draining && inFlight === 0 && queued === 0 && !(sessionOnly && client?.othersAccept?.()),
    };
  }

  private assertNotDraining(client: ClientSession | undefined): void {
    const state = this.drainState(client);
    if (state.draining) throw drainingError(state);
  }

  /**
   * Queues a message for a queued or running run (or replaces a queued run's prompt
   * in place when `mode === "replace"`).
   */
  steerRun(
    runId: string,
    message: string,
    mode: SteerMode = "append",
    depthOverride?: number,
  ): SteerOutcome & { record: RunRecord } {
    assertDepthAllowed(this.effectiveDepth(depthOverride), this.cfg.maxDelegationDepth);
    return steerRecord(this.steers, this.runs, runId, message, {
      mode,
      allowLeadingDash: this.caps.has("--print"),
    });
  }

  /** Broadcasts a steering message to named `runIds` or every active run of `client`. */
  steerRuns(
    targets: { runIds?: readonly string[]; allActive?: boolean; client?: ClientSession },
    message: string,
    mode: SteerMode = "append",
    depthOverride?: number,
  ): SteerBroadcastResult {
    assertDepthAllowed(this.effectiveDepth(depthOverride), this.cfg.maxDelegationDepth);
    const steerable = targets.allActive
      ? this.runs
          .list({ state: "active", limit: Number.MAX_SAFE_INTEGER })
          .filter((r) => this.steers.has(r.runId) && !r.fanoutParent && !r.fanout)
          .map((r) => r.runId)
      : (targets.runIds ?? []);
    const { client } = targets;
    const ids =
      targets.allActive && client
        ? steerable.filter((id) => this.runs.liveHandle(id)?.client === client)
        : steerable;
    const otherSessions = steerable.length - ids.length;
    return {
      ...steerRecords(this.steers, this.runs, ids, message, {
        mode,
        allowLeadingDash: this.caps.has("--print"),
      }),
      ...(otherSessions ? { otherSessions } : {}),
    };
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

  defaultChoice(preloaded?: ModelInfo[] | null): Promise<ModelPreference | null> {
    return resolveDefaultChoice(this.cfg, this.models, preloaded);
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

  private effectiveDepth(override?: number): number {
    return Math.max(this.depth, override ?? 0);
  }

  private childEnv(depthOverride?: number): Record<string, string> {
    return { AGY_DELEGATION_DEPTH: String(this.effectiveDepth(depthOverride) + 1) };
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
  dispatch(rawReq: DelegationRequest, opts: DispatchOptions = {}): Promise<DispatchOutcome> {
    return withGitEnv(rawReq.client?.env, () => this.dispatchInSession(rawReq, opts));
  }

  private async dispatchInSession(
    rawReq: DelegationRequest,
    opts: DispatchOptions,
  ): Promise<DispatchOutcome> {
    const req = normalizeDelegationRequest(rawReq);
    assertJsonSchemaIsSendable(req.jsonSchema);
    await this.maybeReprobeCapabilities();
    assertDelegationAllowed(req, this.cfg, this.effectiveDepth(req.depthOverride), this.ledger);

    const prepared = prepareDispatchPlan(req, this.cfg, this.caps, this.deps.confinement);
    const {
      plan,
      roots,
      briefPrecedence,
      loadedPrompt,
      writePlan,
      lane,
      priority,
      maxTokens,
      maxCacheReadTokens,
      fingerprint,
      legacyFingerprint,
    } = prepared;
    const depsList = this.preGates.validateDependencies(req.after, this.runs);

    const pref = this.prefs.load();
    if (this.cfg.askModel && !pref && !req.model && !req.conversationId) {
      const available = await this.models.available();
      throw new ModelNotChosenError(await this.defaultChoice(available), available);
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
      legacyFingerprint,
      lane,
      allowDuplicate: req.allowDuplicate,
    });
    if (dup?.kind === "reuse-saved") {
      return { kind: "saved", record: dup.record, deduplicated: true };
    }
    if (dup?.kind === "reuse-live") {
      opts.onDispatched?.(dup.handle.runId);
      return awaitDispatchHandle({
        handle: dup.handle,
        runs: this.runs,
        admission: this.admission,
        preGateBlocker: (id) => this.preGates.blockerFor(id),
        preGateWaiting: () => this.preGates.waitingCount,
        signal: req.signal,
        opts,
        deduplicated: true,
        abortHandleOnSignal: false,
      });
    }
    const attempt = dup?.kind === "next-attempt" ? dup.attempt : req.idempotencyKey ? 1 : undefined;
    const priorAttemptRunId = dup?.kind === "next-attempt" ? dup.priorRunId : undefined;
    if (!parent) this.assertNotDraining(req.client);

    // Refuse before a run exists when no pending `after` dependency is waiting first (`S5`).
    const refuseOnWriteConflict = !plan && req.onWriteConflict === "refuse";
    const waitingOnDeps =
      depsList.length > 0 && this.preGates.needsDependencyWait(depsList, this.runs);
    if (refuseOnWriteConflict && !waitingOnDeps && writeLockKeys.keys?.length) {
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
        requestedSessionId: req.conversationId,
        requestedModel: req.model,
        idempotencyKey: req.idempotencyKey,
        ...(attempt !== undefined ? { attempt } : {}),
        ...(priorAttemptRunId ? { priorAttemptRunId } : {}),
        fingerprint,
        timeoutSec: req.timeoutSec,
        ...(depsList.length ? { after: depsList } : {}),
        maxTokens,
        ...(maxCacheReadTokens !== undefined ? { maxCacheReadTokens } : {}),
        writableDirs: req.writableDirs,
        briefPrecedence,
        ...(loadedPrompt
          ? { promptFile: loadedPrompt.path, promptSha256: loadedPrompt.sha256 }
          : {}),
        ...(req.title ? { title: req.title } : {}),
        ...(req.resumedFromRunId ? { resumedFromRunId: req.resumedFromRunId } : {}),
        ...(req.client ? { client: req.client } : {}),
      },
      (ctx) =>
        executeManagedRun(
          this.managedRunHost(),
          {
            req,
            prepared,
            depsList,
            route,
            writeLockKeys,
            refuseOnWriteConflict,
            fingerprintTree,
            startedAt,
            initialModel,
            initialEffort,
          },
          ctx,
        ),
    );
    opts.onDispatched?.(handle.runId);

    return awaitDispatchHandle({
      handle,
      runs: this.runs,
      admission: this.admission,
      preGateBlocker: (id) => this.preGates.blockerFor(id),
      preGateWaiting: () => this.preGates.waitingCount,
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

  effectiveRoutes(
    preloaded?: ModelInfo[] | null,
  ): Promise<{ tool: string; models: string[]; error?: string }[]> {
    return computeEffectiveRoutes(this.cfg, this.models, this.prefs.load(), preloaded);
  }

  private managedRunHost(): ManagedRunHost {
    return {
      cfg: this.cfg,
      deps: this.deps,
      admission: this.admission,
      ledger: this.ledger,
      runs: this.runs,
      checkpoints: this.checkpoints,
      runEvents: this.runEvents,
      liveRuns: this.liveRuns,
      steers: this.steers,
      preGates: this.preGates,
      caps: () => this.caps,
      attemptWithInventoryRefresh: (req, input) => this.attemptWithInventoryRefresh(req, input),
    };
  }

  private attemptHost(depthOverride?: number): AttemptHost {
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
      childEnv: () => this.childEnv(depthOverride),
      lookupConversationModel: (id) => this.lookupConversationModel(id),
      rememberConversationModel: (id, m) => this.rememberConversationModel(id, m),
    };
  }

  private attemptWithInventoryRefresh(
    req: DelegationRequest,
    input: Omit<AttemptInput, "req">,
  ): Promise<Delegation> {
    return executeAttemptWithRefresh(this.attemptHost(req.depthOverride), { ...input, req });
  }

  async runMany(
    req: DelegationRequest,
    legs: FanoutLeg[],
    opts: {
      modelsChosen?: boolean;
      background?: boolean;
      waitSec?: number;
      keepAliveOnDisconnect?: () => boolean;
    } = {},
  ) {
    assertDepthAllowed(this.effectiveDepth(req.depthOverride), this.cfg.maxDelegationDepth);
    const chosen = req.model !== undefined || opts.modelsChosen === true;
    if (this.cfg.askModel && !this.prefs.load() && !chosen && !req.conversationId) {
      const available = await this.models.available();
      throw new ModelNotChosenError(await this.defaultChoice(available), available);
    }
    return executeFanout({
      req,
      legs,
      models: this.models,
      liveRuns: this.liveRuns,
      runs: this.runs,
      now: () => this.deps.now?.() ?? Date.now(),
      assertNotDraining: () => this.assertNotDraining(req.client),
      dispatchLeg: (legReq) => this.dispatch(legReq, { background: true }),
      maxOutputChars: this.cfg.maxOutputChars,
      redact: this.cfg.redact,
      background: opts.background,
      waitSec: opts.waitSec,
      keepAliveOnDisconnect: opts.keepAliveOnDisconnect,
    });
  }
}
