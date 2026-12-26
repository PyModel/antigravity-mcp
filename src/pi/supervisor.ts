import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
  type Stats,
} from "node:fs";
import { readProcessStartToken } from "../process-identity.js";
import { PiCleanupError } from "./errors.js";

const MAX_BYTES = 96;

/** The start of a running process, "gone" for one that ended, undefined when unknown. */
function startToken(pid: number): string | undefined {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  return readProcessStartToken(pid, { requireRunning: true, env: { PATH: "/usr/bin:/bin" } });
}

function startHash(pid: number): string | undefined {
  const start = startToken(pid);
  if (start && start !== "gone") return createHash("sha256").update(start).digest("hex");
}

/**
 * Waits, without the event loop, until the system says that a process has ended. For an
 * `exit` hook, which gets no `close` event any more. False when that stays unknown.
 */
export function waitForEnd(pid: number, timeoutMs = 500): boolean {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const end = Date.now() + timeoutMs; ; Atomics.wait(pause, 0, 0, 10)) {
    const start = startToken(pid);
    if (start === "gone") return true;
    if (start === undefined || Date.now() >= end) return false;
  }
}

let ownStart: string | undefined;
export function reservation(fd: number): string {
  ownStart ??= startHash(process.pid);
  return `v1:${process.pid}:${fd}:${ownStart ?? "unknown"}`;
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

// Cap reads even when a marker is replaced or grows during the check. Do not
// follow links or wait for a writer if the path was replaced by a pipe.
function readMarker(file: string) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size > MAX_BYTES) throw new PiCleanupError(["inspection"]);
  if (info.size === 0) return { data: "", info };
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const reader = openSync(file, flags);
  try {
    if (!sameFile(fstatSync(reader), info)) throw new PiCleanupError(["inspection"]);
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const size = readSync(reader, buffer, 0, buffer.length, 0);
    return { data: buffer.toString("utf8", 0, size), info };
  } finally {
    closeSync(reader);
  }
}

// A worker may exit while its host keeps the same PID and start time.
// Inspect only the recorded descriptor. Do not resolve names or block on mounts.
function peerOwnsFile(pid: number, fd: number, info: Stats): boolean {
  if (process.platform === "linux") return sameFile(statSync(`/proc/${pid}/fd/${fd}`), info);
  if (process.platform !== "darwin") return false;
  const result = spawnSync(
    "/usr/sbin/lsof",
    ["-bnPw", "-a", "-p", String(pid), "-d", String(fd), "-FpfDi"],
    {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 1500,
      maxBuffer: 4096,
    },
  );
  if (result.error || result.status !== 0) return false;
  const fields = result.stdout.trim().split("\n");
  if (fields.length !== 4 || fields[0] !== `p${pid}` || fields[1] !== `f${fd}`) return false;
  return (
    fields.includes(`i${info.ino}`) &&
    fields.some((field) => field.startsWith("D") && Number(field.slice(1)) === info.dev)
  );
}

function supervising(
  pid: number,
  fd: number,
  start: string,
  info: Stats,
  peers: Map<number, string | undefined>,
): boolean {
  // An open handle in this process proves ownership even across worker
  // threads and loader instances. A dead worker's handle will be closed.
  try {
    if (pid === process.pid) return sameFile(fstatSync(fd), info);
    // Never cache another supervisor's identity across authorization checks.
    if (start === "unknown") return false;
    if (!peers.has(pid)) peers.set(pid, startHash(pid));
    return peers.get(pid) === start && peerOwnsFile(pid, fd, info);
  } catch {
    return false;
  }
}

export function inspectMarker(
  file: string,
  peers: Map<number, string | undefined>,
): "missing" | "live" | "shutdown" | "abandoned" {
  let marker;
  try {
    marker = readMarker(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    throw error;
  }
  const { data, info } = marker;
  if (!data) return "shutdown";
  if (data === "1") return "abandoned"; // The preview did not record its supervisor.
  const match = /^v1:([1-9]\d{0,9}):(\d{1,10}):([a-f0-9]{64}|unknown)$/.exec(data);
  if (!match) throw new PiCleanupError(["inspection"]);
  const pid = Number(match[1]);
  const fd = Number(match[2]);
  if (pid > 0x7fffffff || fd > 0x7fffffff) throw new PiCleanupError(["inspection"]);
  const live = supervising(pid, fd, match[3], info, peers);
  // A peer can finish or signal a failed shutdown during the OS lookup.
  const current = lstatSync(file, { throwIfNoEntry: false });
  if (!current) return "missing";
  if (!sameFile(current, info)) throw new PiCleanupError(["inspection"]);
  if (!current.size) return "shutdown";
  if (current.size !== info.size) throw new PiCleanupError(["inspection"]);
  return live ? "live" : "abandoned";
}
