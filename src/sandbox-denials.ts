import { execFile } from "node:child_process";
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
 * Parses macOS `log show --style compact` output for violations tagged with `tag`.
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
    const targetPath = m[4]!.trim();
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
 * Queries macOS Unified Logging for Seatbelt violations tagged with `tag` during the
 * run starting at `startedAtMs`. Fails open to `[]` on non-macOS hosts or log errors.
 */
export function querySeatbeltDenials(
  tag: string,
  startedAtMs: number,
  now: () => number = Date.now,
): Promise<SeatbeltDenial[]> {
  if (process.platform !== "darwin" || !isValidDenialTag(tag) || !existsSync(LOG_BIN)) {
    return Promise.resolve([]);
  }
  const elapsedSec = Math.max(5, Math.min(3600, Math.ceil((now() - startedAtMs) / 1000) + 5));
  const predicate = `subsystem == "com.apple.sandbox.reporting" AND eventMessage CONTAINS "${tag}"`;
  return new Promise((resolve) => {
    execFile(
      LOG_BIN,
      ["show", "--last", `${elapsedSec}s`, "--style", "compact", "--predicate", predicate],
      { timeout: LOG_TIMEOUT_MS, maxBuffer: LOG_MAX_BUFFER },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(parseSeatbeltLog(stdout, tag));
      },
    );
  });
}
