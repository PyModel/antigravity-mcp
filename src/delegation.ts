import { listAgents, type Capabilities } from "./capabilities.js";
import { Admission, type Lane, type Priority } from "./concurrency.js";
import { delegationDepth, type Config } from "./config.js";
import { assertWithinRoots, canonical } from "./egress.js";
import { writableDirCoversRoot, type WriteConfinementSpec } from "./confine.js";
import { combineSnapshots, snapshotTree, treeChanged, type TreeSnapshot } from "./worktree.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { AgyFailure, InvalidRequestError } from "./failure.js";
import type { Effort, ModelInfo, ModelRegistry } from "./models.js";
import {
  MemoryPreferenceStore,
  type ModelPreference,
  type PreferenceStore,
} from "./preferences.js";
import {
  exhaustedGroupFor,
  groupSiblingsFor,
  readAccountQuota,
  USAGE_MIN_VERSION,
  versionAtLeast,
  type AccountQuota,
} from "./account-quota.js";
import { CooldownRegistry, formatDuration, QuotaError } from "./quota.js";
import {
  prepareFanoutLegs,
  resolveDefaultChoice,
  resolveRoute,
  type FanoutLeg,
  type Route,
} from "./routing.js";
import {
  applyBriefPrecedence,
  assertJsonSchemaIsSendable,
  assertPromptIsSendable,
  runAgy,
  schemaFilePath,
  type AgyProcess,
} from "./runner.js";
import { computeRunFingerprint, RunManager, type CancelResult } from "./run-manager.js";
import { MemoryRunStore, type RunRecord } from "./run-store.js";
import { modeFor, TOOLS } from "./tools.js";
import { UsageLedger } from "./usage.js";
import { WarmSessions } from "./warm.js";
import { runWarmAttempt } from "./delegation-warm.js";
import {
  buildUpdatedPreference,
  confineTargetsFor,
  dirsForRequest,
  finishDelegation,
  normalizeDelegationRequest,
  readOnlyStateFor,
  startWriteTracking,
  writeConfinementPlanFor,
  type SetPreferenceOptions,
} from "./delegation-policy.js";
import {
  canSafelyRepeat,
  continuationOf,
  DelegationDepthError,
  ModelNotChosenError,
  NotRepeatedError,
  READ_ONLY_TREE_MOVED,
  READ_ONLY_VIOLATION,
  treeMovedWarning,
  waitRetryBackoff,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
} from "./delegation-types.js";

export {
  DelegationDepthError,
  ModelNotChosenError,
  NotRepeatedError,
  READ_ONLY_TREE_MOVED,
  READ_ONLY_VIOLATION,
  treeMovedWarning,
  type Delegation,
  type DelegationDeps,
  type DelegationRequest,
  type ReadOnlyState,
} from "./delegation-types.js";
export type { SetPreferenceOptions } from "./delegation-policy.js";

const ACCOUNT_QUOTA_TTL_MS = 60_000;
const DEFAULT_RETRY_DELAY_MS = 500;
const GROUP_LIMIT_RE = /\b(?:5-hour|five-hour|weekly)\s+(?:usage\s+)?limit\b/i;

