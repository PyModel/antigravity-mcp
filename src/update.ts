import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cacheDir, renameAtomicSync, type RenameAtomicOptions } from "./cooldown-store.js";
import { SERVER_NAME } from "./identity.js";

export const PACKAGE_NAME = "@pymodel/antigravity-mcp";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const LATEST_TIMEOUT_MS = 2500;
const PACKUMENT_TIMEOUT_MS = 3500;
const MAX_LATEST_BYTES = 256 * 1024;
const MAX_PACKUMENT_BYTES = 4 * 1024 * 1024;
const UTF8_DECODER = new TextDecoder();
const TRUTHY_OPT_OUT = new Set(["1", "true", "yes", "on"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const NUMERIC_ID = /^[0-9]+$/;

// Strict SemVer 2.0.0: rejects leading zeros on numeric core or prerelease identifiers.
const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  raw: string;
}

export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const m = SEMVER_RE.exec(trimmed);
  if (!m) return null;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch))
    return null;
  return { major, minor, patch, prerelease: m[4] ? m[4].split(".") : [], raw: trimmed };
}

export const isValidSemver = (raw: string): boolean => parseSemver(raw) !== null;

/** Standard SemVer 2.0.0 total-order precedence comparator (-1, 0, 1). */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): -1 | 0 | 1 {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  const [ap, bp] = [a.prerelease, b.prerelease];
  if (!ap.length || !bp.length) return ap.length === bp.length ? 0 : !ap.length ? 1 : -1;
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    const [ai, bi] = [ap[i], bp[i]];
    if (ai === bi) continue;
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const [aNum, bNum] = [NUMERIC_ID.test(ai), NUMERIC_ID.test(bi)];
    if (aNum && bNum)
      return ai.length !== bi.length ? (ai.length < bi.length ? -1 : 1) : ai < bi ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

export function isMajorUpgrade(current: string, candidate: string): boolean {
  const [cur, next] = [parseSemver(current), parseSemver(candidate)];
  return cur !== null && next !== null && next.major > cur.major;
}

export type InstallKind = "checkout" | "npx" | "container" | "local" | "global" | "readonly";

export function detectInstallKind(
  packageRoot: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  env: Record<string, string | undefined> = process.env,
  opts: { hasDockerEnv?: () => boolean; isWritable?: (dir: string) => boolean } = {},
): InstallKind {
  const resolved = path.resolve(packageRoot);
  if (existsSync(path.join(resolved, ".git"))) return "checkout";
  if ((opts.hasDockerEnv ?? (() => existsSync("/.dockerenv")))() || Boolean(env.container))
    return "container";
  const normalized = resolved.split(path.sep).join("/");
  if (normalized.includes("/_npx/")) return "npx";
  const nmIdx = normalized.lastIndexOf("/node_modules/");
  if (nmIdx === -1) return "readonly";
  const parent = resolved.slice(0, nmIdx) || path.sep;
  if (existsSync(path.join(parent, "package.json"))) return "local";
  const isWritable =
    opts.isWritable ??
    ((dir: string) => {
      try {
        accessSync(dir, fsConstants.W_OK);
        return true;
      } catch {
        return false;
      }
    });
  return isWritable(path.join(parent, "node_modules")) ? "global" : "readonly";
}

export function upgradeCommandFor(kind: InstallKind, target: string, major: boolean): string {
  const commands: Record<InstallKind, string> = {
    global: major ? `${SERVER_NAME} update --major` : `${SERVER_NAME} update`,
    npx: `npx -y --package ${PACKAGE_NAME}@${target} ${SERVER_NAME} (or switch to: npm i -g ${PACKAGE_NAME}@${target})`,
    local: `npm install ${PACKAGE_NAME}@${target}`,
    checkout: "git pull && npm ci && npm run build",
    container: `rebuild container image with ${PACKAGE_NAME}@${target}`,
    readonly: `upgrade ${PACKAGE_NAME} to ${target} via your system package manager or npm i -g ${PACKAGE_NAME}@${target}`,
  };
  return commands[kind];
}

export function isUpdateCheckSuppressed(
  mode: "notify" | "off",
  env: Record<string, string | undefined> = process.env,
): { suppressed: boolean; reason?: string } {
  if (mode === "off") return { suppressed: true, reason: "AGY_UPDATE_CHECK=off" };
  for (const key of ["NO_UPDATE_NOTIFIER", "DO_NOT_TRACK", "CI"] as const) {
    const raw = env[key]?.trim().toLowerCase();
    if (raw && TRUTHY_OPT_OUT.has(raw)) return { suppressed: true, reason: `${key}=${env[key]}` };
  }
  return { suppressed: false };
}

/** Validates HTTPS (or loopback HTTP) and rejects embedded credentials without leaking them. */
export function assertSecureRegistryUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const safe = `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
  if (parsed.username || parsed.password)
    throw new Error(`Refusing registry URL with embedded credentials (${safe}).`);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
  )
    throw new Error(`Refusing insecure registry URL "${safe}" (HTTPS required).`);
  return safe;
}

function findEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  targetLower: string,
): string | undefined {
  const exact = env[targetLower];
  if (exact?.trim()) return exact;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === targetLower && v?.trim()) return v;
  }
  return undefined;
}

export function resolveRegistryUrl(
  pkgName: string = PACKAGE_NAME,
  env: Record<string, string | undefined> = process.env,
): string {
  const scope = pkgName.startsWith("@") ? pkgName.slice(0, pkgName.indexOf("/")) : undefined;
  const scopedKey = scope ? `npm_config_${scope.toLowerCase()}:registry` : undefined;
  const raw =
    (scopedKey ? findEnvCaseInsensitive(env, scopedKey) : undefined) ||
    findEnvCaseInsensitive(env, "npm_config_registry");
  return raw ? assertSecureRegistryUrl(raw) : DEFAULT_REGISTRY;
}

export interface UpdateCacheEntry {
  checkedAt: number;
  registry: string;
  latestVersion?: string;
  publishedAt?: number;
  latestEtag?: string;
}

export type UpdateStatus =
  | { state: "disabled"; current: string; reason: string }
  | { state: "unchecked"; current: string }
  | { state: "current"; current: string; latest: string; checkedAt: number }
  | {
      state: "cooldown";
      current: string;
      latest: string;
      publishedAt?: number;
      cooldownEndsAt?: number;
      major: boolean;
      checkedAt: number;
    }
  | {
      state: "available";
      current: string;
      latest: string;
      publishedAt?: number;
      major: boolean;
      installKind: InstallKind;
      upgradeCommand: string;
      checkedAt: number;
    }
  | { state: "error"; current: string; reason: string };

export interface StatFingerprint {
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export const sameStat = (a: StatFingerprint, b: StatFingerprint): boolean =>
  a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;

const pickStat = (s: StatFingerprint): StatFingerprint => ({
  ino: s.ino,
  mtimeMs: s.mtimeMs,
  ctimeMs: s.ctimeMs,
  size: s.size,
});

export class FileUpdateCache {
  readonly file: string;
  private memo?: { stat: StatFingerprint; entry: UpdateCacheEntry | null };

  constructor(
    dir: string = cacheDir(),
    private readonly renameOpts?: RenameAtomicOptions,
  ) {
    this.file = path.join(dir, "update-check.json");
  }

  load(): UpdateCacheEntry | null {
    try {
      const st = statSync(this.file);
      if (this.memo && sameStat(this.memo.stat, st))
        return this.memo.entry ? { ...this.memo.entry } : null;
      const o = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown> | null;
      const entry =
        o &&
        typeof o === "object" &&
        typeof o.checkedAt === "number" &&
        Number.isFinite(o.checkedAt) &&
        typeof o.registry === "string" &&
        o.registry
          ? {
              checkedAt: o.checkedAt,
              registry: o.registry,
              ...(typeof o.latestVersion === "string" ? { latestVersion: o.latestVersion } : {}),
              ...(typeof o.publishedAt === "number" && Number.isFinite(o.publishedAt)
                ? { publishedAt: o.publishedAt }
                : {}),
              ...(typeof o.latestEtag === "string" ? { latestEtag: o.latestEtag } : {}),
            }
          : null;
      this.memo = { stat: pickStat(st), entry };
      return entry ? { ...entry } : null;
    } catch {
      this.memo = undefined;
      return null;
    }
  }

  save(entry: UpdateCacheEntry): void {
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(entry, null, 2), "utf8");
        renameAtomicSync(tmp, this.file, this.renameOpts);
        this.memo = { stat: pickStat(statSync(this.file)), entry: { ...entry } };
      } catch {
        this.memo = undefined;
        rmSync(tmp, { force: true });
      }
    } catch {
      this.memo = undefined;
    }
  }
}

export async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Registry response exceeded ${maxBytes} bytes`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Registry response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (!chunks.length) return "";
  return chunks.length === 1
    ? UTF8_DECODER.decode(chunks[0])
    : Buffer.concat(chunks, total).toString("utf8");
}

