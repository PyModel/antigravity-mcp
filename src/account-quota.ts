import { runWithTreeTimeout } from "./agy-process.js";
import type { ModelInfo } from "./models.js";
/**
 * The account-wide quota `agy usage` reports (agy >= 1.5.22): the same check as
 * `agy -p "/usage"`, answered without starting a conversation or spending quota.
 *
 * Models share these limits by group, so a group at 0% means every model in it
 * is exhausted until the reset, whatever the per-model cooldowns say.
 */
export const USAGE_MIN_VERSION = "1.5.22";

export interface QuotaBucket {
  /** "Weekly Limit Remaining", "Five Hour Limit Remaining", … */
  name: string;
  /** "weekly", "5h", … */
  window?: string;
  /** 0..1, or undefined when agy reported no figure. */
  remainingFraction?: number;
  /** ISO timestamp of the next refresh. */
  resetTime?: string;
  /** agy reports a limit that does not currently apply as disabled. */
  disabled: boolean;
}

export interface QuotaGroup {
  name: string;
  /** agy's own sentence naming the models in the group. */
  description?: string;
  buckets: QuotaBucket[];
}

export type AccountQuota =
  { available: true; groups: QuotaGroup[] } | { available: false; reason: string };

const SEMVER_RE = /(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;
const NUMERIC_ID_RE = /^[0-9]+$/;

function comparePrerelease(a: string[], b: string[]): number {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNum = NUMERIC_ID_RE.test(x);
    const yNum = NUMERIC_ID_RE.test(y);
    if (xNum && yNum) {
      const diff = Number(x) - Number(y);
      if (diff !== 0) return diff < 0 ? -1 : 1;
      continue;
    }
    if (xNum !== yNum) return xNum ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** True when `version` (e.g. "1.5.22", "agy 1.6.0-beta") is at least `min`. */
export function versionAtLeast(version: string, min: string): boolean {
  const parse = (v: string) => {
    const m = SEMVER_RE.exec(v);
    if (!m) return undefined;
    return {
      core: [Number(m[1]), Number(m[2]), Number(m[3])] as const,
      pre: m[4] ? m[4].split(".") : undefined,
    };
  };
  const have = parse(version);
  const need = parse(min);
  if (!have || !need) return false;
  for (let i = 0; i < 3; i++) {
    if (have.core[i]! !== need.core[i]!) return have.core[i]! > need.core[i]!;
  }
  if (!have.pre && !need.pre) return true;
  if (have.pre && !need.pre) return false;
  if (!have.pre && need.pre) return true;
  return comparePrerelease(have.pre!, need.pre!) >= 0;
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const asString = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

function bucketOf(raw: unknown): QuotaBucket | undefined {
  const b = asRecord(raw);
  const name = asString(b?.name);
  if (!b || !name) return undefined;
  const fraction = typeof b.remaining_fraction === "number" ? b.remaining_fraction : undefined;
  return {
    name,
    ...(asString(b.window) ? { window: asString(b.window) } : {}),
    ...(fraction !== undefined && Number.isFinite(fraction)
      ? { remainingFraction: Math.min(1, Math.max(0, fraction)) }
      : {}),
    ...(asString(b.reset_time) ? { resetTime: asString(b.reset_time) } : {}),
    disabled: b.disabled === true,
  };
}

function decodeUsageEnvelope(stdout: string): Record<string, unknown> | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch {
    // Fall through to scan past any preamble lines printed before the JSON envelope.
  }
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    try {
      const candidate = asRecord(JSON.parse(line));
      if (candidate && (candidate.status !== undefined || candidate.command !== undefined)) {
        return candidate;
      }
    } catch {
      // May be the start of a multi-line pretty-printed JSON object; try parsing to EOF below.
    }
  }
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.trimStart().startsWith("{")) continue;
    try {
      const candidate = asRecord(JSON.parse(lines.slice(i).join("\n").trim()));
      if (candidate && (candidate.status !== undefined || candidate.command !== undefined)) {
        return candidate;
      }
    } catch {
      // Keep scanning upward for an outer opening brace.
    }
  }
  return undefined;
}

/**
 * Reads the JSON `agy usage --json` prints: an envelope whose
 * `command.data.groups` carries the structured quota. Returns undefined for
 * anything else, so a changed format degrades to "unavailable", never to a
 * wrong figure.
 */
export function parseAccountQuota(stdout: string): AccountQuota | undefined {
  const envelope = decodeUsageEnvelope(stdout);
  if (!envelope) return undefined;
  if (envelope.status !== undefined && envelope.status !== "SUCCESS") {
    const why =
      asString(envelope.error) ?? asString(envelope.response) ?? `status ${envelope.status}`;
    return { available: false, reason: why.trim() };
  }
  const groups = asRecord(asRecord(envelope.command)?.data)?.groups;
  if (!Array.isArray(groups)) return undefined;
  const parsed: QuotaGroup[] = [];
  for (const raw of groups) {
    const g = asRecord(raw);
    const name = asString(g?.name);
    if (!g || !name) continue;
    const buckets = Array.isArray(g.buckets)
      ? g.buckets.map(bucketOf).filter((b): b is QuotaBucket => b !== undefined)
      : [];
    parsed.push({
      name,
      ...(asString(g.description) ? { description: asString(g.description) } : {}),
      buckets,
    });
  }
  return { available: true, groups: parsed };
}

