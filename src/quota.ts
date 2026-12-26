import { CooldownClears, type CooldownGuard } from "./cooldown-clears.js";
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
const RESET_RE = /Resets in (\d+[dhms](?:\s*\d+[dhms])*)(?![a-z])/gi;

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

/** Prefer the terminal error, then stderr, then the latest valid retry-log reset. */
export function detectQuota(log: string, stderr = "", terminalError = ""): QuotaInfo | null {
  const sources = [terminalError, stderr, log];
  if (!sources.some((text) => QUOTA_RE.test(text))) return null;
  for (const text of sources) {
    let latest: QuotaInfo | undefined;
    for (const [, resetText] of text.matchAll(RESET_RE)) {
      const resetSeconds = parseResetDuration(resetText!);
      if (resetSeconds !== undefined) latest = { resetText, resetSeconds };
    }
    if (latest) return latest;
  }
  return { resetText: undefined, resetSeconds: undefined };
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

  /** A stall can trigger shutdown before agy reports its final reset. */
  withReset(info: QuotaInfo | null): QuotaError {
    if (info?.resetSeconds === undefined) return this;
    if (info.resetSeconds === this.resetSeconds && info.resetText === this.resetText) return this;
    const { resetText, resetSeconds, ...metadata } = this;
    return Object.assign(new QuotaError(this.model, info), metadata);
  }
}

export type CooldownSource = "estimate" | "model_backoff";

export interface CooldownClearOptions {
  /** A full group cannot overrule a terminal reset or its minimum burst backoff. */
  keepModelBackoffs?: boolean;
  /** Only clear cooldown records whose expiry exceeds `minUntilMs` (protects concurrent short backoffs). */
  minUntilMs?: number;
}

/**
 * Where cooldowns live between calls. The default keeps them in memory; the file
 * store shares them across every MCP client on the machine, so Claude Code and
 * Cursor do not each re-burn a call rediscovering the same 429.
 */
export interface CooldownStore {
  observe(): CooldownGuard;
  load(): Record<string, number>;
  /** `entries` is every live cooldown as of `now` (epoch ms); anything older has expired. */
  save(entries: Record<string, number>, now: number): void;
  /** Extend only the named model. Other clients may have cleared unrelated records. */
  record(
    model: string,
    until: number,
    now: number,
    source: CooldownSource,
    guard?: CooldownGuard,
  ): void;
  /** Removes recorded cooldowns for specific models (e.g. after quota refresh or a successful run). */
  clear(models: readonly string[], opts?: CooldownClearOptions, now?: number): void;
}

export class MemoryCooldownStore implements CooldownStore {
  private readonly clears = new CooldownClears();

  observe(): CooldownGuard {
    return this.clears.observe();
  }

  private readonly estimates = new Map<string, number>();
  private readonly backoffs = new Map<string, number>();

  load(): Record<string, number> {
    const entries = new Map(this.estimates);
    for (const [model, until] of this.backoffs) {
      entries.set(model, Math.max(entries.get(model) ?? 0, until));
    }
    return Object.fromEntries(entries);
  }

  save(entries: Record<string, number>): void {
    this.estimates.clear();
    this.backoffs.clear();
    for (const [model, until] of Object.entries(entries)) this.estimates.set(model, until);
  }

  record(
    model: string,
    until: number,
    now: number,
    source: CooldownSource,
    guard?: CooldownGuard,
  ): void {
    if (guard && !guard(model, until, source)) return;
    for (const records of [this.estimates, this.backoffs]) {
      for (const [key, expiry] of records) if (expiry <= now) records.delete(key);
    }
    const records = source === "model_backoff" ? this.backoffs : this.estimates;
    records.set(model, Math.max(records.get(model) ?? 0, until));
  }

  clear(models: readonly string[], opts?: CooldownClearOptions, now?: number): void {
    this.clears.clear(models, opts, now);
    const min = opts?.minUntilMs;
    for (const model of models) {
      if (min === undefined || (this.estimates.get(model) ?? 0) > min) this.estimates.delete(model);
      if (
        !opts?.keepModelBackoffs &&
        (min === undefined || (this.backoffs.get(model) ?? 0) > min)
      ) {
        this.backoffs.delete(model);
      }
    }
  }
}

export interface QuotaObservation {
  at: number;
  guard: CooldownGuard;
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

  observe(): QuotaObservation {
    return { at: this.now(), guard: this.store.observe() };
  }

  set(
    model: string,
    resetSeconds: number | undefined,
    source: CooldownSource = "estimate",
    observation?: QuotaObservation,
  ): void {
    const t = this.now();
    const duration = Number.isFinite(resetSeconds) ? resetSeconds! : DEFAULT_COOLDOWN_SEC;
    const until = (observation?.at ?? t) + Math.max(duration, MIN_COOLDOWN_SEC) * 1000;
    if (until > t) this.store.record(model, until, t, source, observation?.guard);
  }

  /** Clears recorded cooldowns for `models` once fresh quota or a live success proves they are ready. */
  clear(models: readonly string[], opts?: CooldownClearOptions): void {
    if (models.length) this.store.clear(models, opts, this.now());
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
