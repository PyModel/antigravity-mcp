import type { AgyUsage, DeniedAction } from "./envelope.js";
import type { AgyErrorDetails } from "./failure.js";

/**
 * Terminal quota detection and cooldown tracking for later requests.
 * Current CLIs surface structured failures; older versions also need the log
 * signal. An intermediate 429 does not terminate the CLI's native retry loop.
 */

export const DEFAULT_COOLDOWN_SEC = 15 * 60;

/**
 * The shortest cooldown recorded. "Resets in 0s" is a reset racing the error,
 * and a zero cooldown sent the very next call straight back into the same 429.
 */
export const MIN_COOLDOWN_SEC = 60;

/**
 * The one place a 429 is recognised.
 *
 * It is deliberately broader than the exact string agy 1.2.x emits
 * ("RESOURCE_EXHAUSTED (code 429)"). A wording change upstream must not
 * silently switch cooldowns off. `failure.ts` classifies stderr with this same
 * pattern rather than a second, differently-worded copy of it.
 *
 * Broad, but never a bare number: "read 429 bytes" or "handler.go:429" is not
 * exhaustion. A 429 counts only with a status word beside it.
 */
export const QUOTA_RE =
  /RESOURCE_EXHAUSTED|ResourceExhausted|\b(?:code|status|HTTP)[\s:=]*429\b|\b429 Too Many Requests\b|quota (?:exceeded|reached|exhausted)|\b(?:5-hour|five-hour|weekly)\s+(?:usage\s+)?limit\s+(?:reached|exceeded|exhausted)\b|\bhit your (?:5-hour|five-hour|weekly) (?:usage )?limit\b/im;

/**
 * Requires at least one component, so an unparseable duration reports itself as
 * unknown instead of matching the empty string and being read as "no reset".
 * Days and optional spaces are included: agy emits both compact ("1d2h30m")
 * and spaced ("3d 4h 5m") reset durations. The trailing lookahead keeps a unit
 * from being read off a longer word: "45ms" is not 45 minutes (QUO-1).
 */
const RESET_RE = /Resets in (\d+[dhms](?:\s*\d+[dhms])*)(?![a-z])/i;

export interface QuotaInfo {
  resetText?: string;
  resetSeconds?: number;
}

const UNIT_SECONDS: Record<string, number> = { d: 86_400, h: 3600, m: 60, s: 1 };

/**
 * Sums `<n><unit>` parts in any order ("2h30m", "30m 2h", "3d 4h 5m"). Text that
 * is not made only of such parts, or that repeats a unit, is unknown. Any shape
 * RESET_RE captures therefore parses, rather than silently falling back to the
 * default cooldown (QUO-1).
 */
export function parseResetDuration(text: string): number | undefined {
  const trimmed = text.trim();
  if (!/^(?:\d+[dhms]\s*)+$/i.test(trimmed)) return undefined;
  const seen = new Set<string>();
  let seconds = 0;
  for (const [, n, unit] of trimmed.matchAll(/(\d+)([dhms])/gi)) {
    const u = unit!.toLowerCase();
    if (seen.has(u)) return undefined;
    seen.add(u);
    seconds += Number(n) * UNIT_SECONDS[u]!;
  }
  return Number.isFinite(seconds) ? seconds : undefined;
}

export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  let out = "";
  if (h) out += `${h}h`;
  if (m) out += `${m}m`;
  if (sec || !out) out += `${sec}s`;
  return out;
}

export function detectQuota(log: string): QuotaInfo | null {
  if (!QUOTA_RE.test(log)) return null;
  const reset = RESET_RE.exec(log)?.[1];
  const resetSeconds = reset ? parseResetDuration(reset) : undefined;
  return { resetText: resetSeconds !== undefined ? reset : undefined, resetSeconds };
}

export class QuotaError extends Error {
  readonly resetSeconds?: number;
  readonly resetText?: string;
  /** Tokens the exhausted run still spent, when agy reported them. */
  usage?: AgyUsage;
  usageKnown?: boolean;
  details?: AgyErrorDetails;
  partialOutput?: string;
  conversationId?: string;
  finishedReason?: string;
  numTurns?: number;
  deniedActions?: DeniedAction[];
  structuredOutput?: unknown;