export type UsageExec = (
  args: string[],
) => Promise<{ stdout: string; stderr: string; code: number | null }>;

const realExec =
  (agyPath: string): UsageExec =>
  (args) =>
    runWithTreeTimeout(agyPath, args, {
      timeoutMs: 15_000,
      maxBuffer: 1024 * 1024,
      label: `agy ${args[0] ?? "usage"}`,
    }).then(
      ({ stdout, stderr }) => ({ stdout, stderr, code: 0 }),
      (err: { code?: unknown; stdout?: string; stderr?: string; message?: string }) => ({
        stdout: String(err.stdout ?? ""),
        stderr: String(err.stderr || err.message || ""),
        code: typeof err.code === "number" ? err.code : null,
      }),
    );

/**
 * Runs `agy usage --json`. Never throws: the status tool reports why the quota
 * is unavailable (an older agy, an API-key session with no account quota, no
 * sign-in) instead of failing as a whole.
 */
export async function readAccountQuota(
  agyPath: string,
  version: string,
  exec: UsageExec = realExec(agyPath),
): Promise<AccountQuota> {
  if (!versionAtLeast(version, USAGE_MIN_VERSION)) {
    return {
      available: false,
      reason: `agy ${version} has no \`agy usage\` (added in ${USAGE_MIN_VERSION}); run \`agy -p "/usage"\` instead`,
    };
  }
  try {
    const { stdout, stderr, code } = await exec(["usage", "--json"]);
    const parsed = parseAccountQuota(stdout);
    if (parsed) return parsed;
    const why = stderr.trim().split("\n")[0] || stdout.trim().split("\n")[0];
    return {
      available: false,
      reason: why
        ? `\`agy usage --json\` exited ${code ?? "abnormally"}: ${why}`
        : `\`agy usage --json\` printed no quota (exit ${code ?? "abnormal"})`,
    };
  } catch (err) {
    return { available: false, reason: (err as Error).message };
  }
}

function bucketLabel(b: QuotaBucket): string {
  if (b.window === "weekly") return "weekly";
  if (b.window === "5h") return "5-hour";
  return b.window ?? b.name.replace(/\s*Limit Remaining$/i, "").toLowerCase();
}

/** "3d 4h 5m left (until 2026-12-12T08:00:00.000Z)", for a wait `seconds` long from `now`. */
export function formatUntil(seconds: number, now: number, span = formatSpan(seconds)): string {
  return `${span} left (until ${new Date(now + seconds * 1000).toISOString()})`;
}

/** "3d 4h 5m", like agy's own `/usage`; minutes are the finest grain shown. */
export function formatSpan(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds / 60));
  const [d, h, m] = [Math.floor(total / 1440), Math.floor((total % 1440) / 60), total % 60];
  const out = [d ? `${d}d` : "", h ? `${h}h` : "", m ? `${m}m` : ""].filter(Boolean).join(" ");
  return out || "<1m";
}

function resetIn(resetTime: string | undefined, now: number): string {
  if (!resetTime) return "";
  const at = Date.parse(resetTime);
  if (!Number.isFinite(at)) return "";
  return at > now ? `, resets in ${formatSpan((at - now) / 1000)} (${resetTime})` : "";
}

const MEMBERS_RE = /^Models within this group:\s*(.+)$/i;
const EFFORT_SUFFIX_RE = /\s*\((?:low|medium|high|xhigh|max|thinking)\)\s*$/i;

