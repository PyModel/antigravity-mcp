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
  /** Epoch milliseconds when the selected relative reset was observed. */
  resetAt?: number;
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

function latestReset(text: string) {
  let latest: { resetText: string; resetSeconds: number; end: number } | undefined;
  for (const match of text.matchAll(RESET_RE)) {
    const resetText = match[1]!;
    const resetSeconds = parseResetDuration(resetText);
    if (resetSeconds !== undefined)
      latest = { resetText, resetSeconds, end: match.index + match[0].length };
  }
  return latest;
}

/** Source timestamps are independent of the clear guard captured before shutdown. */
export class QuotaResetTimes {
  log?: number;
  terminal?: number;
  private logExpiry?: number;
  private stderrSnapshot = "";
  private stderrStart = 0;
  private stderrEnds: { end: number; at: number }[] = [];

  constructor(readonly now: () => number = Date.now) {}

  // LogTail delivers complete lines, plus any final fragment at flush.
  observeLog(appended: string): void {
    const reset = latestReset(appended);
    if (!reset) return;
    this.log = this.now();
    // Active turn deadlines use wall time independently of the registry clock.
    this.logExpiry = Date.now() + reset.resetSeconds * 1000;
  }

  logResetPast(deadline: number): boolean {
    return this.logExpiry !== undefined && this.logExpiry > deadline;
  }

  observeTerminal(at = this.now()): void {
    this.terminal = at;
  }

  // Record offsets on growth and parse the bounded snapshot once at settlement.
  // A rolling stderr tail can change without growing once it reaches its cap.
  observeStderr(text: string, dropped = 0): void {
    if (dropped > this.stderrStart) {
      this.stderrEnds = this.stderrEnds.filter(({ end }) => end > dropped);
    } else {
      if (text === this.stderrSnapshot) return;
      if (text.length <= this.stderrSnapshot.length) this.stderrEnds = [];
    }
    if (text.length) this.stderrEnds.push({ end: dropped + text.length, at: this.now() });
    this.stderrStart = dropped;
    this.stderrSnapshot = text;
  }

  stderrAt(end: number): number | undefined {
    return this.stderrEnds.find((snapshot) => snapshot.end >= this.stderrStart + end)?.at;
  }
}

/** Prefer the terminal error, then stderr, then the latest valid retry-log reset. */
export function detectQuota(
  log: string,
  stderr = "",
  terminalError = "",
  times?: QuotaResetTimes,
): QuotaInfo | null {
  const sources = [
    [terminalError, "terminal"],
    [stderr, "stderr"],
    [log, "log"],
  ] as const;
  if (!sources.some(([text]) => QUOTA_RE.test(text))) return null;
  for (const [text, source] of sources) {
    const latest = latestReset(text);
    if (latest) {
      const { resetText, resetSeconds, end } = latest;
      const resetAt = source === "stderr" ? times?.stderrAt(end) : times?.[source];
      return { resetText, resetSeconds, ...(resetAt === undefined ? {} : { resetAt }) };
    }
  }
  return { resetText: undefined, resetSeconds: undefined };
}

export class QuotaError extends Error {
  readonly resetSeconds?: number;
  readonly resetText?: string;
  readonly resetAt?: number;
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
    this.resetAt = info.resetAt;
  }

  /** A stall can trigger shutdown before agy reports its final reset. */
  withReset(info: QuotaInfo | null): QuotaError {
    if (info?.resetSeconds === undefined) return this;
    if (
      info.resetSeconds === this.resetSeconds &&
      info.resetText === this.resetText &&
      info.resetAt === this.resetAt
    )
      return this;
    const { resetText, resetSeconds, resetAt, ...metadata } = this;
    return Object.assign(new QuotaError(this.model, info), metadata);
  }
}

export type CooldownSource = "estimate" | "model_backoff";
/** Routing also avoids direct local resets awaiting verification after a cache outage. */
export type CooldownView = CooldownSource | "routing";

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
  /** Select a view before taking the latest expiry for each model. */
  load(view?: CooldownView): Record<string, number>;
  /** `entries` is every live cooldown as of `now` (epoch ms); anything older has expired. */
  save(entries: Record<string, number>, now: number): void;
  /** Extend only the named model. Other clients may have cleared unrelated records. */
  record(
    model: string,
    until: number,
    now: number,
    source: CooldownSource,
    guard?: CooldownGuard,
    /** Make the record visible locally, but return a callback for disk publication. */
    defer?: boolean,
  ): void | ((now?: number) => void);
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

  load(view?: CooldownView): Record<string, number> {
    if (view === "estimate") return Object.fromEntries(this.estimates);
    if (view === "model_backoff") return Object.fromEntries(this.backoffs);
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
  /** A relative reset can precede or follow the failure that starts direct backoff. */
  resetAt?: number;
  guard: CooldownGuard;
}

export class CooldownRegistry {
  constructor(
    private readonly store: CooldownStore = new MemoryCooldownStore(),
    private now: () => number = Date.now,
  ) {}

  /** Entries that have not yet expired, as model -> epoch ms. */
  private live(view?: CooldownView): Record<string, number> {
    const t = this.now();
    return Object.fromEntries(
      Object.entries(this.store.load(view)).filter(([, until]) => until > t),
    );
  }

  observe(): QuotaObservation {
    return { at: this.now(), guard: this.store.observe() };
  }

  resetTimes(): QuotaResetTimes {
    return new QuotaResetTimes(this.now);
  }

  set(
    model: string,
    resetSeconds: number | undefined,
    source: CooldownSource = "estimate",
    observation?: QuotaObservation,
    defer = false,
  ): (() => void) | undefined {
    const t = this.now();
    const duration = Number.isFinite(resetSeconds) ? resetSeconds! : DEFAULT_COOLDOWN_SEC;
    const failedAt = observation?.at ?? t;
    const resetAt = observation?.resetAt ?? failedAt;
    let until = resetAt + Math.max(duration, MIN_COOLDOWN_SEC) * 1000;
    if (source === "model_backoff") until = Math.max(until, failedAt + MIN_COOLDOWN_SEC * 1000);
    if (until > t) {
      const publish = this.store.record(model, until, t, source, observation?.guard, defer);
      if (publish) return () => publish(this.now());
    }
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

  /** Status uses the default view. Reconciliation only considers estimates. */
  active(view?: CooldownView): { model: string; secondsLeft: number }[] {
    const t = this.now();
    return Object.entries(this.live(view))
      .map(([model, until]) => ({ model, secondsLeft: Math.round((until - t) / 1000) }))
      .sort((a, b) => b.secondsLeft - a.secondsLeft);
  }
}