  constructor(
    readonly model: string | undefined,
    info: QuotaInfo,
  ) {
    const who = model ?? "agy's default model";
    const when = info.resetText ? ` Quota resets in ${info.resetText}.` : "";
    super(
      `Quota exhausted for ${who} (RESOURCE_EXHAUSTED 429).${when} ` +
        "agy_status (or `agy usage`) shows the account quota left for each model group.",
    );
    this.name = "QuotaError";
    this.resetSeconds = info.resetSeconds;
    this.resetText = info.resetText;
  }
}

/**
 * Where cooldowns live between calls. The default keeps them in memory; the file
 * store shares them across every MCP client on the machine, so Claude Code and
 * Cursor do not each re-burn a call rediscovering the same 429.
 */
export interface CooldownClearOptions {
  /** Only clear cooldown records whose expiry exceeds `minUntilMs` (protects concurrent short backoffs). */
  minUntilMs?: number;
}

export interface CooldownStore {
  load(): Record<string, number>;
  /** `entries` is every live cooldown as of `now` (epoch ms); anything older has expired. */
  save(entries: Record<string, number>, now: number): void;
  /** Removes recorded cooldowns for specific models (e.g. after quota refresh or a successful run). */
  clear?(models: readonly string[], opts?: CooldownClearOptions): void;
}

export class MemoryCooldownStore implements CooldownStore {
  private entries: Record<string, number> = {};
  load(): Record<string, number> {
    return { ...this.entries };
  }
  save(entries: Record<string, number>): void {
    this.entries = { ...entries };
  }
  clear(models: readonly string[], opts?: CooldownClearOptions): void {
    const min = opts?.minUntilMs;
    for (const model of models) {
      if (min === undefined || (this.entries[model] ?? 0) > min) delete this.entries[model];
    }
  }
}

export class CooldownRegistry {
  constructor(
    private readonly store: CooldownStore = new MemoryCooldownStore(),
    private now: () => number = Date.now,
  ) {}

  /** Entries that have not yet expired, as model -> epoch ms. */
  private live(): Record<string, number> {
    const t = this.now();
    return Object.fromEntries(Object.entries(this.store.load()).filter(([, until]) => until > t));
  }

  set(model: string, resetSeconds: number | undefined): void {
    const entries = this.live();
    const t = this.now();
    const duration = Number.isFinite(resetSeconds) ? resetSeconds! : DEFAULT_COOLDOWN_SEC;
    entries[model] = Math.max(entries[model] ?? 0, t + Math.max(duration, MIN_COOLDOWN_SEC) * 1000);
    this.store.save(entries, t);
  }

  /** Clears recorded cooldowns for `models` once fresh quota or a live success proves they are ready. */
  clear(models: readonly string[], opts?: CooldownClearOptions): void {
    if (models.length === 0) return;
    if (this.store.clear) {
      this.store.clear(models, opts);
      return;
    }
    const min = opts?.minUntilMs;
    const remove = new Set(models);
    const entries = this.live();
    let changed = false;
    for (const key of Object.keys(entries)) {
      if (remove.has(key) && (min === undefined || (entries[key] ?? 0) > min)) {
        delete entries[key];
        changed = true;
      }
    }
    if (changed) this.store.save(entries, this.now());
  }

  // Own keys only: an inherited name such as "toString" is not a cooldown (QUO-5).
  cooling(model: string): boolean {
    return Object.hasOwn(this.live(), model);
  }

  describe(model: string): string {
    const live = this.live();
    const until = Object.hasOwn(live, model) ? live[model] : undefined;
    return formatDuration(until === undefined ? 0 : (until - this.now()) / 1000);
  }

  /** Every active cooldown, for the status tool. */
  active(): { model: string; secondsLeft: number }[] {
    const t = this.now();
    return Object.entries(this.live())
      .map(([model, until]) => ({ model, secondsLeft: Math.round((until - t) / 1000) }))
      .sort((a, b) => b.secondsLeft - a.secondsLeft);
  }
}
