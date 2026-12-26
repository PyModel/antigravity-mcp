import { listAgents, type Capabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import type { ModelInfo, ModelRegistry } from "./models.js";
import {
  exhaustedGroupFor,
  formatUntil,
  fullQuotaModels,
  groupSiblingsFor,
  readAccountQuota,
  USAGE_MIN_VERSION,
  versionAtLeast,
  type AccountQuota,
} from "./account-quota.js";
import {
  formatDuration,
  MIN_COOLDOWN_SEC,
  type CooldownRegistry,
  type QuotaObservation,
} from "./quota.js";
import type { DelegationDeps } from "./delegation-types.js";

const ACCOUNT_QUOTA_TTL_MS = 60_000;
/** Short TTL for failed probes so a transient timeout does not stick for 60s. */
const ACCOUNT_QUOTA_ERROR_TTL_MS = 5_000;
const AGENTS_TTL_MS = 60_000;
const GROUP_LIMIT_RE = /\b(?:5-hour|five-hour|weekly)\s+(?:usage\s+)?limit\b/i;
/** The longest native metadata timeout is 30s for `agy models`. */
const ROUTING_HANDOFF_MS = 30_000;

interface QuotaFailure {
  model: string;
  resetSeconds?: number;
  namesGroupLimit: boolean;
  observation: QuotaObservation;
}

interface QuotaBudget {
  signal?: AbortSignal;
  remainingMs: () => number;
}

/**
 * Account-level inventory the Delegator consults before and after a run: the
 * `agy usage` quota snapshot (60s TTL, single-flight), configured `agy agents`,
 * and the per-model/per-group cooldowns derived from both.
 */
export class QuotaInventory {
  private quotaCache?: { generation: number; value: AccountQuota; freshUntil: number };
  private quotaPending?: { generation: number; promise: Promise<AccountQuota> };
  private quotaGeneration = 0;
  private agentsCache?: { value: string[]; freshUntil: number };

  constructor(
    private readonly cfg: Config,
    private caps: Capabilities,
    private readonly models: ModelRegistry,
    private readonly cooldowns: CooldownRegistry,
    private readonly deps: DelegationDeps,
  ) {}

  updateCapabilities(caps: Capabilities): void {
    this.caps = caps;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Discards cached and in-flight quota snapshots so late probes cannot overwrite newer state. */
  invalidateQuota(): void {
    this.quotaCache = undefined;
    this.quotaPending = undefined;
    this.quotaGeneration++;
  }

  /**
   * The account-wide quota `agy usage` reports, for the status tool. Costs no
   * model quota, and never throws: an unavailable quota carries its reason.
   * Reuses a 60s TTL cache (5s on unavailable probes) and shares in-flight reads
   * unless `forceRefresh` is set; `forceRefresh` also invalidates cached models.
   */
  accountQuota(forceRefresh = false): Promise<AccountQuota> {
    if (forceRefresh) this.models.invalidate();
    return this.fetchAccountQuota(forceRefresh, "status");
  }

  private fetchAccountQuota(
    forceRefresh: boolean,
    source: "status" | "routing",
  ): Promise<AccountQuota> {
    if (!this.deps.accountQuota && this.caps.notInstalled) {
      return Promise.resolve({ available: false, reason: "agy is not installed" });
    }
    const now = this.now();
    if (!forceRefresh && this.quotaCache && now < this.quotaCache.freshUntil) {
      return Promise.resolve(this.quotaCache.value);
    }
    if (!forceRefresh && this.quotaPending) {
      return this.quotaPending.promise;
    }
    const generation = ++this.quotaGeneration;
    let settled = false;
    const promise = (async (): Promise<AccountQuota> => {
      try {
        const value = this.deps.accountQuota
          ? await this.deps.accountQuota()
          : await readAccountQuota(this.cfg.agyPath, this.caps.version);
        if (this.quotaGeneration !== generation) {
          return this.lastAccountQuota() ?? value;
        }
        const ttlMs = value.available ? ACCOUNT_QUOTA_TTL_MS : ACCOUNT_QUOTA_ERROR_TTL_MS;
        this.quotaCache = { generation, value, freshUntil: this.now() + ttlMs };
        await this.reconcileWithQuota(value, generation, source);
        return value;
      } finally {
        settled = true;
        if (this.quotaPending?.generation === generation) {
          this.quotaPending = undefined;
        }
      }
    })();
    if (!settled) this.quotaPending = { generation, promise };
    return promise;
  }

  /**
   * A full account bucket clears old estimates. A short burst backoff or an
   * explicit model reset stays in force until expiry or a successful call.
   */
  private async reconcileWithQuota(
    quota: AccountQuota,
    generation: number,
    source: "status" | "routing",
  ): Promise<void> {
    if (!quota.available) return;
    const estimates = this.cooldowns.active("estimate");
    // A status refresh also replaces the listing used by a pending routing handoff.
    if (
      !estimates.length &&
      (source === "routing" || !this.cooldowns.active("model_backoff").length)
    )
      return;
    const available =
      source === "routing" ? this.models.settledListing() : await this.models.available();
    if (!available || generation !== this.quotaGeneration) return;
    const full = new Set(fullQuotaModels(available, quota, this.now()));
    const stale = estimates
      .filter((entry) => entry.secondsLeft > MIN_COOLDOWN_SEC && full.has(entry.model))
      .map((entry) => entry.model);
    if (stale.length > 0) {
      this.cooldowns.clear(stale, {
        keepModelBackoffs: true,
        minUntilMs: this.now() + MIN_COOLDOWN_SEC * 1000,
      });
    }
  }

  /** Clears a model ID's own cooldown after a live success (leaves legacy display-label overrides to quota reconciliation). */
  clearModelCooldown(model: string): void {
    this.cooldowns.clear([model]);
  }

  /** Zero-spawn read of the last fresh cached account quota snapshot (for live UI polling). */
  lastAccountQuota(): AccountQuota | null {
    return this.quotaCache && this.now() < this.quotaCache.freshUntil
      ? this.quotaCache.value
      : null;
  }

  /** A prior snapshot can still be displayed while a refresh owns routing. */
  private routingQuota(): AccountQuota | null {
    return this.quotaCache?.generation === this.quotaGeneration ? this.lastAccountQuota() : null;
  }

  private async cachedAccountQuota(forceRefresh = false): Promise<AccountQuota | undefined> {
    if (!this.deps.accountQuota && !versionAtLeast(this.caps.version, USAGE_MIN_VERSION)) {
      return undefined;
    }
    try {
      return await this.fetchAccountQuota(forceRefresh, "routing");
    } catch {
      return undefined;
    }
  }

  /** Configured `agy agents` names, or empty when unavailable/older CLI. */
  async availableAgents(forceRefresh = false): Promise<string[]> {
    if (this.deps.listAgents) return this.deps.listAgents();
    if (this.caps.notInstalled || !this.caps.has("--agent")) return [];
    const now = this.now();
    if (!forceRefresh && this.agentsCache && now < this.agentsCache.freshUntil) {
      return this.agentsCache.value;
    }
    const value = await listAgents(this.cfg.agyPath);
    this.agentsCache = { value, freshUntil: this.now() + AGENTS_TTL_MS };
    return value;
  }

  /** Why `model` should be skipped right now (own cooldown or exhausted group), if at all. */
  async coolingFor(model: string): Promise<string | undefined> {
    const listed = await this.models.available();
    const quota = listed ? await this.cachedAccountQuota() : undefined;
    const available = this.models.settledListing();
    const row = available?.find((item) => item.id === model);
    const aliases = new Set([model]);
    if (row && available?.filter((item) => item.name === row.name).length === 1) {
      aliases.add(row.name);
    }
    // The shared group comes first: it names the cause, and a model's own cooldown
    // is usually just that group's exhaustion recorded per model.
    // While a refresh runs, the last fresh answer still counts: it is what is known now.
    if (available && quota && quota === this.lastAccountQuota()) {
      const exhausted = exhaustedGroupFor(model, available, quota, this.now());
      if (exhausted) {
        const when =
          exhausted.resetSeconds !== undefined
            ? `, ${formatUntil(exhausted.resetSeconds, this.now())}`
            : "";
        return `shared quota group "${exhausted.groupName}" exhausted${when}`;
      }
    }
    const longest = this.cooldowns.active("routing").find((entry) => aliases.has(entry.model));
    if (longest) {
      const span = formatDuration(longest.secondsLeft);
      return `quota cooldown, ${formatUntil(longest.secondsLeft, this.now(), span)}`;
    }
    return undefined;
  }

  resetTimes() {
    return this.cooldowns.resetTimes();
  }

  observeQuota(): QuotaObservation {
    return this.cooldowns.observe();
  }

  /** Block this model locally before a plan checks whether the workspace changed. */
  beginQuotaCooldown(
    model: string,
    resetSeconds: number | undefined,
    errorMessage: string,
    observation = this.observeQuota(),
    defer = false,
  ) {
    const publish = this.cooldowns.set(
      model,
      resetSeconds ?? MIN_COOLDOWN_SEC,
      "model_backoff",
      observation,
      defer,
    );
    const failure = {
      model,
      resetSeconds,
      namesGroupLimit: GROUP_LIMIT_RE.test(errorMessage),
      observation,
    };
    return { publish, refresh: (budget?: QuotaBudget) => this.refreshCooldowns(failure, budget) };
  }

  recordQuotaCooldown(
    model: string,
    resetSeconds: number | undefined,
    errorMessage: string,
    budget?: QuotaBudget,
    observation = this.observeQuota(),
  ): Promise<void> {
    return this.beginQuotaCooldown(model, resetSeconds, errorMessage, observation).refresh(budget);
  }

  private async refreshCooldowns(failure: QuotaFailure, budget?: QuotaBudget): Promise<void> {
    const { signal, remainingMs } = budget ?? {};
    const expired = () => signal?.aborted || (remainingMs && remainingMs() <= 0);
    if (expired()) return;
    const stopped = Symbol();
    let stop!: () => void;
    const cutoff = new Promise<typeof stopped>((resolve) => {
      stop = () => resolve(stopped);
    });
    signal?.addEventListener("abort", stop, { once: true });
    const timer = remainingMs
      ? setTimeout(stop, Math.min(remainingMs(), 2_147_483_647))
      : undefined;
    try {
      const listing = this.models.available({ restartOnInvalidation: false });
      const available = await Promise.race([listing, cutoff]);
      if (available !== stopped && !expired()) {
        const usage = available
          ? this.newestQuota(this.cachedAccountQuota(true))
          : { quota: undefined };
        const answer = await Promise.race([usage, cutoff]);
        if (answer !== stopped && !expired()) {
          if (answer) this.publishCooldowns(failure, answer.quota, "attempt");
          return;
        }
      }
      void this.finishRouting(failure, listing);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  /** The usage read that counts now: the one under way, or else its fresh answer. */
  private currentRead(): Promise<AccountQuota> | AccountQuota | null {
    return this.quotaPending?.promise ?? this.routingQuota();
  }

  /**
   * The answer of `read`, or of the read that replaced it meanwhile: a second failure starts
   * a read of its own, which counts for the first one too. Undefined once invalidated.
   */
  private async newestQuota(
    read: Promise<AccountQuota | undefined> | AccountQuota | null,
  ): Promise<{ quota?: AccountQuota } | undefined> {
    while (read) {
      const generation = this.quotaGeneration;
      const quota = await Promise.resolve(read).catch(() => undefined);
      if (generation === this.quotaGeneration) return { quota };
      read = this.currentRead();
    }
    return undefined;
  }

  /** Routing owns already-issued reads after the request stops waiting. */
  private async finishRouting(
    failure: QuotaFailure,
    listing: Promise<ModelInfo[] | null>,
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
      // Never start another probe. A newer status refresh may have superseded
      // this attempt's usage read, or supplied it while listing was pending.
      const usage = this.currentRead();
      if (!usage) return;
      const result = await Promise.race([
        Promise.all([this.newestQuota(usage), listing]),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), ROUTING_HANDOFF_MS).unref();
        }),
      ]);
      const answer = result?.[0];
      if (answer) this.publishCooldowns(failure, answer.quota, "handoff");
    } catch {
      // The original failure is final. A failed shared read leaves its direct backoff intact.
    } finally {
      clearTimeout(timer);
    }
  }

  private publishCooldowns(
    { model, resetSeconds, namesGroupLimit, observation }: QuotaFailure,
    quota: AccountQuota | undefined,
    source: "attempt" | "handoff",
  ): void {
    if (quota?.available && quota !== this.routingQuota()) return;
    // A concurrent status refresh may have replaced the original listing.
    const available = this.models.settledListing();
    const evaluatedAt = this.now();
    const group =
      available && quota?.available
        ? groupSiblingsFor(model, available, quota, evaluatedAt)
        : undefined;
    // No reset and full quota mean a burst/RPM limit. Keep the brief direct backoff (I16).
    if (group && !group.exhausted && group.full && resetSeconds === undefined) return;
    if (source === "attempt" && resetSeconds === undefined)
      this.cooldowns.set(model, undefined, "estimate", observation);
    if (group && (group.exhausted || namesGroupLimit)) {
      const duration = resetSeconds ?? group.resetSeconds;
      // Group seconds come from an absolute reset evaluated after the probe.
      const origin =
        resetSeconds === undefined && group.resetSeconds !== undefined
          ? { ...observation, at: evaluatedAt }
          : observation;
      for (const sibling of group.siblings)
        this.cooldowns.set(sibling, duration, "estimate", origin);
    }
  }
}
