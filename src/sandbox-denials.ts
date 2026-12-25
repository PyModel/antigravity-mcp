import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import type { SeatbeltDenial } from "./run-store.js";

const LOG_BIN = "/usr/bin/log";
const LOG_TIMEOUT_MS = 4_000;
const LOG_MAX_BUFFER = 512 * 1024;
const MAX_UNIQUE_DENIALS = 25;
const SAFE_TAG_RE = /^[A-Za-z0-9_-]{4,64}$/;
const VIOLATION_RE =
  /(?:(\d+)\s+duplicate reports for\s+)?Sandbox:\s+([^\s(]+)\(\d+\)\s+deny\(\d+\)\s+(\S+)\s+(.+)$/;

/** Returns true when `tag` is safe to pass to macOS Seatbelt `(with message (param ...))`. */
export function isValidDenialTag(tag: string | undefined): tag is string {
  return typeof tag === "string" && SAFE_TAG_RE.test(tag);
}

/** Generates a per-run Seatbelt denial tag unique to this run invocation (`AG-16`). */
export function makeDenialTag(runId?: string): string {
  const clean = (runId ?? "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24);
  const rand = randomBytes(4).toString("hex");
  return clean ? `agy_sb_${clean}_${rand}` : `agy_sb_${rand}`;
}

/**
 * Parses macOS `log show`/`log stream --style compact` output for violations tagged with
 * `tag`, in both the `[com.apple.sandbox.reporting:violation]` and kernel `(Sandbox)` forms.
 * Aggregates duplicate counts per `(process, operation, path)` and skips `/dev/dtracehelper`.
 */
export function parseSeatbeltLog(raw: string, tag: string): SeatbeltDenial[] {
  if (!raw || !isValidDenialTag(tag)) return [];
  const lines = raw.split(/\r?\n/);
  const byKey = new Map<string, SeatbeltDenial>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const m = VIOLATION_RE.exec(line);
    if (!m) continue;
    // macOS compact log puts `(with message "...")` on the next line (or occasionally the same line).
    const next = lines[i + 1] ?? "";
    if (!line.includes(tag) && next.trim() !== tag && !next.includes(tag)) continue;
    const dupCount = m[1] ? Number.parseInt(m[1], 10) : 1;
    const count = Number.isFinite(dupCount) && dupCount > 0 ? dupCount : 1;
    const processName = m[2]!.trim();
    const operation = m[3]!.trim();
    // A same-line `(with message ...)` tag trails the path; it is not part of it.
    const rawPath = m[4]!.trim();
    const targetPath = rawPath.endsWith(tag) ? rawPath.slice(0, -tag.length).trim() : rawPath;
    if (!targetPath || targetPath === "/dev/dtracehelper") continue;
    const key = `${processName}\0${operation}\0${targetPath}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += count;
    } else {
      byKey.set(key, {
        process: processName,
        operation,
        path: targetPath,
        count,
      });
    }
  }

  return [...byKey.values()].sort((a, b) => b.count - a.count).slice(0, MAX_UNIQUE_DENIALS);
}

/**
 * Unified Logging predicate for Seatbelt reports carrying `tag`. Reports arrive in two
 * forms: under the `com.apple.sandbox.reporting` subsystem, or straight from the kernel
 * Sandbox extension with an empty subsystem (seen on macOS 27 as `kernel[0:..] (Sandbox)`).
 * The random per-run tag keeps the sender clause from matching unrelated reports.
 */
export function seatbeltLogPredicate(tag: string): string {
  if (!isValidDenialTag(tag)) throw new Error("invalid Seatbelt denial tag");
  return `(subsystem == "com.apple.sandbox.reporting" OR senderImagePath ENDSWITH "Sandbox") AND eventMessage CONTAINS "${tag}"`;
}

export interface SeatbeltLogResult {
  denials: SeatbeltDenial[];
  /** Raw `log show` stdout, kept for diagnostics. */
  raw: string;
  /** `log show` failure text (spawn error, timeout, or stderr), when it failed. */
  error?: string;
}

/**
 * Runs one `log show` query for Seatbelt violations tagged with `tag` during the run
 * starting at `startedAtMs`. Fails open to no denials on non-macOS hosts or log errors.
 */
export function querySeatbeltLog(
  tag: string,
  startedAtMs: number,
  now: () => number = Date.now,
): Promise<SeatbeltLogResult> {
  if (process.platform !== "darwin" || !isValidDenialTag(tag) || !existsSync(LOG_BIN)) {
    return Promise.resolve({ denials: [], raw: "", error: "unsupported host" });
  }
  const elapsedSec = Math.max(5, Math.min(3600, Math.ceil((now() - startedAtMs) / 1000) + 5));
  const predicate = seatbeltLogPredicate(tag);
  return new Promise((resolve) => {
    execFile(
      LOG_BIN,
      ["show", "--last", `${elapsedSec}s`, "--style", "compact", "--predicate", predicate],
      { timeout: LOG_TIMEOUT_MS, maxBuffer: LOG_MAX_BUFFER },
      (err, stdout, stderr) => {
        const raw = typeof stdout === "string" ? stdout : "";
        if (err) {
          resolve({ denials: [], raw, error: `${err.message}${stderr ? `\n${stderr}` : ""}` });
          return;
        }
        resolve({ denials: parseSeatbeltLog(raw, tag), raw });
      },
    );
  });
}

/**
 * Queries macOS Unified Logging for Seatbelt violations tagged with `tag` during the
 * run starting at `startedAtMs`. Rejects when the log cannot be read, so that an
 * unreadable log is never taken for a run without denials.
 */
export async function querySeatbeltDenials(
  tag: string,
  startedAtMs: number,
  now: () => number = Date.now,
): Promise<SeatbeltDenial[]> {
  const { denials, error } = await querySeatbeltLog(tag, startedAtMs, now);
  if (error) throw new Error(error);
  return denials;
}

export type SeatbeltDenialQuery = (tag: string, startedAtMs: number) => Promise<SeatbeltDenial[]>;

export interface SeatbeltPollOptions {
  /** How long the log may lag: a query starts at or after this; `0` means a single query. */
  timeoutMs: number;
  intervalMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_POLL_INTERVAL_MS = 2_000;
const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Re-runs `query`, with a growing pause, until it reports a denial or `timeoutMs` passes.
 * Unified Logging can ingest a kernel report after the denied process exits, so one early
 * query can miss it. A loaded host can also spend the whole budget inside one slow query,
 * so the last query always starts after the budget, whatever the earlier ones cost.
 * Returns at the first non-empty answer. Rejects only when no query could read the log.
 */
export async function pollSeatbeltDenials(
  query: SeatbeltDenialQuery,
  tag: string,
  startedAtMs: number,
  opts: SeatbeltPollOptions,
): Promise<SeatbeltDenial[]> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? sleepMs;
  let interval = Math.max(1, opts.intervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const deadline = now() + Math.max(0, opts.timeoutMs);
  let logRead = false;
  for (;;) {
    const isLast = now() >= deadline;
    try {
      const denials = await query(tag, startedAtMs);
      if (denials.length) return denials;
      logRead = true;
    } catch (err) {
      if (isLast && !logRead) throw err;
    }
    if (isLast) return [];
    const remaining = deadline - now();
    if (remaining > 0) await sleep(Math.min(interval, remaining));
    interval = Math.min(interval * 2, MAX_POLL_INTERVAL_MS);
  }
}

/** A live `log stream` for one run's tagged Seatbelt reports (`AG-27`). */
export interface SeatbeltLogStream {
  /** Resolves once `log` prints its header (it is then listening), or after 3 s. */
  ready(): Promise<void>;
  /** Denials parsed from what the stream has printed so far. */
  denials(): SeatbeltDenial[];
  /** Stops the stream (idempotent) and returns every denial it saw. */
  stop(): Promise<SeatbeltDenial[]>;
}

const STREAM_MAX_BYTES = 256 * 1024;
const STREAM_STOP_WAIT_MS = 1_000;
const STREAM_READY_WAIT_MS = 3_000;
/**
 * Runs `log stream` (`$0 "$@"`) in the background and holds it to this shell's
 * stdin: `cat` returns at EOF, which comes from `stop()` closing the pipe or from
 * the bridge dying for any reason (even SIGKILL), and the shell then ends `log`.
 * `log stream` never writes when nothing matches, so without this an orphaned
 * stream would never notice its reader was gone.
 */
const STREAM_GUARD_SCRIPT = '"$0" "$@" & p=$!; cat >/dev/null; kill "$p" 2>/dev/null; wait "$p"';

/**
 * Starts `log stream` for Seatbelt reports carrying `tag`. On some macOS releases
 * (seen on 27.2.1) `log show` misses kernel `(Sandbox)` reports that `log stream`
 * prints, so a confined run streams while it runs. Fails open to `undefined` off
 * macOS or when `log` cannot start. The stream ends on `stop()`, after
 * `maxLifetimeMs`, or when the bridge process goes away.
 */
export function startSeatbeltLogStream(
  tag: string,
  maxLifetimeMs: number,
): SeatbeltLogStream | undefined {
  if (process.platform !== "darwin" || !isValidDenialTag(tag) || !existsSync(LOG_BIN)) {
    return undefined;
  }
  let child: ChildProcess;
  try {
    child = spawn(
      "/bin/sh",
      [
        "-c",
        STREAM_GUARD_SCRIPT,
        LOG_BIN,
        "stream",
        "--style",
        "compact",
        "--predicate",
        seatbeltLogPredicate(tag),
      ],
      // Own process group, so a last-resort kill reaches `log` as well as the shell.
      { stdio: ["pipe", "pipe", "ignore"], detached: true },
    );
  } catch {
    return undefined;
  }
  let out = "";
  let exited = false;
  const closed = new Promise<void>((resolve) => {
    const done = () => {
      exited = true;
      resolve();
    };
    child.once("close", done);
    child.once("error", done);
  });
  const ready = Promise.race([
    new Promise<void>((resolve) => child.stdout?.once("data", () => resolve())),
    closed,
    sleepMs(STREAM_READY_WAIT_MS),
  ]);
  child.stdout?.on("data", (d: Buffer) => {
    if (out.length < STREAM_MAX_BYTES) out += d.toString();
  });
  // The stream must never keep the bridge process alive on its own.
  child.stdin?.on("error", () => {});
  child.unref();
  for (const pipe of [child.stdin, child.stdout]) {
    (pipe as { unref?: () => void } | null)?.unref?.();
  }
  let stopping: Promise<SeatbeltDenial[]> | undefined;
  const stop = (): Promise<SeatbeltDenial[]> =>
    (stopping ??= (async () => {
      clearTimeout(lifetime);
      if (!exited) {
        child.stdin?.end();
        await Promise.race([closed, sleepMs(STREAM_STOP_WAIT_MS)]);
        if (!exited && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Already gone.
          }
        }
      }
      return parseSeatbeltLog(out, tag);
    })());
  const lifetime = setTimeout(() => void stop(), Math.max(1_000, maxLifetimeMs));
  lifetime.unref();
  return { ready: () => ready, denials: () => parseSeatbeltLog(out, tag), stop };
}

/** Unions denial lists by `(process, operation, path)`, keeping the larger count. */
export function mergeSeatbeltDenials(...lists: SeatbeltDenial[][]): SeatbeltDenial[] {
  const byKey = new Map<string, SeatbeltDenial>();
  for (const list of lists) {
    for (const d of list) {
      const key = `${d.process}\0${d.operation}\0${d.path}`;
      const existing = byKey.get(key);
      if (!existing) byKey.set(key, { ...d });
      else if (d.count > existing.count) existing.count = d.count;
    }
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count).slice(0, MAX_UNIQUE_DENIALS);
}
