import type { Capabilities } from "./capabilities.js";
import { AbortError, Admission, type Lane, type Priority } from "./concurrency.js";
import { delegationDepth, type Config } from "./config.js";
import { assertWithinRoots } from "./egress.js";
import { resolveWriteLockKeys } from "./write-lock.js";
import { writableDirCoversRoot, type WriteConfinementSpec } from "./confine.js";
import { combineSnapshots, snapshotTree, treeChanged, type TreeSnapshot } from "./worktree.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { AgyFailure, InvalidRequestError, markNotStarted } from "./failure.js";
import type { Effort, ModelInfo, ModelRegistry } from "./models.js";
import {
  MemoryPreferenceStore,
  type ModelPreference,
  type PreferenceStore,
} from "./preferences.js";
import type { AccountQuota } from "./account-quota.js";
import { QuotaInventory } from "./delegation-quota.js";
import { CooldownRegistry, formatDuration, QuotaError } from "./quota.js";
import { resolveDefaultChoice, resolveRoute, type FanoutLeg, type Route } from "./routing.js";
import { executeFanout, wrapTrackedProgress } from "./delegation-fanout.js";
import { runAgy, type AgyProcess } from "./runner.js";
import {
  applyBriefPrecedence,
  assertJsonSchemaIsSendable,
  assertPromptIsSendable,
  schemaFilePath,
} from "./runner-args.js";
import { computeRunFingerprint, RunManager, type CancelResult } from "./run-manager.js";
import { isTerminalState, MemoryRunStore, type RunRecord } from "./run-store.js";
import { modeFor, TOOLS } from "./tools.js";
import { UsageLedger } from "./usage.js";
import { WarmSessions } from "./warm.js";
import { runWarmAttempt } from "./delegation-warm.js";
import { continueWithSteers, SteerBox, type SteerOutcome } from "./steering.js";
import {
  completedFromDelegation,
  completedFromError,
  LiveRunTracker,
  type CompletedRunRecord,
  type LiveRunSnapshot,
} from "./live-runs.js";
import {
  awaitDispatchHandle,
  buildDelegatorStatus,
  buildUpdatedPreference,
  confineTargetsFor,
  dirsForRequest,
  finishDelegation,
  normalizeDelegationRequest,
  readOnlyStateFor,
  startWriteTracking,
  writeConfinementPlanFor,
  type DispatchOutcome,
  type SetPreferenceOptions,
} from "./delegation-policy.js";
import {
  canSafelyRepeat,
  continuationOf,
  DelegationDepthError,
  ModelNotChosenError,
  NotRepeatedError,
  treeMovedWarning,
  waitRetryBackoff,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
} from "./delegation-types.js";
import { UpstreamBreaker } from "./upstream-breaker.js";