export type DispatchOutcome =
  | { kind: "completed"; delegation: Delegation; deduplicated?: boolean }
  | { kind: "detached"; record: RunRecord; queuePosition?: number; deduplicated?: boolean }
  | { kind: "saved"; record: RunRecord; deduplicated: true };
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
  private quotaCache?: { value: AccountQuota; freshUntil: number };
  private quotaPending?: Promise<AccountQuota>;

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
  }

  /** Everything the `agy_status` tool reports, including live running/queued details. */
  status() {
    const confinement = this.deps.confinement;
    const enforced = this.cfg.readOnlyEnforcement !== "off" && confinement?.available === true;
    const mode = enforced
      ? (confinement?.mode ?? (this.cfg.readOnlyEnforcement === "strict" ? "strict" : "workspace"))
      : undefined;
    const active = this.runs.active();
    const queuedWithPos = active.queued
      .map((r) => ({ ...r, queuePosition: this.admission.queuePosition(r.runId) }))
      .sort(
        (a, b) =>
          (a.queuePosition ?? 9999) - (b.queuePosition ?? 9999) || a.enqueuedAt - b.enqueuedAt,
      );
    return {
      preference: this.prefs.load(),
      askModel: this.cfg.askModel,
      agyVersion: this.caps.version,
      missingFlags: this.caps.missing,
      spent: this.ledger.spent,
      ...(this.ledger.budget !== undefined ? { budget: this.ledger.budget } : {}),
      usage: this.ledger.rows(),
      cooldowns: this.cooldowns.active(),
      inFlight: this.admission.inFlight,
      inFlightRead: this.admission.inFlightRead,
      inFlightWrite: this.admission.inFlightWrite,
      queued: this.admission.queued,
      concurrency: {
        max: this.admission.maxConcurrency,
        maxWrite: this.admission.maxWriteConcurrency,
        ...(this.admission.maxQueueDepth !== undefined
          ? { maxQueueDepth: this.admission.maxQueueDepth }
          : {}),
        ...(this.cfg.maxQueueWaitSec !== undefined
          ? { maxQueueWaitSec: this.cfg.maxQueueWaitSec }
          : {}),
      },
      activeRuns: { running: active.running, queued: queuedWithPos },
      recentRuns: this.runs
        .list({ limit: 8 })
        .filter((r) => r.state !== "queued" && r.state !== "running"),
      warm: this.warm.stats(),
      depth: this.depth,
      perToolEfforts: this.cfg.perToolEfforts,
      perToolModels: this.cfg.perToolModels,
      reviewerModel: this.cfg.reviewerModel,
      maxTokensPerRun: this.cfg.maxTokensPerRun,
      briefPrecedence: this.cfg.briefPrecedence,
      writeConfinement: this.cfg.writeConfinement,
      readOnly: {
        policy: this.cfg.readOnlyEnforcement,
        enforced,
        ...(mode ? { mode } : {}),
        ...(enforced
          ? {}
          : {
              reason:
                this.cfg.readOnlyEnforcement === "off"
                  ? "AGY_READ_ONLY_ENFORCEMENT is off"
                  : (confinement?.reason ?? "write confinement was not set up"),
            }),
      },
    };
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

  accountQuota(): Promise<AccountQuota> {
    if (this.deps.accountQuota) return this.deps.accountQuota();
    if (this.caps.notInstalled) {
      return Promise.resolve({ available: false, reason: "agy is not installed" });
    }
    return readAccountQuota(this.cfg.agyPath, this.caps.version);
  }

  private async cachedAccountQuota(forceRefresh = false): Promise<AccountQuota | undefined> {
    if (!this.deps.accountQuota && !versionAtLeast(this.caps.version, USAGE_MIN_VERSION)) {
      return undefined;
    }
    const now = this.deps.now?.() ?? Date.now();
    if (!forceRefresh && this.quotaCache && now < this.quotaCache.freshUntil) {
      return this.quotaCache.value;
    }
    if (!this.quotaPending || forceRefresh) {
      const pending = this.accountQuota()
        .then((value) => {
          this.quotaCache = {
            value,
            freshUntil: (this.deps.now?.() ?? Date.now()) + ACCOUNT_QUOTA_TTL_MS,
          };
          return value;
        })
        .catch(() => undefined as unknown as AccountQuota);
      this.quotaPending = pending;
      void pending.finally(() => {
        if (this.quotaPending === pending) this.quotaPending = undefined;
      });
    }
    try {
      return await this.quotaPending;
    } catch {
      return undefined;
    }
  }

  availableModels(): Promise<ModelInfo[] | null> {
    return this.models.available();
  }

  availableAgents(): Promise<string[]> {
    if (this.deps.listAgents) return this.deps.listAgents();
    if (this.caps.notInstalled || !this.caps.has("--agent")) return Promise.resolve([]);
    return listAgents(this.cfg.agyPath);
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
      throw new AgyFailure(
        "agy_error",
        `Refusing a read-only run that cannot be confined (${readOnly.reason}). ` +
          `AGY_READ_ONLY_ENFORCEMENT=${this.cfg.readOnlyEnforcement} forbids falling back to watching the tree.`,
      );
    }
    const writePlan = writeConfinementPlanFor(req, roots, this.cfg, this.deps.confinement);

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
      if (opts.background || opts.waitSec === 0) {
        return {
          kind: "detached",
          record: { ...dup.handle.record },
          queuePosition: this.admission.queuePosition(dup.handle.runId),
          deduplicated: true,
        };
      }
      if (opts.waitSec !== undefined && opts.waitSec > 0) {
        const waited = await this.runs.waitFor(dup.handle.runId, opts.waitSec, req.signal);
        if (!waited.done) {
          return {
            kind: "detached",
            record: waited.record,
            queuePosition: this.admission.queuePosition(dup.handle.runId),
            deduplicated: true,
          };
        }
      }
      return { kind: "completed", delegation: await dup.handle.promise, deduplicated: true };
    }

    const snap = this.deps.snapshot ?? snapshotTree;
    const snapOpts = req.writableDirs?.length ? { excludeDirs: req.writableDirs } : undefined;
    const fingerprintTree = async () =>
      combineSnapshots(await Promise.all(roots.map((r) => snap(r, snapOpts))));

    const handle = this.runs.start(
      {
        tool: req.tool.name,
        lane,
        priority,
        cwd: req.cwd,
        dirs: dirsForRequest(req),
        model: route.candidates[0]?.model ?? this.lookupConversationModel(req.conversationId),
        effort: route.candidates[0]?.effort ?? req.effort,
        sessionId: req.conversationId,
        idempotencyKey: req.idempotencyKey,
        fingerprint,
        timeoutSec: req.timeoutSec,
        maxTokens,
        writableDirs: req.writableDirs,
        briefPrecedence,
      },
      async (ctx) => {
        const writeLockKey = !plan ? canonical(req.cwd) : undefined;
        return this.admission.run(
          req.conversationId,
          async () => {
            this.ledger.assertWithinBudget();
            ctx.markRunning(
              route.candidates[0]?.model ?? this.lookupConversationModel(req.conversationId),
            );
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
                  onSummary: (summary) => ctx.onWriteSummary(summary),
                });
            const managedReq: DelegationRequest = {
              ...req,
              signal: ctx.signal,
              maxTokens,
              onProgress: (p) => {
                ctx.onPartialText(p.text);
                req.onProgress?.(p);
              },
            };
            let result: Delegation;
            try {
              result = await this.attemptWithInventoryRefresh(
                managedReq,
                prompt,
                route,
                ctx.runId,
                ctx.onSessionId,
                plan,
                beforeSnap,
                fingerprintTree,
                writePlan.spec,
              );
            } catch (err) {
              if (
                plan &&
                err instanceof Error &&
                treeChanged(beforeSnap, await fingerprintTree())
              ) {
                err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
              }
              if (collectWriteSummary) {
                const writeSummary = await collectWriteSummary();
                if (writeSummary && err instanceof Error) Object.assign(err, { writeSummary });
              }
              throw err;
            }
            if (plan) {
              const wrote = treeChanged(beforeSnap, await fingerprintTree());
              return {
                ...result,
                runId: ctx.runId,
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
            ...(writeLockKey ? { writeLockKey } : {}),
            ...(queueWaitSec !== undefined ? { queueWaitTimeoutMs: queueWaitSec * 1000 } : {}),
          },
        );
      },
    );

    if (opts.background || opts.waitSec === 0) {
      return {
        kind: "detached",
        record: { ...handle.record },
        queuePosition: this.admission.queuePosition(handle.runId),
      };
    }
    if (opts.waitSec !== undefined && opts.waitSec > 0) {
      const waited = await this.runs.waitFor(handle.runId, opts.waitSec, req.signal);
      if (!waited.done) {
        return {
          kind: "detached",
          record: waited.record,
          queuePosition: this.admission.queuePosition(handle.runId),
        };
      }
      return { kind: "completed", delegation: await handle.promise };
    }

    const onClientAbort = () => handle.controller.abort(req.signal?.reason);
    if (req.signal?.aborted) onClientAbort();
    else req.signal?.addEventListener("abort", onClientAbort, { once: true });
    try {
      return { kind: "completed", delegation: await handle.promise };
    } finally {
      req.signal?.removeEventListener("abort", onClientAbort);
    }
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

  private async coolingFor(model: string): Promise<string | undefined> {
    const available = await this.models.available();
    const row = available?.find((item) => item.id === model);
    const aliases = new Set([model]);
    if (row && available?.filter((item) => item.name === row.name).length === 1) {
      aliases.add(row.name);
    }
    const longest = this.cooldowns.active().find((entry) => aliases.has(entry.model));
    if (longest) return `quota cooldown, ${this.cooldowns.describe(longest.model)} left`;
    if (available) {
      const quota = await this.cachedAccountQuota();
      const now = this.deps.now?.() ?? Date.now();
      const exhausted = quota ? exhaustedGroupFor(model, available, quota, now) : undefined;
      if (exhausted) {
        const when =
          exhausted.resetSeconds !== undefined
            ? `, ${formatDuration(exhausted.resetSeconds)} left`
            : "";
        return `shared quota group "${exhausted.groupName}" exhausted${when}`;
      }
    }
    return undefined;
  }

  private async recordQuotaCooldown(
    model: string,
    resetSeconds: number | undefined,
    errorMessage: string,
  ): Promise<void> {
    this.cooldowns.set(model, resetSeconds);
    const available = await this.models.available();
    if (!available) return;
    const quota = await this.cachedAccountQuota(true);
    if (!quota?.available) return;
    const now = this.deps.now?.() ?? Date.now();
    const group = groupSiblingsFor(model, available, quota, now);
    if (group && (group.exhausted || GROUP_LIMIT_RE.test(errorMessage))) {
      const duration = resetSeconds ?? group.resetSeconds;
      for (const sibling of group.siblings) this.cooldowns.set(sibling, duration);
    }
  }

  private async attempt(
    req: DelegationRequest,
    prompt: string,
    route: Route,
    runId: string,
    onSessionId: (id: string) => void,
    readOnlyPlan: boolean,
    before: TreeSnapshot,
    fingerprint: () => Promise<TreeSnapshot>,
    writeConfinement?: WriteConfinementSpec,
  ): Promise<Delegation> {
    const attempts: string[] = [];
    const retryDelayMs = this.deps.timing?.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;

    if (this.warmEligible(req)) {
      const warmResult = await runWarmAttempt(req, prompt, {
        cfg: this.cfg,
        confinement: this.deps.confinement,
        warm: this.warm,
        ledger: this.ledger,
        knownModel: this.lookupConversationModel(req.conversationId),
        runId,
        attempts,
        onSessionId,
        finish: (partial) => this.finish(partial),
        recordQuotaCooldown: (m, r, msg) => this.recordQuotaCooldown(m, r, msg),
        recordFailedSpend: (m, e, id, t) => this.recordFailedSpend(m, e, id, t),
      });
      if (warmResult) return warmResult;
    }

    for (const [i, { model, effort }] of route.candidates.entries()) {
      const pinned = i === 0 && req.model !== undefined && req.modelOrigin !== "automatic";
      const cooling = model && !pinned ? await this.coolingFor(model) : undefined;
      if (cooling !== undefined) {
        attempts.push(`${model}: ${cooling}`);
        continue;
      }
      let retriedNetwork = false;
      while (true) {
        try {
          return await this.runOnce(
            req,
            prompt,
            model,
            effort,
            attempts,
            route.note,
            runId,
            onSessionId,
            writeConfinement,
          );
        } catch (err) {
          const attributed = model ?? this.lookupConversationModel(req.conversationId);
          this.recordFailedSpend(attributed, err, runId, req.tool.name);
          const quota =
            err instanceof QuotaError || (err instanceof AgyFailure && err.policy.failover);
          const network = err instanceof AgyFailure && err.kind === "network";
          const invalidModel = err instanceof AgyFailure && err.kind === "invalid_model";
          if (!quota && !network && !invalidModel) throw err;

          const treeMoved = readOnlyPlan ? treeChanged(before, await fingerprint()) : false;
          const repeatable = canSafelyRepeat(err, readOnlyPlan, treeMoved);
          let budgetAllowsRetry = true;
          if (repeatable) {
            try {
              this.ledger.assertWithinBudget();
            } catch {
              budgetAllowsRetry = false;
            }
          }

          if (quota && model) {
            const reset = err instanceof QuotaError ? err.resetSeconds : undefined;
            await this.recordQuotaCooldown(model, reset, (err as Error).message);
            if (!repeatable) {
              throw new NotRepeatedError(err as Error, "failed over to the next model");
            }
            if (!budgetAllowsRetry) throw err;
            attempts.push(
              `${model}: quota exhausted${reset !== undefined ? ` (resets in ${formatDuration(reset)})` : ""}`,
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
        ...(req.onProgress ? { onProgress: req.onProgress } : {}),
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
    opts: { modelsChosen?: boolean } = {},
  ): Promise<{ label: string; delegation?: Delegation; error?: string }[]> {
    const chosen = req.model !== undefined || opts.modelsChosen === true;
    if (this.cfg.askModel && !this.prefs.load() && !chosen && !req.conversationId) {
      throw new ModelNotChosenError(await this.defaultChoice(), await this.models.available());
    }
    const prepared = await prepareFanoutLegs(legs, req.effort, this.models);
    return Promise.all(
      prepared.map(async (leg) => {
        if (leg.automatic && !leg.model) {
          return {
            label: leg.label,
            error: "Not offered in the current model inventory; skipped without dispatch.",
          };
        }
        try {
          const {
            tasks: _tasks,
            models: _models,
            ...singleArgs
          } = req.args as Record<string, unknown>;
          const delegation = await this.run({
            ...req,
            ...(leg.model ? { model: leg.model } : {}),
            ...(leg.model
              ? { modelOrigin: leg.automatic ? ("automatic" as const) : ("explicit" as const) }
              : {}),
            ...(leg.model ? { effort: undefined } : {}),
            ...(leg.prompt !== undefined ? { args: { ...singleArgs, prompt: leg.prompt } } : {}),
          });
          return { label: leg.label, delegation };
        } catch (err) {
          return { label: leg.label, error: (err as Error).message };
        }
      }),
    );
  }
}
