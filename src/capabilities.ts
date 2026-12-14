import { runWithTreeTimeout } from "./agy-process.js";

/**
 * Which agy flags this installation actually understands.
 *
 * agy ships flags and renames models frequently. Passing a flag an older build
 * does not know turns every delegation into an argument error, so the bridge
 * probes once at startup and sends only what is supported, degrading loudly
 * rather than failing.
 */
export interface Capabilities {
  version: string;
  flags: ReadonlySet<string>;
  /** e.g. `has("--output-format")`. */
  has(flag: string): boolean;
  /** Flags this bridge wanted but the installed agy lacks. */
  missing: string[];
  /** The probe found no agy binary at all, as opposed to one it could not read. */
  notInstalled?: boolean;
}

/** Flags the bridge uses beyond the ones agy has always had. */
export const WANTED_FLAGS = [
  "--output-format",
  "--input-format",
  "--json-schema",
  "--mode",
  "--effort",
  "--disable-slash-commands",
  "--add-dir",
  "--agent",
  "--conversation",
  "--project",
  "--remote-agent",
  "--settings",
  "--print",
  "--print-timeout",
  "--log-file",
  "--sandbox",
  "--dangerously-skip-permissions",
] as const;

/** Parses `agy agents` output, stripping the "Available agents:" header line. */
export function parseAgents(output: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (!line || /^available agents:?$/i.test(line) || /^no agents/i.test(line)) continue;
    const name = line.split(/\s+/)[0]!;
    if (!name || name.startsWith("-") || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

/** Lists configured `agy agents` without throwing on older builds lacking the subcommand. */
export async function listAgents(
  agyPath: string,
  exec: ProbeExec = realExec(agyPath),
): Promise<string[]> {
  try {
    return parseAgents(await exec(["agents"]));
  } catch {
    return [];
  }
}

export function parseFlags(help: string): Set<string> {
  const flags = new Set<string>();
  for (const m of help.matchAll(/(^|\s)(--[a-z0-9-]+)/gi)) flags.add(m[2]!);
  return flags;
}

export function parseVersion(out: string): string {
  return out.trim().split("\n")[0]?.trim() ?? "unknown";
}

export type ProbeExec = (args: string[]) => Promise<string>;

const realExec =
  (agyPath: string): ProbeExec =>
  async (args) => {
    // `--help` exits non-zero on some builds; the text is what matters. A binary
    // that is not there at all is a different fact, and is kept as one.
    return runWithTreeTimeout(agyPath, args, {
      timeoutMs: 15_000,
      maxBuffer: 1024 * 1024,
      label: `agy ${args[0] ?? "probe"}`,
    }).then(
      ({ stdout, stderr }) => stdout || stderr,
      (err: { code?: unknown; stdout?: string; stderr?: string }) => {
        if (err.code === "ENOENT") throw err;
        return err.stdout || err.stderr || "";
      },
    );
  };

/** Assumes nothing beyond the flags agy has always had. */
export function degradedCapabilities(reason: string, notInstalled = false): Capabilities {
  const flags = new Set(["--print-timeout", "--log-file", "--add-dir", "--conversation"]);
  return {
    version: `unknown (${reason})`,
    flags,
    has: (f) => flags.has(f),
    missing: WANTED_FLAGS.filter((f) => !flags.has(f)),
    ...(notInstalled ? { notInstalled } : {}),
  };
}

/** True when capabilities came from a missing binary or failed probe. */
export function isDegradedCapabilities(caps: Capabilities): boolean {
  return Boolean(caps.notInstalled || caps.version.startsWith("unknown"));
}

export interface CapabilityReproberOptions {
  reprobe?: () => Promise<Capabilities>;
  now?: () => number;
  cooldownMs?: number;
  onUpdate: (next: Capabilities, improved: boolean) => void;
}

/**
 * Coalesces concurrent degraded-capability re-probes onto one in-flight promise
 * and stamps cooldown at probe start so concurrent dispatches never amplify spawns.
 */
export class CapabilityReprober {
  private lastAttemptAt: number | undefined;
  private inFlight: Promise<boolean> | null = null;
  private readonly now: () => number;
  private readonly cooldownMs: number;

  constructor(private readonly opts: CapabilityReproberOptions) {
    this.now = opts.now ?? Date.now;
    this.cooldownMs = opts.cooldownMs ?? 30_000;
  }

  maybeReprobe(current: Capabilities, force = false): Promise<boolean> {
    if (!this.opts.reprobe || !isDegradedCapabilities(current)) {
      return Promise.resolve(false);
    }
    if (this.inFlight) return this.inFlight;
    const now = this.now();
    if (!force && this.lastAttemptAt !== undefined && now - this.lastAttemptAt < this.cooldownMs) {
      return Promise.resolve(false);
    }
    this.lastAttemptAt = now;
    let run: Promise<boolean> | undefined;
    run = (async () => {
      try {
        const next = await this.opts.reprobe!();
        const improved = !isDegradedCapabilities(next);
        this.opts.onUpdate(next, improved);
        return improved;
      } catch {
        return false;
      } finally {
        if (this.inFlight === run) this.inFlight = null;
      }
    })();
    this.inFlight = run;
    return run;
  }
}

export async function probeCapabilities(
  agyPath: string,
  exec: ProbeExec = realExec(agyPath),
): Promise<Capabilities> {
  try {
    const [version, help] = await Promise.all([exec(["--version"]), exec(["--help"])]);
    const flags = parseFlags(help);
    if (flags.size === 0) return degradedCapabilities("agy --help produced no flags");
    return {
      version: parseVersion(version),
      flags,
      has: (f) => flags.has(f),
      missing: WANTED_FLAGS.filter((f) => !flags.has(f)),
    };
  } catch (err) {
    return degradedCapabilities(
      (err as Error).message,
      (err as NodeJS.ErrnoException).code === "ENOENT",
    );
  }
}
