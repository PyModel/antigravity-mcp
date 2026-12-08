import path from "node:path";
import { listAgents, type Capabilities } from "./capabilities.js";
import { Admission } from "./concurrency.js";
import { delegationDepth, type Config } from "./config.js";
import { assertWithinRoots, redact, redactDeep } from "./egress.js";
import { rootInsideState } from "./confine.js";
import { combineSnapshots, snapshotTree, treeChanged } from "./worktree.js";
import { EMPTY_USAGE, type AgyUsage } from "./envelope.js";
import { AgyFailure, classifyRun, InvalidRequestError, parseAgyError } from "./failure.js";
import { isEffort, type Effort, type ModelInfo, type ModelRegistry } from "./models.js";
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
import { CooldownRegistry, detectQuota, formatDuration, QuotaError } from "./quota.js";
import {
  defaultEntryForEffort,
  resolveDefaultChoice,
  resolveRoute,
  resolveSelection,
  type FanoutLeg,
  type Route,
} from "./routing.js";
import { executeFanout, wrapTrackedProgress } from "./delegation-fanout.js";
import {
  assertJsonSchemaIsSendable,
  assertPromptIsSendable,
  runAgy,
  schemaFilePath,
  type AgyProcess,
  truncate,
} from "./runner.js";
import { modeFor, TOOLS } from "./tools.js";
import { UsageLedger } from "./usage.js";
import { WarmSessions, WarmTimeout, WarmUnavailable } from "./warm.js";
import {
  completedFromDelegation,
  completedFromError,
  LiveRunTracker,
  type CompletedRunRecord,
  type LiveRunSnapshot,
} from "./live-runs.js";
import {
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

const ACCOUNT_QUOTA_TTL_MS = 60_000;
const AGENTS_TTL_MS = 60_000;
const GROUP_LIMIT_RE = /\b(?:5-hour|five-hour|weekly)\s+(?:usage\s+)?limit\b/i;

export type DelegatorStatus = ReturnType<Delegator["status"]>;

/** Compares the conversation a call asked for with the one agy says answered. */
function continuationOf(
  requested: string | undefined,
  reported: string | undefined,
): Pick<Delegation, "continuation"> {
  if (requested === undefined || reported === undefined) return {};
  return { continuation: { requested, resumed: requested === reported } };
}

/**
 * Runs a tool's prompt through agy, walking the tool's model chain and skipping
 * models that are still cooling down from a quota error. Owns everything that
 * has to be true across calls: admission control, cooldowns, spend, and the
 * resident sessions that make a follow-up cheap.
 */
export class Delegator {
  private readonly cooldowns: CooldownRegistry;
  private readonly admission: Admission;
  private readonly ledger: UsageLedger;
  private readonly warm: WarmSessions;
  private readonly prefs: PreferenceStore;
  private readonly depth: number;
  /** Cold agy processes still running, so shutdown can reap what it started. */
  private readonly live = new Set<AgyProcess>();
  /** Remembers which model started/answered each conversation so warm quota hits cool it too. */
  private readonly conversationModels = new Map<string, string>();
  private quotaCache?: { value: AccountQuota; freshUntil: number };
  private quotaPending?: Promise<AccountQuota>;
  private agentsCache?: { value: string[]; freshUntil: number };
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
    this.admission = new Admission(cfg.maxConcurrency);
    this.ledger = new UsageLedger(cfg.budgetTokens);
    this.warm = new WarmSessions(cfg, caps, { ...deps, env: this.childEnv() });
    this.prefs = deps.preferences ?? new MemoryPreferenceStore();
    this.liveRuns = new LiveRunTracker(cfg.redact, deps.now);
  }

  /** Everything the `agy_status` tool reports. */
  status(): {
    agyVersion: string;
    missingFlags: string[];
    spent: number;
    budget?: number;
    usage: ReturnType<UsageLedger["rows"]>;
    cooldowns: ReturnType<CooldownRegistry["active"]>;
    inFlight: number;
    queued: number;
    warm: ReturnType<WarmSessions["stats"]>;
    depth: number;
    preference: ModelPreference | null;
    askModel: boolean;
    readOnly: { policy: Config["readOnlyEnforcement"]; enforced: boolean; reason?: string };
  } {
    const confinement = this.deps.confinement;
    const enforced = this.cfg.readOnlyEnforcement !== "off" && confinement?.available === true;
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
      queued: this.admission.queued,
      warm: this.warm.stats(),
      depth: this.depth,
      readOnly: {
        policy: this.cfg.readOnlyEnforcement,
        enforced,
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

  /**
   * The account-wide quota `agy usage` reports, for the status tool. Costs no
   * model quota, and never throws: an unavailable quota carries its reason.
   * Reuses a 60s TTL cache unless `forceRefresh` is set or an injected fake is used.
   */
  async accountQuota(forceRefresh = false): Promise<AccountQuota> {
    if (this.deps.accountQuota) {
      const value = await this.deps.accountQuota();
      this.quotaCache = {
        value,
        freshUntil: (this.deps.now?.() ?? Date.now()) + ACCOUNT_QUOTA_TTL_MS,
      };
      return value;
    }
    if (this.caps.notInstalled) {
      return { available: false, reason: "agy is not installed" };
    }
    const now = this.deps.now?.() ?? Date.now();
    if (!forceRefresh && this.quotaCache && now < this.quotaCache.freshUntil) {
      return this.quotaCache.value;
    }
    const value = await readAccountQuota(this.cfg.agyPath, this.caps.version);
    this.quotaCache = {
      value,
      freshUntil: (this.deps.now?.() ?? Date.now()) + ACCOUNT_QUOTA_TTL_MS,
    };
    return value;
  }

  /** Zero-spawn read of the last cached account quota snapshot (for live UI polling). */
  lastAccountQuota(): AccountQuota | null {
    return this.quotaCache?.value ?? null;
  }

  /** Live in-flight runs tracked in memory (zero subprocess spawns). */
  activeRuns(): LiveRunSnapshot[] {
    return this.liveRuns.activeRuns();
  }

  /** Bounded recent completed/failed run telemetry records. */
  recentRuns(limit = 25): CompletedRunRecord[] {
    return this.liveRuns.recentRuns(limit);
  }

  /**
   * Short-lived cached `agy usage --json` snapshot for shared-group cooldown
   * awareness. Never blocks on unsupported older CLIs and never throws.
   */
  private async cachedAccountQuota(forceRefresh = false): Promise<AccountQuota | undefined> {
    if (!this.deps.accountQuota && !versionAtLeast(this.caps.version, USAGE_MIN_VERSION)) {
      return undefined;
    }
    const now = this.deps.now?.() ?? Date.now();
    if (!forceRefresh && this.quotaCache && now < this.quotaCache.freshUntil) {
      return this.quotaCache.value;
    }
    if (!this.quotaPending || forceRefresh) {
      const pending = this.accountQuota(forceRefresh).catch(
        () => undefined as unknown as AccountQuota,
      );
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

  /** The models agy offers, or null when the listing could not be read. */
  availableModels(): Promise<ModelInfo[] | null> {
    return this.models.available();
  }

  /** Configured `agy agents` names, or empty when unavailable/older CLI. */
  async availableAgents(forceRefresh = false): Promise<string[]> {
    if (this.deps.listAgents) return this.deps.listAgents();
    if (this.caps.notInstalled || !this.caps.has("--agent")) return [];
    const now = this.deps.now?.() ?? Date.now();
    if (!forceRefresh && this.agentsCache && now < this.agentsCache.freshUntil) {
      return this.agentsCache.value;
    }
    const value = await listAgents(this.cfg.agyPath);
    this.agentsCache = { value, freshUntil: (this.deps.now?.() ?? Date.now()) + AGENTS_TTL_MS };
    return value;
  }

  /**
   * What `set_model` accepts when the user just says "proceed": the configured
   * default model (or first listed Gemini 4 / legacy default) resolved against
   * the live listing.
   */
  async defaultChoice(): Promise<ModelPreference | null> {
    return resolveDefaultChoice(this.cfg, this.models);
  }

  /**
   * Records the user's choice for every later call on this machine.
   *
   * The model is validated against the live listing; a tier that differs from
   * the one in the model's name selects the sibling at that tier, so what is
   * stored is exactly what will be passed to agy.
   */
  async setPreference(
    model: string | undefined,
    effort: Effort | undefined,
  ): Promise<ModelPreference> {
    // A choice that cannot be checked is not saved. Stored unverified, a
    // misspelt name was later dropped from every chain without a word, while
    // the status tool kept reporting it as the model in charge.
    const available = await this.models.available();
    if (!available) {
      throw new Error(
        "set_model could not verify the model: `agy models` failed, so nothing was saved. " +
          "Check that agy is installed and signed in, then call set_model again.",
      );
    }
    if (!model && !effort) {
      const fallback = await this.defaultChoice();
      if (!fallback) {
        throw new Error(
          "set_model needs a `model`: the default could not be resolved against agy's model list.",
        );
      }
      const pref = { ...fallback, setAt: new Date().toISOString() };
      this.prefs.save(pref);
      return pref;
    }
    const target = model ?? defaultEntryForEffort(this.cfg, available);
    if (!target) {
      throw new InvalidRequestError("set_model requires a listed model or configured default.");
    }
    const pick = await resolveSelection(target, effort, available, this.models);
    const tier = available.find((m) => m.id === pick.model)?.effort;
    const pref: ModelPreference = {
      model: pick.model!,
      ...(isEffort(tier) ? { effort: tier } : {}),
      setAt: new Date().toISOString(),
    };
    this.prefs.save(pref);
    return pref;
  }

  /**
   * Kills everything this delegator started. Cold runs are detached process
   * groups running with permissions skipped, so the bridge's own exit does not
   * stop them; without this they ran on for up to AGY_TIMEOUT after the client
   * was gone. Synchronous, because the exit path cannot wait.
   */
  shutdown(): void {
    this.warm.shutdown();
    for (const proc of this.live) {
      proc.kill("SIGTERM");
      proc.kill("SIGKILL");
    }
    this.live.clear();
  }

  /** The environment a child agy inherits, carrying the recursion counter. */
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

  private assertSafePathArg(label: string, value: string): void {
    if (value.includes("\0")) {
      throw new InvalidRequestError(`${label} must not contain NUL bytes.`);
    }
    if (/^\s*-/.test(value)) {
      throw new InvalidRequestError(
        `${label} starts with '-', which agy's argument parser would read as a flag.`,
      );
    }
  }

  private normalizeRequest(req: DelegationRequest): DelegationRequest {
    this.assertSafePathArg("cwd", req.cwd);
    for (const dir of req.dirs ?? []) this.assertSafePathArg("dirs entry", dir);
    if (req.agent) this.assertSafePathArg("agent", req.agent);
    if (req.project) this.assertSafePathArg("project", req.project);
    if (req.project && req.conversationId) {
      throw new InvalidRequestError(
        "Cannot combine `project` with `session_id`; a continued conversation already belongs to its project.",
      );
    }
    const cwd = path.resolve(req.cwd);
    const dirs = req.dirs?.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d)));
    return { ...req, cwd, ...(dirs ? { dirs } : {}) };
  }

  private assertMayDelegate(req: DelegationRequest): void {
    if (this.depth >= this.cfg.maxDelegationDepth) {
      throw new DelegationDepthError(this.depth, this.cfg.maxDelegationDepth);
    }
    this.ledger.assertWithinBudget();
    // Everything agy will be given, not a similar-looking subset. `dirsFor`
    // derives workspace roots with dirname(), so validating only the caller's
    // own paths let a file argument equal to an allowed root contribute that
    // root's PARENT as a workspace directory — one level outside containment,
    // once per call. A non-JSON `--json-schema` argument is read as a file by
    // agy before validation, so it must stay inside allowed roots too.
    const schemaPath = schemaFilePath(req.jsonSchema, req.cwd);
    assertWithinRoots(
      [
        req.cwd,
        ...this.dirsFor(req),
        ...req.tool.touchedPaths(req.args, req.cwd),
        ...(schemaPath ? [schemaPath] : []),
      ],
      this.cfg.allowedRoots,
      req.cwd,
    );
  }

  /**
   * How this call is kept read-only, or undefined for a call allowed to write.
   * Confinement follows the configured policy and what the machine supports.
   */
  private readOnlyFor(req: DelegationRequest): ReadOnlyState | undefined {
    if (modeFor(req.tool, req.write) !== "plan") return undefined;
    if (req.remoteAgent ?? this.cfg.remoteAgent) {
      return {
        enforced: false,
        reason: "remote-agent runs in a cloud sandbox outside local macOS confinement",
      };
    }
    if (this.cfg.readOnlyEnforcement === "off") {
      return { enforced: false, reason: "AGY_READ_ONLY_ENFORCEMENT is off" };
    }
    const confinement = this.deps.confinement;
    if (!confinement?.available) {
      return { enforced: false, reason: confinement?.reason ?? "write confinement was not set up" };
    }
    if (rootInsideState([req.cwd, ...this.dirsFor(req)])) {
      return { enforced: false, reason: "a root is inside agy's own state directory" };
    }
    return { enforced: true };
  }

  /** The roots a read-only run is confined against, when it is confined at all. */
  private confineFor(req: DelegationRequest): string[] | undefined {
    return this.readOnlyFor(req)?.enforced ? [req.cwd, ...this.dirsFor(req)] : undefined;
  }

  /**
   * Every workspace root this call needs: what the caller asked for, plus the
   * directories the tool's own arguments imply — a file outside `cwd` is not in
   * agy's workspace unless its directory is added too.
   *
   * Whatever this returns is containment-checked by `assertMayDelegate`, so a
   * derived root can never widen the caller's reach.
   */
  private dirsFor(req: DelegationRequest): string[] {
    const cwd = path.resolve(req.cwd);
    const raw = [...(req.dirs ?? []), ...req.tool.extraDirs(req.args, cwd)];
    return [...new Set(raw.map((d) => (path.isAbsolute(d) ? d : path.resolve(cwd, d))))];
  }

  async run(rawReq: DelegationRequest): Promise<Delegation> {
    const req = this.normalizeRequest(rawReq);
    assertJsonSchemaIsSendable(req.jsonSchema);
    this.assertMayDelegate(req);
    const prompt = req.tool.buildPrompt(req.args, req.cwd);
    // Before the model gate, the queue and the fingerprint: a prompt agy can
    // never receive should cost nothing.
    assertPromptIsSendable(prompt, { allowLeadingDash: this.caps.has("--print") });
    const pref = this.prefs.load();
    if (this.cfg.askModel && !pref && !req.model && !req.conversationId) {
      throw new ModelNotChosenError(await this.defaultChoice(), await this.models.available());
    }
    const route = await this.routeFor(req, pref);
    // agy does not honour plan mode, so where it can the bridge confines the
    // run (see readOnlyFor) and it watches in every case. Only plan-mode runs are watched:
    // a write run changing the tree is the point of it. Both fingerprints are
    // taken inside the admission gate, so this filesystem work is bounded by
    // AGY_MAX_CONCURRENCY like everything else and cannot stampede a big tree.
    //
    // Every root a read-only run receives is fingerprinted, not only `cwd`.
    // Fingerprints report local changes; they never authorize replay.
    const plan = modeFor(req.tool, req.write) === "plan";
    const readOnly = this.readOnlyFor(req);
    if (readOnly && !readOnly.enforced && this.cfg.readOnlyEnforcement === "require") {
      throw new AgyFailure(
        "agy_error",
        `Refusing a read-only run that cannot be confined (${readOnly.reason}). ` +
          `AGY_READ_ONLY_ENFORCEMENT=require forbids falling back to watching the tree.`,
      );
    }
    const roots = [req.cwd, ...this.dirsFor(req)];
    const snap = this.deps.snapshot ?? snapshotTree;
    const fingerprint = async () => combineSnapshots(await Promise.all(roots.map((r) => snap(r))));
    const mode = modeFor(req.tool, req.write);
    const parent = req.fanoutParent;
    const startedAt = this.deps.now?.() ?? Date.now();
    const runId = parent
      ? parent.runId
      : this.liveRuns.start({
          tool: req.tool.name,
          ...(route.candidates[0]?.model ? { model: route.candidates[0].model } : {}),
          ...(route.candidates[0]?.effort ? { effort: route.candidates[0].effort } : {}),
          mode,
          ...(readOnly ? { readOnly } : {}),
          ...(req.conversationId ? { conversationId: req.conversationId } : {}),
        });
    const trackedReq: DelegationRequest = {
      ...req,
      onProgress: wrapTrackedProgress(req, this.liveRuns, runId),
    };

    try {
      const finished = await this.admission.run(
        req.conversationId,
        async () => {
          // COR-M4. Re-check the budget here, inside the gate, not only before
          // queueing: `runMany` fans every leg out at once, so all of them used to
          // pass the pre-flight check while spend was still zero and overshoot was
          // bounded by leg count rather than by the limit.
          this.ledger.assertWithinBudget();
          if (parent) {
            this.liveRuns.updateFanoutLeg(parent.runId, parent.legIndex, { state: "running" });
          } else {
            this.liveRuns.update(runId, { state: "running", stepType: "starting" });
          }
          const before = plan ? await fingerprint() : { method: "none" as const };
          let result: Delegation;
          try {
            result = await this.attemptWithInventoryRefresh(trackedReq, prompt, route, runId);
          } catch (err) {
            // A plan run that wrote and then failed still wrote; the failure must
            // not swallow the evidence.
            if (plan && err instanceof Error && treeChanged(before, await fingerprint())) {
              err.message = `${err.message}\n\n${treeMovedWarning(readOnly)}`;
            }
            throw err;
          }
          if (!plan) return result;
          const wrote = treeChanged(before, await fingerprint());
          const watched = readOnly ? { ...result, readOnly } : result;
          return wrote === undefined ? watched : { ...watched, wroteInReadOnlyMode: wrote };
        },
        req.signal,
      );
      const durationMs = Math.max(0, (this.deps.now?.() ?? Date.now()) - startedAt);
      const enriched: Delegation = { ...finished, runId, durationMs };
      if (!parent) {
        this.liveRuns.finish(runId, {
          ...completedFromDelegation(req.tool.name, mode, enriched),
          startedAt,
        });
      }
      return enriched;
    } catch (err) {
      if (!parent) {
        this.liveRuns.finish(runId, {
          ...completedFromError(req.tool.name, mode, err, {
            model: route.candidates[0]?.model,
            effort: route.candidates[0]?.effort,
            readOnly,
          }),
          startedAt,
        });
      }
      throw err;
    }
  }

  private async routeFor(req: DelegationRequest, pref: ModelPreference | null): Promise<Route> {
    return resolveRoute(
      {
        conversationId: req.conversationId,
        model: req.model,
        effort: req.effort,
        chain: req.tool.chain,
      },
      pref,
      this.cfg,
      this.models,
    );
  }

  /** Configured policy and effective IDs are distinct status facts. */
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

  /**
   * The single exit through which every answer leaves this bridge.
   *
   * Order matters and is the reason both steps live here rather than in the
   * runner: redaction runs on the whole answer first, then truncation cuts it.
   * The other way round, a secret that straddled the cut point was split into
   * two halves that no longer matched any credential shape, and survived.
   * Routing both through one funnel also means the warm-session paths, which
   * never touch the runner, are scrubbed and capped exactly like a cold run.
   */
  private finish(partial: Omit<Delegation, "redactions" | "truncatedFrom">): Delegation {
    const scrubbed = this.cfg.redact ? redact(partial.output) : { text: partial.output, count: 0 };
    // SEC-M2. structuredContent is model output the caller *parses*, so leaving
    // it unscrubbed defeated the setting entirely for any schema-constrained call.
    const structured =
      this.cfg.redact && partial.structuredOutput !== undefined
        ? redactDeep(partial.structuredOutput)
        : undefined;
    const cut = truncate(scrubbed.text, this.cfg.maxOutputChars);
    return {
      ...partial,
      ...(structured ? { structuredOutput: structured.value } : {}),
      output: cut.text,
      ...(cut.from !== undefined ? { truncatedFrom: cut.from } : {}),
      redactions: scrubbed.count + (structured?.count ?? 0),
    };
  }

  /**
   * A resident session runs with the conversation's own model, in plan mode,
   * so it can only stand in for a call that asks for nothing else.
   */
  private warmEligible(req: DelegationRequest): boolean {
    return (
      this.warm.enabled &&
      req.conversationId !== undefined &&
      !req.jsonSchema &&
      !req.model &&
      !req.effort &&
      modeFor(req.tool, req.write) === "plan"
    );
  }

  /**
   * Invalidates discovery after an invalid-model failure for the next deliberate
   * call. Error text alone never authorizes replay of a dispatched turn.
   */
  private async attemptWithInventoryRefresh(
    req: DelegationRequest,
    prompt: string,
    route: Route,
    runId?: string,
  ): Promise<Delegation> {
    try {
      return await this.attempt(req, prompt, route, runId);
    } catch (err) {
      const cause = err instanceof NotRepeatedError ? err.cause : err;
      if (cause instanceof AgyFailure && cause.kind === "invalid_model") this.models.invalidate();
      // Error text is not proof that the entire agent turn was never admitted.
      // Refresh discovery for the next deliberate call; never resend this turn.
      throw err;
    }
  }

  /**
   * Checks per-model cooldowns (including legacy display labels) and exhausted
   * shared quota groups from `agy usage --json`.
   */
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

  /**
   * Cools down the exhausted model and, when `agy usage --json` confirms its
   * shared quota group is exhausted (or the error names a shared 5-hour/weekly
   * group limit), cools down sibling models in the same group too.
   */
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
    if (!group) return;
    if (group.exhausted || GROUP_LIMIT_RE.test(errorMessage)) {
      const duration = resetSeconds ?? group.resetSeconds;
      for (const sibling of group.siblings) this.cooldowns.set(sibling, duration);
    }
  }

  private async attempt(
    req: DelegationRequest,
    prompt: string,
    route: Route,
    runId?: string,
  ): Promise<Delegation> {
    const attempts: string[] = [];

    // A follow-up on a live conversation is the case a resident process is for.
    if (this.warmEligible(req)) {
      const conversationId = req.conversationId!;
      const knownModel = this.conversationModels.get(conversationId);
      if (runId && !req.fanoutParent) {
        this.liveRuns.update(runId, { warm: true, ...(knownModel ? { model: knownModel } : {}) });
      }
      try {
        this.ledger.assertWithinBudget();
        const confineTo = this.confineFor(req);
        const envelope = await this.warm.turn(conversationId, req.cwd, prompt, {
          timeoutMs: req.timeoutSec * 1000,
          dirs: this.dirsFor(req),
          slashCommands: req.slashCommands,
          ...(req.agent ? { agent: req.agent } : {}),
          ...(req.remoteAgent !== undefined ? { remoteAgent: req.remoteAgent } : {}),
          sandbox: req.sandbox,
          ...(confineTo ? { confineTo } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
          ...(req.onProgress
            ? {
                onProgress: (text: string, meta) =>
                  req.onProgress?.({
                    text,
                    stepIndex: meta?.stepIndex ?? 0,
                    stepType: meta?.stepType || "agent_response",
                    tokens: meta?.tokens ?? 0,
                    ...(knownModel ? { model: knownModel } : {}),
                  }),
              }
            : {}),
        });
        // Every observed result spent these tokens, including an error/empty
        // answer. Recording only successes made failed warm turns invisible.
        this.ledger.record(knownModel, envelope.usage, envelope.usageKnown);
        const warmStderr = envelope.stderr ?? "";
        const classified = classifyRun({ envelope, exitCode: 0, stderr: warmStderr });
        if (envelope.finishedReason === "print_timeout" || !classified) {
          return this.finish({
            output: envelope.response.trim(),
            attempts,
            sessionId: envelope.conversationId ?? conversationId,
            ...continuationOf(conversationId, envelope.conversationId),
            timedOut: envelope.finishedReason === "print_timeout",
            ...(envelope.finishedReason ? { finishedReason: envelope.finishedReason } : {}),
            deniedActions: envelope.deniedActions,
            usage: envelope.usage,
            usageKnown: envelope.usageKnown,
            ...(envelope.structuredOutput !== undefined
              ? { structuredOutput: envelope.structuredOutput }
              : {}),
            numTurns: envelope.numTurns,
            warm: true,
          });
        }
        const details = parseAgyError(warmStderr);
        const quotaInfo =
          classified.kind === "quota"
            ? detectQuota(`${envelope.quotaLog ?? ""}\n${warmStderr}\n${envelope.error ?? ""}`)
            : null;
        const failure = quotaInfo
          ? new QuotaError(knownModel, quotaInfo)
          : new AgyFailure(
              classified.kind,
              classified.message || "The resident agy session did not complete.",
              knownModel,
            );
        failure.usage = envelope.usage;
        failure.usageKnown = envelope.usageKnown;
        if (details) failure.details = details;
        failure.partialOutput = envelope.response;
        if (classified.kind !== "session_not_found") {
          failure.conversationId = envelope.conversationId ?? conversationId;
        }
        failure.finishedReason = envelope.finishedReason;
        failure.numTurns = envelope.numTurns;
        failure.deniedActions = envelope.deniedActions;
        failure.structuredOutput = envelope.structuredOutput;
        await this.warm.invalidate(conversationId);
        // agy refused the id before creating a session, so no turn ran. Its
        // usage is already recorded above; the bare failure carries none.
        if (classified.kind === "session_not_found") {
          throw new AgyFailure("session_not_found", failure.message);
        }
        if (classified.kind === "quota" && knownModel) {
          await this.recordQuotaCooldown(knownModel, quotaInfo?.resetSeconds, failure.message);
        }
        throw new NotRepeatedError(
          failure,
          classified.kind === "quota" ? "failed over to the next model" : "retried",
        );
      } catch (err) {
        if (err instanceof WarmTimeout) {
          this.ledger.record(undefined, err.usage ?? EMPTY_USAGE, Boolean(err.usage));
          return this.finish({
            output: err.text.trim(),
            attempts,
            sessionId: err.conversationId ?? conversationId,
            timedOut: true,
            finishedReason: err.finishedReason ?? "print_timeout",
            deniedActions: err.deniedActions ?? [],
            usage: err.usage ?? EMPTY_USAGE,
            usageKnown: Boolean(err.usage),
            numTurns: err.numTurns ?? 0,
            warm: true,
          });
        }
        if (err instanceof WarmUnavailable) {
          attempts.push(`warm session unavailable (${err.message}); ran a fresh agy process`);
        } else {
          // Post-send stream failures/cancellation carry unknown or observed
          // usage. Envelopes were recorded above; their NotRepeatedError wrapper
          // has no direct usage field, so they are not counted twice here.
          this.recordFailedSpend(undefined, err);
          throw err;
        }
      }
    }

    for (const [i, { model, effort }] of route.candidates.entries()) {
      // A model the caller named is tried whatever its cooldown says: the
      // cooldown may be stale or a false alarm, and the caller asked for it.
      const pinned = i === 0 && req.model !== undefined && req.modelOrigin !== "automatic";
      const cooling = model && !pinned ? await this.coolingFor(model) : undefined;
      if (cooling !== undefined) {
        attempts.push(`${model}: ${cooling}`);
        continue;
      }
      try {
        if (runId && !req.fanoutParent) {
          this.liveRuns.update(runId, {
            warm: false,
            ...(model ? { model } : {}),
            ...(effort ? { effort } : {}),
          });
        }
        return await this.runOnce(req, prompt, model, effort, attempts, route.note);
      } catch (err) {
        this.recordFailedSpend(model, err);
        const quota =
          err instanceof QuotaError || (err instanceof AgyFailure && err.policy.failover);
        if (!quota || !model) {
          if (
            err instanceof AgyFailure &&
            (err.kind === "network" || err.kind === "invalid_model")
          ) {
            throw new NotRepeatedError(err, "retried");
          }
          throw err;
        }
        // `failover` is granted to quota alone. A quota classified from stderr or
        // the envelope rather than the log is still an exhausted model: record
        // the cooldown (and shared quota-group siblings when exhausted), or every
        // later call re-burns it before failing over.
        const reset = err instanceof QuotaError ? err.resetSeconds : undefined;
        await this.recordQuotaCooldown(model, reset, (err as Error).message);
        throw new NotRepeatedError(err as Error, "failed over to the next model");
      }
    }

    throw new Error(
      `All candidate models are quota-exhausted or cooling down:\n` +
        `${attempts.map((a) => `- ${a}`).join("\n")}\n` +
        `Retry after the quota resets, or pass an explicit \`model\`.`,
    );
  }

  /** A failed run still spent tokens; the budget has to see them. */
  private recordFailedSpend(model: string | undefined, err: unknown): void {
    const failure = err as { usage?: AgyUsage; usageKnown?: boolean } | undefined;
    if (failure?.usage || failure?.usageKnown === false) {
      this.ledger.record(model, failure.usage ?? EMPTY_USAGE, failure.usageKnown !== false);
    }
  }

  private async runOnce(
    req: DelegationRequest,
    prompt: string,
    model: string | undefined,
    effort: Effort | undefined,
    attempts: string[],
    note: string | undefined,
  ): Promise<Delegation> {
    // A resident owns a presence lock and an in-memory history. Before a cold
    // continuation, stop it and wait for termination rather than branching history.
    if (req.conversationId) await this.warm.invalidate(req.conversationId);
    this.ledger.assertWithinBudget();
    const result = await runAgy(
      {
        prompt,
        cwd: req.cwd,
        ...(this.dirsFor(req).length ? { dirs: this.dirsFor(req) } : {}),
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
        ...(req.signal ? { signal: req.signal } : {}),
        env: this.childEnv(),
        ...(req.onProgress
          ? {
              onProgress: (p) =>
                req.onProgress?.({
                  ...p,
                  ...(model ? { model } : {}),
                }),
            }
          : {}),
        ...(this.confineFor(req) ? { confineTo: this.confineFor(req) } : {}),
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

    this.ledger.record(model, result.usage, result.usageKnown);
    this.rememberConversationModel(result.conversationId ?? req.conversationId, model);
    return this.finish({
      output: result.output,
      ...(model ? { model } : {}),
      attempts,
      ...(note ? { note } : {}),
      // No fallback to agy's global last-conversation cache: that file is keyed by
      // directory across the whole machine, so it hands back the user's own
      // interactive session, which follow_up would then read and append to.
      // A run that reports no conversation id simply has no resumable session.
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

  /**
   * Fans one prompt out to several models, or several prompts out to the
   * automatic route. Each leg goes through `run`, so the semaphore, cooldowns,
   * budget and depth guard all still apply.
   */
  async runMany(
    req: DelegationRequest,
    legs: FanoutLeg[],
    /** The caller listed the models itself, rather than taking the default council. */
    opts: { modelsChosen?: boolean } = {},
  ): Promise<{ label: string; delegation?: Delegation; error?: string }[]> {
    // Legs swallow their own errors, so the ask-once gate has to trip before
    // fan-out — unless the caller named the models, which is a choice. The
    // default council also names models, but nobody chose those.
    const chosen = req.model !== undefined || opts.modelsChosen === true;
    if (this.cfg.askModel && !this.prefs.load() && !chosen && !req.conversationId) {
      throw new ModelNotChosenError(await this.defaultChoice(), await this.models.available());
    }

    return executeFanout({
      req,
      legs,
      models: this.models,
      liveRuns: this.liveRuns,
      now: () => this.deps.now?.() ?? Date.now(),
      runLeg: (legReq) => this.run(legReq),
    });
  }
}
