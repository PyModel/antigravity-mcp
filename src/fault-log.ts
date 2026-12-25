import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { cacheDir, renameAtomicSync, type RenameAtomicOptions } from "./cooldown-store.js";
import { redact } from "./egress.js";

export type FaultCategory =
  | "launcher_exit"
  | "not_installed"
  | "degraded_probe"
  | "unauthenticated"
  | "empty_response"
  | "store_write_error"
  | "model_list_error"
  | "update_check_error"
  | "orphan_reaped"
  | "sandbox_denied"
  | "sandbox_log_error"
  | "daemon_fallback";

export type FaultComponent =
  | "launcher"
  | "server"
  | "runner"
  | "run-store"
  | "models"
  | "update"
  | "reaper"
  | "confine"
  | "daemon";

export interface FaultInput {
  category: FaultCategory;
  component: FaultComponent;
  version: string;
  summary: string;
  code?: string;
}

export interface FaultEntry extends FaultInput {
  at: number;
  lastAt: number;
  count: number;
}

export interface FaultLog {
  record(input: FaultInput): boolean;
  recent(limit?: number): FaultEntry[];
}

export const MAX_FAULT_ENTRIES = 50;
export const MAX_FAULT_FILE_BYTES = 32 * 1024;
const MAX_SUMMARY_CHARS = 200;
const MAX_CODE_CHARS = 40;
const MAX_VERSION_CHARS = 32;

const VALID_CATEGORIES = new Set<string>([
  "launcher_exit",
  "not_installed",
  "degraded_probe",
  "unauthenticated",
  "empty_response",
  "store_write_error",
  "model_list_error",
  "update_check_error",
  "orphan_reaped",
  "sandbox_denied",
  "sandbox_log_error",
  "daemon_fallback",
]);

const VALID_COMPONENTS = new Set<string>([
  "launcher",
  "server",
  "runner",
  "run-store",
  "models",
  "update",
  "reaper",
  "confine",
  "daemon",
]);

export function faultsFile(env: Record<string, string | undefined> = process.env): string {
  return path.join(cacheDir(env), "faults.jsonl");
}

function sanitizeField(raw: string, maxChars: number): string {
  const scrubbed = redact(raw)
    .text.replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.length > maxChars
    ? `${scrubbed.slice(0, Math.max(0, maxChars - 3))}...`
    : scrubbed;
}

function normalizeEntry(input: FaultInput, now: number): FaultEntry {
  const summary = sanitizeField(input.summary || input.category, MAX_SUMMARY_CHARS);
  const version = sanitizeField(input.version || "unknown", MAX_VERSION_CHARS);
  const code = input.code ? sanitizeField(input.code, MAX_CODE_CHARS) : undefined;
  return {
    at: now,
    lastAt: now,
    count: 1,
    category: input.category,
    component: input.component,
    version,
    summary,
    ...(code ? { code } : {}),
  };
}

function parseLine(line: string): FaultEntry | null {
  if (!line.trim()) return null;
  try {
    const raw = JSON.parse(line) as Record<string, unknown>;
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.category !== "string" || !VALID_CATEGORIES.has(raw.category)) return null;
    if (typeof raw.component !== "string" || !VALID_COMPONENTS.has(raw.component)) return null;
    if (typeof raw.summary !== "string" || !raw.summary) return null;
    const at = typeof raw.at === "number" && Number.isFinite(raw.at) ? raw.at : 0;
    const lastAt = typeof raw.lastAt === "number" && Number.isFinite(raw.lastAt) ? raw.lastAt : at;
    const count =
      typeof raw.count === "number" && Number.isInteger(raw.count) && raw.count > 0 ? raw.count : 1;
    const version =
      typeof raw.version === "string" ? sanitizeField(raw.version, MAX_VERSION_CHARS) : "unknown";
    const code =
      typeof raw.code === "string" && raw.code
        ? sanitizeField(raw.code, MAX_CODE_CHARS)
        : undefined;
    return {
      at,
      lastAt,
      count,
      category: raw.category as FaultCategory,
      component: raw.component as FaultComponent,
      version,
      summary: sanitizeField(raw.summary, MAX_SUMMARY_CHARS),
      ...(code ? { code } : {}),
    };
  } catch {
    return null;
  }
}

function sameFault(a: FaultEntry, b: FaultEntry): boolean {
  return (
    a.category === b.category &&
    a.component === b.component &&
    a.summary === b.summary &&
    (a.code ?? "") === (b.code ?? "")
  );
}

function mergeFault(existing: FaultEntry[], next: FaultEntry): FaultEntry[] {
  const out = [...existing];
  const idx = out.findIndex((e) => sameFault(e, next));
  if (idx >= 0) {
    const prev = out[idx]!;
    out.splice(idx, 1);
    out.push({
      ...prev,
      lastAt: Math.max(prev.lastAt, next.lastAt),
      count: prev.count + next.count,
      version: next.version,
    });
  } else {
    out.push(next);
  }
  while (out.length > MAX_FAULT_ENTRIES) out.shift();
  return out;
}

function serializeBounded(entries: FaultEntry[]): string {
  const kept = [...entries];
  while (kept.length > 0) {
    const body = `${kept.map((e) => JSON.stringify(e)).join("\n")}\n`;
    if (Buffer.byteLength(body, "utf8") <= MAX_FAULT_FILE_BYTES) return body;
    kept.shift();
  }
  return "";
}

/**
 * Bounded, owner-only (`0600`) JSONL store for automatic bridge/launcher faults.
 * Holds only allowlisted diagnostic metadata (never prompts, code, or paths).
 */
export class FileFaultLog implements FaultLog {
  private readonly file: string;
  private readonly now: () => number;
  private readonly renameOpts: RenameAtomicOptions | undefined;

  constructor(
    file: string = faultsFile(),
    opts: { now?: () => number; renameOpts?: RenameAtomicOptions } = {},
  ) {
    this.file = file;
    this.now = opts.now ?? Date.now;
    this.renameOpts = opts.renameOpts;
  }

  private loadAll(): FaultEntry[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, "utf8");
    } catch {
      return [];
    }
    const entries: FaultEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const parsed = parseLine(line);
      if (parsed) entries.push(parsed);
    }
    return entries.slice(-MAX_FAULT_ENTRIES);
  }

  record(input: FaultInput): boolean {
    const entry = normalizeEntry(input, this.now());
    const merged = mergeFault(this.loadAll(), entry);
    const body = serializeBounded(merged);
    const dir = path.dirname(this.file);
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(dir, 0o700);
      } catch {
        // best effort on non-POSIX filesystems
      }
      const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, body, { encoding: "utf8", mode: 0o600 });
        renameAtomicSync(tmp, this.file, this.renameOpts);
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
      return true;
    } catch {
      return false;
    }
  }

  recent(limit = 10): FaultEntry[] {
    const all = this.loadAll();
    return all
      .slice()
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, Math.max(1, limit));
  }
}

export class MemoryFaultLog implements FaultLog {
  private entries: FaultEntry[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  record(input: FaultInput): boolean {
    this.entries = mergeFault(this.entries, normalizeEntry(input, this.now()));
    return true;
  }

  recent(limit = 10): FaultEntry[] {
    return this.entries
      .slice()
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, Math.max(1, limit))
      .map((e) => ({ ...e }));
  }
}