/** Parses the comma-separated model names listed in a quota group's description. */
export function parseGroupMembers(description: string | undefined): string[] {
  if (!description) return [];
  const raw = MEMBERS_RE.exec(description.trim())?.[1];
  if (!raw) return [];
  return raw
    .replace(/\.$/, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** True when a listed `agy models` row belongs to a named group member. */
export function modelMatchesGroupMember(model: ModelInfo, memberLabel: string): boolean {
  const target = memberLabel.trim().toLowerCase();
  if (!target) return false;
  const exact = model.name.trim().toLowerCase();
  if (exact === target) return true;
  const base = model.name.replace(EFFORT_SUFFIX_RE, "").trim().toLowerCase();
  return base === target;
}

function exhaustedResetSeconds(
  group: QuotaGroup,
  now: number,
): { exhausted: boolean; resetSeconds?: number } {
  let exhausted = false;
  let maxResetSec: number | undefined;
  for (const bucket of group.buckets) {
    if (bucket.disabled || bucket.remainingFraction !== 0) continue;
    if (bucket.resetTime) {
      const at = Date.parse(bucket.resetTime);
      if (Number.isFinite(at)) {
        if (at <= now) continue; // Expired snapshot; bucket has already refreshed.
        exhausted = true;
        const sec = Math.ceil((at - now) / 1000);
        maxResetSec = maxResetSec === undefined ? sec : Math.max(maxResetSec, sec);
        continue;
      }
    }
    exhausted = true;
  }
  return { exhausted, ...(maxResetSec !== undefined ? { resetSeconds: maxResetSec } : {}) };
}

export interface SharedQuotaGroup {
  groupName: string;
  siblings: string[];
  exhausted: boolean;
  /** True when every active (non-disabled) bucket reports ~100% remaining quota. */
  full?: boolean;
  resetSeconds?: number;
}

function isGroupFull(group: QuotaGroup): boolean {
  const active = group.buckets.filter((b) => !b.disabled);
  return (
    active.length > 0 &&
    active.every((b) => b.remainingFraction !== undefined && b.remainingFraction >= 0.99)
  );
}

/**
 * Returns the shared quota group that `modelId` belongs to (including all listed
 * sibling model IDs in that group), or undefined when quota metadata does not
 * name the model.
 */
export function groupSiblingsFor(
  modelId: string,
  available: ModelInfo[],
  quota: AccountQuota,
  now = Date.now(),
): SharedQuotaGroup | undefined {
  if (!quota.available) return undefined;
  const target = available.find((m) => m.id === modelId);
  if (!target) return undefined;
  // A model can sit in more than one group (e.g. a 5-hour and a weekly bucket).
  // Any exhausted one blocks it, and `full` holds only when EVERY matching group
  // reports ~100% remaining quota (AQ-2 / I16).
  let first: SharedQuotaGroup | undefined;
  let allFull = true;
  for (const group of quota.groups) {
    const members = parseGroupMembers(group.description);
    if (!members.some((label) => modelMatchesGroupMember(target, label))) continue;
    const siblings = available
      .filter((m) => members.some((label) => modelMatchesGroupMember(m, label)))
      .map((m) => m.id);
    const state = exhaustedResetSeconds(group, now);
    const groupFull = isGroupFull(group);
    if (!groupFull) allFull = false;
    const match: SharedQuotaGroup = {
      groupName: group.name,
      siblings,
      exhausted: state.exhausted,
      ...(groupFull ? { full: true } : {}),
      ...(state.resetSeconds !== undefined ? { resetSeconds: state.resetSeconds } : {}),
    };
    if (match.exhausted) return match;
    first ??= match;
  }
  if (first && !allFull) {
    const { full: _dropFull, ...rest } = first;
    return rest;
  }
  return first;
}

/**
 * Returns the exhausted shared quota group blocking `modelId`, or undefined when
 * the group still has quota (or group membership is unknown).
 */
export function exhaustedGroupFor(
  modelId: string,
  available: ModelInfo[],
  quota: AccountQuota,
  now = Date.now(),
): { groupName: string; resetSeconds?: number } | undefined {
  const group = groupSiblingsFor(modelId, available, quota, now);
  if (!group?.exhausted) return undefined;
  return {
    groupName: group.groupName,
    ...(group.resetSeconds !== undefined ? { resetSeconds: group.resetSeconds } : {}),
  };
}

/**
 * Model IDs (and unambiguous display names) whose every quota group reports
 * full (~100%) remaining quota, used to clear stale local cooldowns after reset.
 */
export function fullQuotaModels(
  available: ModelInfo[],
  quota: AccountQuota,
  now = Date.now(),
): string[] {
  if (!quota.available || available.length === 0) return [];
  const out = new Set<string>();
  for (const model of available) {
    const group = groupSiblingsFor(model.id, available, quota, now);
    if (!group || group.exhausted || !group.full) continue;
    out.add(model.id);
    if (available.filter((m) => m.name === model.name).length === 1) out.add(model.name);
  }
  return [...out];
}

/** One line per group, for the status tool. */
export function renderAccountQuota(q: AccountQuota, now = Date.now()): string[] {
  if (!q.available) return [`account quota (agy usage): unavailable — ${q.reason}`];
  if (!q.groups.length) return ["account quota (agy usage): agy reported no quota groups"];
  const lines = ["account quota (agy usage; models in a group share its limits):"];
  for (const g of q.groups) {
    const state = exhaustedResetSeconds(g, now);
    if (state.exhausted) {
      // One plain line first: buckets alone (weekly 0%, 5-hour "not applying") are hard to read.
      lines.push(
        `  EXHAUSTED ${g.name}` +
          (state.resetSeconds !== undefined ? `, ${formatUntil(state.resetSeconds, now)}` : ""),
      );
    }
    const parts = g.buckets.map((b) => {
      if (b.disabled) return `${bucketLabel(b)} not applying`;
      if (b.remainingFraction === undefined) return `${bucketLabel(b)} unknown`;
      const pct = Math.round(b.remainingFraction * 100);
      const exhausted = b.remainingFraction === 0 ? " — exhausted" : "";
      return `${bucketLabel(b)} ${pct}% left${exhausted}${resetIn(b.resetTime, now)}`;
    });
    lines.push(`  ${g.name}: ${parts.join("; ") || "no limits reported"}`);
    const members = g.description ? MEMBERS_RE.exec(g.description)?.[1] : undefined;
    if (members) lines.push(`    shared by: ${members.replace(/\.$/, "")}`);
  }
  return lines;
}