const DEFAULT_RETRY_DELAY_MS = 500;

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
  readonly liveRuns: LiveRunTracker;

  constructor(
    private readonly cfg: Config,
    private readonly models: ModelRegistry,
    private readonly caps: Capabilities,
    private readonly deps: DelegationDeps = {},
    env: Record<string, string | undefined> = process.env,
  ) {
    this.depth = delegationDepth(env);
    this.cooldowns = deps.cooldowns ?? new CooldownRegistry();
    const defaultWriteCap = cfg.maxConcurrency >= 2 ? cfg.maxConcurrency - 1 : 1;
    this.admission = new Admission(cfg.maxConcurrency, {
      maxWriteConcurrency: cfg.maxWriteConcurrency ?? defaultWriteCap,
      ...(cfg.maxQueueDepth !== undefined ? { maxQueueDepth: cfg.maxQueueDepth } : {}),
    });
    this.ledger = new UsageLedger(cfg.budgetTokens);
    this.warm = new WarmSessions(cfg, caps, { ...deps, env: this.childEnv() });
    this.prefs = deps.preferences ?? new MemoryPreferenceStore();
    this.runs = new RunManager(deps.runStore ?? new MemoryRunStore(), cfg.redact, deps.now);
    this.liveRuns = new LiveRunTracker(cfg.redact, deps.now);
    this.inventory = new QuotaInventory(cfg, caps, models, this.cooldowns, deps);
    this.upstream = new UpstreamBreaker(deps.upstreamStore, {
      maxWaitMs: cfg.upstreamWaitSec * 1000,
      ...(deps.timing?.upstreamHoldMs !== undefined
        ? { baseHoldMs: deps.timing.upstreamHoldMs }
        : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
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
    });
  }

  getRun(
    runId: string,
    opts?: { waitSec?: number; signal?: AbortSignal },
  ): Promise<{ done: boolean; record: RunRecord; queuePosition?: number }> {
    return this.runs.waitFor(runId, opts?.waitSec ?? 0, opts?.signal).then((res) => ({
      ...res,
      ...(res.record.state === "queued"
        ? { queuePosition: this.admission.queuePosition(runId) }
        : {}),
    }));
  }

  listRuns(opts?: { state?: string; limit?: number; cwd?: string }): RunRecord[] {
    return this.runs.list(opts);
  }

  cancelRun(opts: { runId?: string; allQueued?: boolean; all?: boolean }): Promise<CancelResult> {
    return this.runs.cancel(opts);
  }

  /**
   * Queues a message for a queued or running run. It reaches agy when the run's
   * current turn ends, as a further turn of the same conversation in the same run.
   */
  steerRun(runId: string, message: string): SteerOutcome & { record: RunRecord } {
    // A delegated agy reaches this server's tools too: the depth that stops it
    // from delegating also stops it from steering.
    if (this.depth >= this.cfg.maxDelegationDepth) {
      throw new DelegationDepthError(this.depth, this.cfg.maxDelegationDepth);
    }
    const record = this.runs.get(runId);
    if (!record) throw new InvalidRequestError(`Unknown run_id "${runId}".`);
    if (record.fanoutParent || record.fanout) {
      const legs = (record.fanout?.legs ?? []).flatMap((l) => (l.runId ? [l.runId] : []));
      return {
        accepted: false,
        reason:
          "a delegate_many parent has no conversation of its own; steer one of its legs" +
          (legs.length ? `: ${legs.join(", ")}` : " once they start"),
        record,
      };
    }
    if (!isTerminalState(record.state) && !this.steers.has(runId)) {
      return {
        accepted: false,
        reason:
          `this server process does not run it (it belongs to process ${record.pid}, or to ` +
          "one that has since stopped); steer it from the session that started it",
        record,
      };
    }
    const outcome = this.steers.submit(runId, message);
    const log = this.steers.log(runId);
    if (outcome.accepted && log) this.runs.noteSteering(runId, log);
    return { ...outcome, record: this.runs.get(runId) ?? record };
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
      throw new Error(
        "set_model could not verify the model: `agy models` failed, so nothing was saved. " +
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
    if (!conversationId || !model) return;
    if (this.conversationModels.size >= 500 && !this.conversationModels.has(conversationId)) {
      const oldest = this.conversationModels.keys().next().value;
      if (oldest !== undefined) this.conversationModels.delete(oldest);
    }
    this.conversationModels.set(conversationId, model);
  }

  private lookupConversationModel(conversationId: string | undefined): string | undefined {
    if (!conversationId) return undefined;
    return (
      this.conversationModels.get(conversationId) ?? this.runs.findModelBySession(conversationId)
    );
  }

  private assertMayDelegate(req: DelegationRequest): void {
    if (this.depth >= this.cfg.maxDelegationDepth) {
      throw new DelegationDepthError(this.depth, this.cfg.maxDelegationDepth);
    }
    this.ledger.assertWithinBudget();
    const schemaPath = schemaFilePath(req.jsonSchema, req.cwd);
    assertWithinRoots(
      [
        req.cwd,
        ...dirsForRequest(req),
        ...(req.writableDirs ?? []),
        ...(req.writePaths ?? []),
        ...req.tool.touchedPaths(req.args, req.cwd),
        ...(schemaPath ? [schemaPath] : []),
      ],
      this.cfg.allowedRoots,
      req.cwd,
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
    this.assertMayDelegate(req);

    const plan = modeFor(req.tool, req.write) === "plan";
    const roots = [req.cwd, ...dirsForRequest(req)];
    if (plan && req.writableDirs?.length && writableDirCoversRoot(req.writableDirs, roots)) {
      throw new InvalidRequestError(
        "A writable scratch directory cannot equal or enclose a read-only workspace root. " +
          "Place scratch_dir strictly inside the repo (e.g. .scratch) or outside the repo (e.g. /tmp/scratch).",
      );
    }

    const briefPrecedence = req.briefPrecedence ?? this.cfg.briefPrecedence;
    const rawPrompt = req.tool.buildPrompt(req.args, req.cwd);
    const prompt = briefPrecedence ? applyBriefPrecedence(rawPrompt) : rawPrompt;
    assertPromptIsSendable(prompt, { allowLeadingDash: this.caps.has("--print") });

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
    const readOnly = readOnlyStateFor(req, this.cfg, this.deps.confinement);
    if (
      readOnly &&
      !readOnly.enforced &&
      (this.cfg.readOnlyEnforcement === "require" || this.cfg.readOnlyEnforcement === "strict")
    ) {
      throw markNotStarted(
        new AgyFailure(
          "agy_error",
          `Refusing a read-only run that cannot be confined (${readOnly.reason}). ` +
            `AGY_READ_ONLY_ENFORCEMENT=${this.cfg.readOnlyEnforcement} forbids falling back to watching the tree.`,
        ),
      );
    }
    const writePlan = writeConfinementPlanFor(req, roots, this.cfg, this.deps.confinement);
    const mode = modeFor(req.tool, req.write);
    const parent = req.fanoutParent;
    const lane: Lane = plan ? "read" : "write";
    const priority: Priority = req.priority ?? (plan ? "high" : "normal");
    const maxTokens = req.maxTokens ?? this.cfg.maxTokensPerRun;
    const queueWaitSec = req.maxQueueWaitSec ?? this.cfg.maxQueueWaitSec;
    const fingerprint = computeRunFingerprint({
      tool: req.tool.name,
      cwd: req.cwd,
      lane,
      prompt: rawPrompt,
      conversationId: req.conversationId,
      writePaths: req.writePaths,
    });

    // Resolved before the run starts, so a queued write run is already parked in
    // admission when a background dispatch reads its queue position. A failure is
    // kept and thrown inside the run, where it is recorded like any other.
    const writeLockKeys: { keys?: string[]; error?: unknown } = plan
      ? {}
      : await resolveWriteLockKeys(
          // writable_dirs are workspaces too, even when no confinement plan names them.
          [...roots, ...(req.writableDirs ?? [])],
          req.writePaths,
          writePlan,
          this.cfg.writeLock,
        ).then(
          (keys) => ({ keys }),
          (error: unknown) => ({ error }),
        );

    const dup = this.runs.checkDuplicate({
      idempotencyKey: req.idempotencyKey,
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
        model: initialModel,
        effort: initialEffort,
        sessionId: req.conversationId,
        idempotencyKey: req.idempotencyKey,
        fingerprint,
        timeoutSec: req.timeoutSec,
        maxTokens,
        writableDirs: req.writableDirs,
        briefPrecedence,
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
          });
        }
        const liveRunId = parent ? parent.runId : ctx.runId;
        const trackedProgress = wrapTrackedProgress(req, this.liveRuns, liveRunId);
        const onSessionId = (id: string) => {
          ctx.onSessionId(id);
          if (!parent) this.liveRuns.update(ctx.runId, { conversationId: id });
        };
        if (writeLockKeys.error !== undefined) throw writeLockKeys.error;
        // Opened before the first await, so before anyone can learn the run id.
        this.steers.open(ctx.runId);
        try {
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
                    backup: req.backup ?? this.cfg.writeBackup,
                    scopeLabel: writePlan.label,
                    allowedPaths: writePlan.allowedPaths,
                    scopeOnly: writePlan.spec?.scope === "paths",
                    onSummary: (summary) => ctx.onWriteSummary(summary),
                  });
              const managedReq: DelegationRequest = {
                ...req,
                signal: ctx.signal,
                maxTokens,
                onProgress: (p) => {
                  ctx.onPartialText(p.text);
                  trackedProgress(p);
                },
              };
              let result: Delegation;
              try {
                result = await this.attemptWithInventoryRefresh(
                  managedReq,
                  prompt,
                  route,
                  ctx.runId,
                  onSessionId,
                  plan,
                  Boolean(readOnly?.enforced),
                  beforeSnap,
                  fingerprintTree,
                  writePlan.spec,
                );
              } catch (err) {
                // A run that never started neither moved the tree nor wrote: other
                // processes' edits during the wait are not this call's.
                const neverStarted =
                  (err as { finishedReason?: string }).finishedReason === "not_started";
                if (
                  !neverStarted &&
                  plan &&
                  err instanceof Error &&
                  treeChanged(beforeSnap, await fingerprintTree())
                ) {
                  err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
                }
                if (collectWriteSummary && !neverStarted) {
                  const writeSummary = await collectWriteSummary();
                  if (writeSummary && err instanceof Error) Object.assign(err, { writeSummary });
                }
                throw err;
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
                maxOutputChars: this.cfg.maxOutputChars,
                secondsLeft: () =>
                  req.timeoutSec - ((this.deps.now?.() ?? Date.now()) - turnStartedAt) / 1000,
                onSteering: (log) => ctx.onSteering(log),
                runTurn: (steerText, sessionId, budget) =>
                  this.attemptWithInventoryRefresh(
                    {
                      ...steerBase,
                      conversationId: sessionId,
                      timeoutSec: budget.timeoutSec,
                      ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
                    },
                    steerText,
                    { candidates: [{}] },
                    ctx.runId,
                    // Only the run's own conversation may name the run's session.
                    (id) => {
                      if (id === sessionId) onSessionId(id);
                    },
                    plan,
                    Boolean(readOnly?.enforced),
                    beforeSnap,
                    fingerprintTree,
                    writePlan.spec,
                  ),
              });
              const durationMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - startedAt);
              if (plan) {
                const wrote = treeChanged(beforeSnap, await fingerprintTree());
                return {
                  ...result,
                  runId: ctx.runId,
                  durationMs,
                  ...(readOnly ? { readOnly } : {}),
                  ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
                  ...(briefPrecedence ? { briefPrecedence: true } : {}),
                  ...(wrote !== undefined ? { wroteInReadOnlyMode: wrote } : {}),
                };
              }
              const writeSummary = await collectWriteSummary?.();
              return {
                ...result,
                runId: ctx.runId,
                durationMs,
                ...(req.writableDirs?.length ? { writableDirs: req.writableDirs } : {}),
                ...(writeSummary ? { writeSummary } : {}),
                ...(briefPrecedence ? { briefPrecedence: true } : {}),
              };
            },
            {
              lane,
              priority,
              signal: ctx.signal,
              id: ctx.runId,
              ...(writeLockKeys.keys?.length ? { writeLockKeys: writeLockKeys.keys } : {}),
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
          if (dropped) ctx.onSteering(dropped);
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

  async effectiveRoutes(): Promise<{ tool: string; models: string[]; error?: string }[]> {
    const preference = this.prefs.load();
    const rows: { tool: string; models: string[]; error?: string }[] = [];
    for (const tool of TOOLS) {
      if (!tool.chain) continue;
      try {
        const route = await this.routeFor({ tool, args: {}, cwd: "", timeoutSec: 0 }, preference);
        rows.push({
          tool: tool.name,
          models: route.candidates.map((c) => c.model ?? "agy default (unverified)"),
        });
      } catch (error) {
        rows.push({ tool: tool.name, models: [], error: (error as Error).message });
      }
    }
    return rows;
  }

  private finish(partial: Omit<Delegation, "redactions" | "truncatedFrom">): Delegation {
    return finishDelegation(this.cfg, partial);
  }

  private warmEligible(req: DelegationRequest): boolean {
    return (
      this.warm.enabled &&
      req.conversationId !== undefined &&
      !req.jsonSchema &&
      !req.model &&
      !req.effort &&
      !req.maxTokens &&
      modeFor(req.tool, req.write) === "plan"
    );
  }

  private async attemptWithInventoryRefresh(
    req: DelegationRequest,
    prompt: string,
    route: Route,
    runId: string,
    onSessionId: (id: string) => void,
    readOnlyPlan: boolean,
    readOnlyEnforced: boolean,
    before: TreeSnapshot,
    fingerprint: () => Promise<TreeSnapshot>,
    writeConfinement?: WriteConfinementSpec,
  ): Promise<Delegation> {
    try {
      return await this.attempt(
        req,
        prompt,
        route,
        runId,
        onSessionId,
        readOnlyPlan,
        readOnlyEnforced,
        before,
        fingerprint,
        writeConfinement,
      );
    } catch (err) {
      const cause = err instanceof NotRepeatedError ? err.cause : err;
      if (cause instanceof AgyFailure && cause.kind === "invalid_model") this.models.invalidate();
      throw err;
    }
  }

  private async attempt(
    req: DelegationRequest,
    prompt: string,
    route: Route,
    runId: string,
    onSessionId: (id: string) => void,
    readOnlyPlan: boolean,
    readOnlyEnforced: boolean,
    before: TreeSnapshot,
    fingerprint: () => Promise<TreeSnapshot>,
    writeConfinement?: WriteConfinementSpec,
  ): Promise<Delegation> {
    const attempts: string[] = [];
    const retryDelayMs = this.deps.timing?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

    if (this.warmEligible(req)) {
      const knownModel = this.lookupConversationModel(req.conversationId);
      if (!req.fanoutParent) {
        this.liveRuns.update(runId, { warm: true, ...(knownModel ? { model: knownModel } : {}) });
      }
      // A resident session reaches the same model service: it waits out an
      // outage like a cold run, and its outcome feeds the breaker.
      const lease = await this.upstream.admit(req.signal);
      let warmResult: Delegation | null;
      try {
        warmResult = await runWarmAttempt(req, prompt, {
          cfg: this.cfg,
          confinement: this.deps.confinement,
          warm: this.warm,
          ledger: this.ledger,
          knownModel,
          runId,
          attempts,
          onSessionId,
          finish: (partial) => this.finish(partial),
          recordQuotaCooldown: (m, r, msg) => this.inventory.recordQuotaCooldown(m, r, msg),
          recordFailedSpend: (m, e, id, t) => this.recordFailedSpend(m, e, id, t),
        });
      } catch (err) {
        this.upstream.recordOutcome(err instanceof NotRepeatedError ? err.cause : err);
        throw err;
      } finally {
        lease.release();
      }
      if (warmResult) {
        if (!warmResult.timedOut) this.upstream.recordHealthy();
        return warmResult;
      }
    }

    for (const [i, { model, effort }] of route.candidates.entries()) {
      const pinned = i === 0 && req.model !== undefined && req.modelOrigin !== "automatic";
      const cooling = model && !pinned ? await this.inventory.coolingFor(model) : undefined;
      if (cooling !== undefined) {
        attempts.push(`${model}: ${cooling}`);
        continue;
      }
      let retriedNetwork = false;
      while (true) {
        // Outside the try: a run the breaker refuses never started, so it is final.
        const lease = await this.upstream.admit(req.signal);
        try {
          if (!req.fanoutParent) {
            this.liveRuns.update(runId, {
              warm: false,
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
            });
          }
          const result = await this.runOnce(
            req,
            prompt,
            model,
            effort,
            attempts,
            route.note,
            runId,
            onSessionId,
            writeConfinement,
            () => this.upstream.recordHealthy(),
          );
          // A run cut off at its deadline says nothing about the upstream.
          if (!result.timedOut) this.upstream.recordHealthy();
          return result;
        } catch (err) {
          this.upstream.recordOutcome(err);
          // Free the probe slot now: the failure handling below awaits (fingerprint,
          // cooldown, backoff), and waiting runs should not sit behind it. The
          // finally's release is then a no-op.
          lease.release();
          const attributed = model ?? this.lookupConversationModel(req.conversationId);
          this.recordFailedSpend(attributed, err, runId, req.tool.name);
          const quota =
            err instanceof QuotaError || (err instanceof AgyFailure && err.policy.failover);
          const network = err instanceof AgyFailure && err.kind === "network";
          const invalidModel = err instanceof AgyFailure && err.kind === "invalid_model";
          if (!quota && !network && !invalidModel) throw err;

          const treeMoved = readOnlyPlan ? treeChanged(before, await fingerprint()) : false;
          const repeatable = canSafelyRepeat(err, readOnlyPlan, treeMoved, readOnlyEnforced);
          let budgetAllowsRetry = true;
          if (repeatable) {
            try {
              this.ledger.assertWithinBudget();
            } catch {
              budgetAllowsRetry = false;
            }
          }

          if (quota && attributed) {
            const reset = err instanceof QuotaError ? err.resetSeconds : undefined;
            await this.inventory.recordQuotaCooldown(attributed, reset, (err as Error).message);
            if (!repeatable) {
              throw new NotRepeatedError(err as Error, "failed over to the next model");
            }
            if (!budgetAllowsRetry) throw err;
            attempts.push(
              `${attributed}: quota exhausted${reset !== undefined ? ` (resets in ${formatDuration(reset)})` : ""}`,
            );
            if (route.candidates.length === 1) throw err;
            break;
          }
          if (network) {
            if (!repeatable) throw new NotRepeatedError(err, "retried");
            if (!budgetAllowsRetry || retriedNetwork) throw err;
            retriedNetwork = true;
            attempts.push(`${model ?? "default"}: transient network error; retried once`);
            await waitRetryBackoff(retryDelayMs, req.signal);
            continue;
          }
          if (invalidModel) {
            this.models.invalidate();
            if (!repeatable) throw new NotRepeatedError(err, "retried");
            if (!budgetAllowsRetry) throw err;
            if (i + 1 < route.candidates.length) {
              attempts.push(`${model ?? "default"}: model unavailable; fell back`);
              break;
            }
            throw err;
          }
          throw err;
        } finally {
          lease.release();
        }
      }
    }

    throw new Error(
      `All candidate models are quota-exhausted or cooling down:\n` +
        `${attempts.map((a) => `- ${a}`).join("\n")}\n` +
        `Retry after the quota resets, or pass an explicit \`model\`.`,
    );
  }

  private recordFailedSpend(
    model: string | undefined,
    err: unknown,
    runId?: string,
    tool?: string,
  ): void {
    const failure = err as
      | { usage?: AgyUsage; usageKnown?: boolean; finishedReason?: string; message?: string }
      | undefined;
    if (failure?.usage || failure?.usageKnown === false) {
      this.ledger.record(model, failure.usage ?? EMPTY_USAGE, failure.usageKnown !== false, {
        runId,
        tool,
        reason: failure.finishedReason ?? failure.message?.slice(0, 120) ?? "run failed mid-turn",
      });
    }
  }

  private async runOnce(
    req: DelegationRequest,
    prompt: string,
    model: string | undefined,
    effort: Effort | undefined,
    attempts: string[],
    note: string | undefined,
    runId: string,
    onSessionId: (id: string) => void,
    writeConfinement?: WriteConfinementSpec,
    onUpstreamAlive?: () => void,
  ): Promise<Delegation> {
    if (req.conversationId) await this.warm.invalidate(req.conversationId);
    this.ledger.assertWithinBudget();
    const dirs = [...new Set([...dirsForRequest(req), ...(req.writableDirs ?? [])])];
    const { confineTo, confineOpts } = confineTargetsFor(req, this.cfg, this.deps.confinement);
    const result = await runAgy(
      {
        prompt,
        cwd: req.cwd,
        ...(dirs.length ? { dirs } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        mode: modeFor(req.tool, req.write),
        ...(req.sandbox !== undefined ? { sandbox: req.sandbox } : {}),
        ...(req.slashCommands !== undefined ? { slashCommands: req.slashCommands } : {}),
        ...(req.agent ? { agent: req.agent } : {}),
        ...(req.project ? { project: req.project } : {}),
        ...(req.remoteAgent !== undefined ? { remoteAgent: req.remoteAgent } : {}),
        ...(req.jsonSchema ? { jsonSchema: req.jsonSchema } : {}),
        ...(req.conversationId ? { conversationId: req.conversationId } : {}),
        timeoutSec: req.timeoutSec,
        ...(req.maxTokens !== undefined ? { maxTokens: req.maxTokens } : {}),
        ...(req.signal ? { signal: req.signal } : {}),
        env: this.childEnv(),
        onSessionId,
        ...(onUpstreamAlive ? { onUpstreamAlive } : {}),
        ...(req.onProgress
          ? {
              onProgress: (p) =>
                req.onProgress?.({
                  ...p,
                  ...(model ? { model } : {}),
                }),
            }
          : {}),
        ...(confineTo ? { confineTo } : {}),
        ...(confineOpts ? { confineOpts } : {}),
        ...(writeConfinement ? { writeConfinement } : {}),
      },
      this.cfg,
      this.caps,
      {
        spawn: this.deps.spawn,
        confinement: this.deps.confinement,
        timing: this.deps.timing,
        track: (proc) => {
          this.live.add(proc);
          return () => this.live.delete(proc);
        },
      },
    );

    const attributedModel =
      model ??
      this.lookupConversationModel(result.conversationId) ??
      this.lookupConversationModel(req.conversationId);
    this.ledger.record(attributedModel, result.usage, result.usageKnown, {
      runId,
      tool: req.tool.name,
      reason: result.timedOut
        ? "timed out before complete usage envelope"
        : (result.finishedReason ?? "agy did not return complete usage fields"),
    });
    this.rememberConversationModel(result.conversationId ?? req.conversationId, attributedModel);
    return this.finish({
      output: result.output,
      ...(attributedModel ? { model: attributedModel } : {}),
      attempts,
      ...(note ? { note } : {}),
      ...(result.conversationId ? { sessionId: result.conversationId } : {}),
      ...continuationOf(req.conversationId, result.conversationId),
      timedOut: result.timedOut,
      ...(result.finishedReason ? { finishedReason: result.finishedReason } : {}),
      deniedActions: result.deniedActions,
      usage: result.usage,
      usageKnown: result.usageKnown,
      ...(result.structuredOutput !== undefined
        ? { structuredOutput: result.structuredOutput }
        : {}),
      numTurns: result.numTurns,
      warm: false,
    });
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
      dispatchLeg: (legReq) => this.dispatch(legReq, { background: true }),
      background: opts.background,
      waitSec: opts.waitSec,
    });
  }
}