export function createCombinedSignal(
  timeoutMs: number,
  parent?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!parent) return { signal: timeout, cleanup: () => {} };
  if (typeof AbortSignal.any === "function")
    return { signal: AbortSignal.any([parent, timeout]), cleanup: () => {} };
  const ac = new AbortController();
  if (parent.aborted) {
    ac.abort(parent.reason);
    return { signal: ac.signal, cleanup: () => {} };
  }
  const onParent = () => ac.abort(parent.reason);
  const onTimeout = () => ac.abort(timeout.reason);
  parent.addEventListener("abort", onParent, { once: true });
  timeout.addEventListener("abort", onTimeout, { once: true });
  return {
    signal: ac.signal,
    cleanup: () => {
      parent.removeEventListener("abort", onParent);
      timeout.removeEventListener("abort", onTimeout);
    },
  };
}

const MAX_REGISTRY_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Performs a timeout-capped, redirect-HTTPS-verified registry fetch. */
export async function fetchRegistryResponse(
  fetchFn: typeof fetch,
  url: string,
  opts: { timeoutMs: number; userAgent: string; etag?: string; signal?: AbortSignal },
): Promise<Response> {
  assertSecureRegistryUrl(url);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": opts.userAgent,
    ...(opts.etag ? { "If-None-Match": opts.etag } : {}),
  };
  const combined = createCombinedSignal(opts.timeoutMs, opts.signal);
  let currentUrl = url;
  try {
    for (let hops = 0; ; hops++) {
      const res = await fetchFn(currentUrl, {
        headers,
        redirect: "manual",
        signal: combined.signal,
      });
      if (res.url) {
        try {
          assertSecureRegistryUrl(res.url);
        } catch (err) {
          await res.body?.cancel().catch(() => {});
          throw err;
        }
      }
      if (!REDIRECT_STATUSES.has(res.status)) return res;
      const location = res.headers.get("location");
      await res.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Registry redirect (HTTP ${res.status}) missing Location header`);
      }
      if (hops >= MAX_REGISTRY_REDIRECTS) {
        throw new Error(`Registry redirect limit exceeded (${MAX_REGISTRY_REDIRECTS} hops)`);
      }
      const nextUrl = new URL(location, currentUrl).href;
      assertSecureRegistryUrl(nextUrl);
      currentUrl = nextUrl;
    }
  } finally {
    combined.cleanup();
  }
}

export interface CheckUpdateOptions {
  currentVersion: string;
  packageName?: string;
  cooldownHours: number;
  updateCheckMode?: "notify" | "off";
  force?: boolean;
  ttlMs?: number;
  now?: number;
  env?: Record<string, string | undefined>;
  cache?: FileUpdateCache;
  installKind?: InstallKind;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
}

interface ClassifyInput {
  cur: ParsedSemver | null;
  current: string;
  latest: string;
  publishedAt?: number;
  cooldownHours: number;
  installKind: InstallKind;
  checkedAt: number;
  now: number;
}

function classifyParsed(c: ClassifyInput): UpdateStatus {
  const next = parseSemver(c.latest);
  if (!c.cur || !next)
    return { state: "error", current: c.current, reason: `invalid semver "${c.latest}"` };
  if ((!c.cur.prerelease.length && next.prerelease.length > 0) || compareSemver(next, c.cur) <= 0)
    return { state: "current", current: c.current, latest: c.latest, checkedAt: c.checkedAt };
  const major = next.major > c.cur.major;
  const cooldownMs = c.cooldownHours * 3_600_000;
  if (cooldownMs > 0) {
    const cooldownEndsAt = c.publishedAt !== undefined ? c.publishedAt + cooldownMs : undefined;
    if (cooldownEndsAt === undefined || c.now < cooldownEndsAt) {
      return {
        state: "cooldown",
        current: c.current,
        latest: c.latest,
        ...(c.publishedAt !== undefined ? { publishedAt: c.publishedAt } : {}),
        ...(cooldownEndsAt !== undefined ? { cooldownEndsAt } : {}),
        major,
        checkedAt: c.checkedAt,
      };
    }
  }
  return {
    state: "available",
    current: c.current,
    latest: c.latest,
    ...(c.publishedAt !== undefined ? { publishedAt: c.publishedAt } : {}),
    major,
    installKind: c.installKind,
    upgradeCommand: upgradeCommandFor(c.installKind, c.latest, major),
    checkedAt: c.checkedAt,
  };
}

/** Two-stage ETag-cached npm update check enforcing release-age cooldown. */
export async function checkForUpdate(opts: CheckUpdateOptions): Promise<UpdateStatus> {
  const env = opts.env ?? process.env;
  const sup = isUpdateCheckSuppressed(opts.updateCheckMode ?? "notify", env);
  if (sup.suppressed && !opts.force)
    return { state: "disabled", current: opts.currentVersion, reason: sup.reason! };
  const pkgName = opts.packageName ?? PACKAGE_NAME;
  const now = opts.now ?? Date.now();
  const ttlMs = opts.ttlMs ?? UPDATE_CHECK_TTL_MS;
  const cache = opts.cache ?? new FileUpdateCache(cacheDir(env));
  const installKind = opts.installKind ?? detectInstallKind(undefined, env);
  const fetchFn = opts.fetchFn ?? fetch;
  const cur = parseSemver(opts.currentVersion);

  let registry: string;
  try {
    registry = resolveRegistryUrl(pkgName, env);
  } catch (err) {
    return { state: "error", current: opts.currentVersion, reason: (err as Error).message };
  }

  const cached = cache.load();
  const cacheMatches = cached !== null && cached.registry === registry;
  const age = cacheMatches ? now - cached.checkedAt : -1;
  if (!opts.force && cacheMatches && cached.latestVersion && age >= 0 && age < ttlMs) {
    const next = parseSemver(cached.latestVersion);
    const missingTime =
      opts.cooldownHours > 0 &&
      cur &&
      next &&
      compareSemver(next, cur) > 0 &&
      cached.publishedAt === undefined;
    if (!missingTime) {
      return classifyParsed({
        cur,
        current: opts.currentVersion,
        latest: cached.latestVersion,
        publishedAt: cached.publishedAt,
        cooldownHours: opts.cooldownHours,
        installKind,
        checkedAt: cached.checkedAt,
        now,
      });
    }
  }

  const encodedPkg = encodeURIComponent(pkgName);
  const userAgent = `${SERVER_NAME}/${opts.currentVersion}`;
  let latest = cacheMatches ? cached.latestVersion : undefined;
  let publishedAt = cacheMatches ? cached.publishedAt : undefined;
  let latestEtag = cacheMatches ? cached.latestEtag : undefined;

  try {
    const res = await fetchRegistryResponse(fetchFn, `${registry}/${encodedPkg}/latest`, {
      timeoutMs: LATEST_TIMEOUT_MS,
      userAgent,
      etag: !opts.force ? latestEtag : undefined,
      signal: opts.signal,
    });
    if (res.status !== 304 || !latest) {
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return {
          state: "error",
          current: opts.currentVersion,
          reason: `registry returned HTTP ${res.status}`,
        };
      }
      const body = JSON.parse(await readBoundedText(res, MAX_LATEST_BYTES)) as {
        version?: unknown;
      };
      if (typeof body.version !== "string" || !isValidSemver(body.version))
        return {
          state: "error",
          current: opts.currentVersion,
          reason: "registry returned an invalid version string",
        };
      if (body.version !== latest) {
        latest = body.version;
        publishedAt = undefined;
      }
      latestEtag = res.headers.get("etag") ?? undefined;
    } else {
      await res.body?.cancel().catch(() => {});
    }

    const next = parseSemver(latest);
    if (
      opts.cooldownHours > 0 &&
      cur &&
      next &&
      compareSemver(next, cur) > 0 &&
      publishedAt === undefined
    ) {
      const packRes = await fetchRegistryResponse(fetchFn, `${registry}/${encodedPkg}`, {
        timeoutMs: PACKUMENT_TIMEOUT_MS,
        userAgent,
        signal: opts.signal,
      });
      if (!packRes.ok) {
        await packRes.body?.cancel().catch(() => {});
        return {
          state: "error",
          current: opts.currentVersion,
          reason: `registry packument returned HTTP ${packRes.status}`,
        };
      }
      const pack = JSON.parse(await readBoundedText(packRes, MAX_PACKUMENT_BYTES)) as {
        time?: Record<string, unknown>;
      };
      const rawTime = pack.time?.[latest];
      const parsedTime = typeof rawTime === "string" ? Date.parse(rawTime) : NaN;
      if (Number.isFinite(parsedTime)) publishedAt = parsedTime;
    }

    cache.save({
      checkedAt: now,
      registry,
      latestVersion: latest,
      ...(publishedAt !== undefined ? { publishedAt } : {}),
      ...(latestEtag ? { latestEtag } : {}),
    });

    return classifyParsed({
      cur,
      current: opts.currentVersion,
      latest,
      publishedAt,
      cooldownHours: opts.cooldownHours,
      installKind,
      checkedAt: now,
      now,
    });
  } catch (err) {
    return {
      state: "error",
      current: opts.currentVersion,
      reason: (err as Error).message || "network error",
    };
  }
}

export function formatUpdateStatusLine(status: UpdateStatus, now: number = Date.now()): string {
  switch (status.state) {
    case "disabled":
      return `updates: disabled (${status.reason})`;
    case "unchecked":
      return `updates: ${status.current} (check pending)`;
    case "current":
      return `updates: up to date (${status.current})`;
    case "cooldown": {
      const rem =
        status.cooldownEndsAt !== undefined
          ? ` — eligible in ~${Math.max(1, Math.ceil((status.cooldownEndsAt - now) / 3_600_000))}h`
          : " — publish timestamp unavailable";
      const overrideFlags = status.major ? "--now --major" : "--now";
      return `updates: ${status.latest}${status.major ? " (major release)" : ""} published recently, deferred by supply-chain cooldown${rem} (override: ${SERVER_NAME} update ${overrideFlags})`;
    }
    case "available":
      return `updates: ${status.current} -> ${status.latest}${status.major ? " (major release)" : ""} available — run: ${status.upgradeCommand}`;
    case "error":
      return `updates: ${status.current} (check failed: ${status.reason})`;
  }
}

export interface UpdateMonitorOptions extends Omit<CheckUpdateOptions, "signal" | "force" | "now"> {
  now?: number | (() => number);
  onError?: (reason: string) => void;
}

/** Background update monitor: never blocks startup, never throws, never writes stdout. */
export class UpdateMonitor {
  private currentStatus: UpdateStatus;
  private announcedHeader = false;
  private started = false;
  private controller = new AbortController();
  private readonly installKind: InstallKind;
  private readonly nowFn: () => number;
  private readonly parsedCurrent: ParsedSemver | null;

  constructor(private readonly opts: UpdateMonitorOptions) {
    const env = opts.env ?? process.env;
    this.parsedCurrent = parseSemver(opts.currentVersion);
    this.nowFn =
      typeof opts.now === "function"
        ? opts.now
        : opts.now !== undefined
          ? () => opts.now as number
          : () => Date.now();
    this.installKind = opts.installKind ?? detectInstallKind(undefined, env);
    const sup = isUpdateCheckSuppressed(opts.updateCheckMode ?? "notify", env);
    if (sup.suppressed) {
      this.currentStatus = { state: "disabled", current: opts.currentVersion, reason: sup.reason! };
      return;
    }
    const cached = (opts.cache ?? new FileUpdateCache(cacheDir(env))).load();
    let registry: string | undefined;
    try {
      registry = resolveRegistryUrl(opts.packageName ?? PACKAGE_NAME, env);
    } catch {
      registry = undefined;
    }
    this.currentStatus =
      cached?.latestVersion && registry !== undefined && cached.registry === registry
        ? this.classify(cached.latestVersion, cached.publishedAt, cached.checkedAt)
        : { state: "unchecked", current: opts.currentVersion };
  }

  private classify(
    latest: string,
    publishedAt: number | undefined,
    checkedAt: number,
  ): UpdateStatus {
    return classifyParsed({
      cur: this.parsedCurrent,
      current: this.opts.currentVersion,
      latest,
      publishedAt,
      cooldownHours: this.opts.cooldownHours,
      installKind: this.installKind,
      checkedAt,
      now: this.nowFn(),
    });
  }

  get status(): UpdateStatus {
    const s = this.currentStatus;
    if (
      s.state === "cooldown" &&
      s.cooldownEndsAt !== undefined &&
      this.nowFn() >= s.cooldownEndsAt
    ) {
      this.currentStatus = this.classify(s.latest, s.publishedAt, s.checkedAt);
    }
    return this.currentStatus;
  }

  start(log: (line: string) => void = (line) => console.error(line)): void {
    if (this.started || this.currentStatus.state === "disabled") return;
    this.started = true;
    void checkForUpdate({
      ...this.opts,
      installKind: this.installKind,
      now: this.nowFn(),
      signal: this.controller.signal,
    })
      .then((next) => {
        if (this.controller.signal.aborted) return;
        this.currentStatus = next;
        if (next.state === "available") {
          log(
            `${SERVER_NAME}: update available ${next.current} -> ${next.latest}${next.major ? " (major)" : ""}; run \`${next.upgradeCommand}\``,
          );
        } else if (next.state === "error") {
          try {
            this.opts.onError?.(next.reason);
          } catch {
            // Advisory callback.
          }
        }
      })
      .catch((err: unknown) => {
        if (this.controller.signal.aborted) return;
        const reason = err instanceof Error && err.message ? err.message : "update check failed";
        this.currentStatus = {
          state: "error",
          current: this.opts.currentVersion,
          reason,
        };
        try {
          this.opts.onError?.(reason);
        } catch {
          // Advisory callback.
        }
      });
  }

  consumeHeaderNotice(): string | undefined {
    const s = this.status;
    if (this.announcedHeader || s.state !== "available") return undefined;
    this.announcedHeader = true;
    return `update available: ${s.current} -> ${s.latest} (run: ${s.upgradeCommand})`;
  }

  stop(): void {
    this.controller.abort();
  }
}
