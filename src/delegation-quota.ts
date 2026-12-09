import { listAgents, type Capabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import type { ModelRegistry } from "./models.js";
import {
  exhaustedGroupFor,
  formatUntil,
  groupSiblingsFor,
  readAccountQuota,
  USAGE_MIN_VERSION,
  versionAtLeast,
  type AccountQuota,
} from "./account-quota.js";
import type { CooldownRegistry } from "./quota.js";
import type { DelegationDeps } from "./delegation-types.js";

const ACCOUNT_QUOTA_TTL_MS = 60_000;
const AGENTS_TTL_MS = 60_000;
const GROUP_LIMIT_RE = /\b(?:5-hour|five-hour|weekly)\s+(?:usage\s+)?limit\b/i;

/**
 * Account-level inventory the Delegator consults before and after a run: the
 * `agy usage` quota snapshot (60s TTL, single-flight), configured `agy agents`,
 * and the per-model/per-group cooldowns derived from both.
 */
export class QuotaInventory {
  private quotaCache?: { value: AccountQuota; freshUntil: number };
  private quotaPending?: Promise<AccountQuota>;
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

  /**
   * The account-wide quota `agy usage` reports, for the status tool. Costs no
   * model quota, and never throws: an unavailable quota carries its reason.
   * Reuses a 60s TTL cache unless `forceRefresh` is set or an injected fake is used.
   */
  async accountQuota(forceRefresh = false): Promise<AccountQuota> {
    if (this.deps.accountQuota) {
      const value = await this.deps.accountQuota();
      this.quotaCache = { value, freshUntil: this.now() + ACCOUNT_QUOTA_TTL_MS };
      return value;
    }
    if (this.caps.notInstalled) {
      return { available: false, reason: "agy is not installed" };
    }
    const now = this.now();
    if (!forceRefresh && this.quotaCache && now < this.quotaCache.freshUntil) {
      return this.quotaCache.value;
    }
    const value = await readAccountQuota(this.cfg.agyPath, this.caps.version);
    this.quotaCache = { value, freshUntil: this.now() + ACCOUNT_QUOTA_TTL_MS };
    return value;
  }

  /** Zero-spawn read of the last cached account quota snapshot (for live UI polling). */
  lastAccountQuota(): AccountQuota | null {
    return this.quotaCache?.value ?? null;
  }

  private async cachedAccountQuota(forceRefresh = false): Promise<AccountQuota | undefined> {
    if (!this.deps.accountQuota && !versionAtLeast(this.caps.version, USAGE_MIN_VERSION)) {
      return undefined;
    }
    const now = this.now();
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
    const available = await this.models.available();
    const row = available?.find((item) => item.id === model);
    const aliases = new Set([model]);
    if (row && available?.filter((item) => item.name === row.name).length === 1) {
      aliases.add(row.name);
    }
    // The shared group comes first: it names the cause, and a model's own cooldown
    // is usually just that group's exhaustion recorded per model.
    if (available) {
      const quota = await this.cachedAccountQuota();
      const exhausted = quota ? exhaustedGroupFor(model, available, quota, this.now()) : undefined;
      if (exhausted) {
        const when =
          exhausted.resetSeconds !== undefined
            ? `, ${formatUntil(exhausted.resetSeconds, this.now())}`
            : "";
        return `shared quota group "${exhausted.groupName}" exhausted${when}`;
      }
    }
    const longest = this.cooldowns.active().find((entry) => aliases.has(entry.model));
    if (longest) {
      const span = this.cooldowns.describe(longest.model);
      return `quota cooldown, ${formatUntil(longest.secondsLeft, this.now(), span)}`;
    }
    return undefined;
  }

  /** Cools `model`, and its quota-group siblings when the group is exhausted or the error names a group limit. */
  async recordQuotaCooldown(
    model: string,
    resetSeconds: number | undefined,
    errorMessage: string,
  ): Promise<void> {
    this.cooldowns.set(model, resetSeconds);
    const available = await this.models.available();
    if (!available) return;
    const quota = await this.cachedAccountQuota(true);
    if (!quota?.available) return;
    const group = groupSiblingsFor(model, available, quota, this.now());
    if (group && (group.exhausted || GROUP_LIMIT_RE.test(errorMessage))) {
      const duration = resetSeconds ?? group.resetSeconds;
      for (const sibling of group.siblings) this.cooldowns.set(sibling, duration);
    }
  }
}
