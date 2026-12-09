/**
 * Which bridge answered a call, and whether a different version now sits on disk.
 *
 * Every reply header starts with `[antigravity-mcp <12 hex>]`. That hex is a fresh
 * per-reply fence (prompt-injection defense: model output cannot forge a line
 * carrying it), not a build or instance id. The `bridge:` field names what callers
 * mistook it for: the running version and this process's short instance id, which
 * changes only when the server restarts (`AG-20`).
 */
import { readFileSync } from "node:fs";
import { PROCESS_BOOT_ID } from "./run-store.js";

const PACKAGE_JSON = new URL("../package.json", import.meta.url);

/** The installed package.json version right now, or undefined if unreadable. */
export function readInstalledVersion(): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { version?: unknown }).version;
    return typeof v === "string" && v ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The version this process loaded at startup. `../package.json` resolves to the
 * package root from both `src/` and the bundled `dist/`.
 */
export const BRIDGE_VERSION: string = readInstalledVersion() ?? "0.0.0";

/** Short id of this server process; a restart changes it. */
export const BRIDGE_INSTANCE: string = PROCESS_BOOT_ID.slice(0, 8);

/** The header field naming the bridge that answered: `bridge: v2.7.0 #3f9a1c2e`. */
export function bridgeField(): string {
  return `bridge: v${BRIDGE_VERSION} #${BRIDGE_INSTANCE}`;
}

/** The `agy_status` line: the identity, and what the header hex is not. */
export function bridgeStatusLine(): string {
  return (
    `${bridgeField()} (this server process; the hex in each reply's "[antigravity-mcp <hex>]" ` +
    "prefix is a per-reply fence, not an id)"
  );
}

/** The same identity for structured `_meta`. */
export function bridgeMeta(): { version: string; instance: string } {
  return { version: BRIDGE_VERSION, instance: BRIDGE_INSTANCE };
}

export const DRIFT_CHECK_INTERVAL_MS = 60_000;

export interface VersionDriftOptions {
  running?: string;
  readInstalled?: () => string | undefined;
  now?: () => number;
  intervalMs?: number;
}

/**
 * Notices when the package on disk was upgraded (or downgraded) under a running
 * server, which keeps serving the old code until the MCP client restarts it.
 * Reads package.json at most once per interval; announces each new installed
 * version once in a reply header and keeps it in `agy_status` while it lasts.
 */
export class VersionDriftMonitor {
  private readonly running: string;
  private readonly readInstalled: () => string | undefined;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private checkedAt: number | undefined;
  private installed: string | undefined;
  private announced: string | undefined;

  constructor(opts: VersionDriftOptions = {}) {
    this.running = opts.running ?? BRIDGE_VERSION;
    this.readInstalled = opts.readInstalled ?? readInstalledVersion;
    this.now = opts.now ?? Date.now;
    this.intervalMs = opts.intervalMs ?? DRIFT_CHECK_INTERVAL_MS;
  }

  /** The installed version when it differs from the running one. */
  private drifted(): string | undefined {
    const t = this.now();
    if (this.checkedAt === undefined || t - this.checkedAt >= this.intervalMs) {
      this.checkedAt = t;
      this.installed = this.readInstalled();
    }
    return this.installed && this.installed !== this.running ? this.installed : undefined;
  }

  private message(installed: string): string {
    return (
      `installed v${installed} on disk, this server runs v${this.running}: ` +
      "restart the MCP server to load it"
    );
  }

  /** A one-time header line for each newly seen installed version. */
  consumeHeaderNotice(): string | undefined {
    const installed = this.drifted();
    if (!installed || installed === this.announced) return undefined;
    this.announced = installed;
    return this.message(installed);
  }

  /** The drift, for `agy_status`, for as long as it lasts. */
  statusLine(): string | undefined {
    const installed = this.drifted();
    return installed ? this.message(installed) : undefined;
  }
}
