import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { renameAtomicSync, type RenameAtomicOptions } from "./cooldown-store.js";
import { isEffort, type Effort } from "./models.js";
import { LEGACY_SERVER_NAME, SERVER_NAME } from "./identity.js";

export type { Effort } from "./models.js";

/** The model, reviewer model, and per-tool effort tiers the user chose for this machine. */
export interface ModelPreference {
  /** A canonical agy model ID. Legacy display-name choices remain readable. */
  model: string;
  effort?: Effort;
  /** Optional dedicated default model for `adversarial_review` (keeps reviews independent). */
  reviewerModel?: string;
  reviewerEffort?: Effort;
  /** Optional per-tool effort overrides (e.g. `{ adversarial_review: "high", delegate: "xhigh" }`). */
  toolEfforts?: Record<string, Effort>;
  /** ISO timestamp of when it was chosen. */
  setAt: string;
}

export interface PreferenceStore {
  load(): ModelPreference | null;
  save(pref: ModelPreference | null): void;
}

/** `$XDG_CONFIG_HOME/antigravity-mcp`, or `~/.config/antigravity-mcp`. */
export function configDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), SERVER_NAME);
}

export function legacyConfigDir(env: Record<string, string | undefined> = process.env): string {
  return path.join(env.XDG_CONFIG_HOME || path.join(homedir(), ".config"), LEGACY_SERVER_NAME);
}

function parseToolEfforts(raw: unknown): Record<string, Effort> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, Effort> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (isEffort(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

interface CachedPreference {
  file: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  value: ModelPreference | null;
}

function clonePreference(pref: ModelPreference | null): ModelPreference | null {
  if (!pref) return null;
  return {
    ...pref,
    ...(pref.toolEfforts ? { toolEfforts: { ...pref.toolEfforts } } : {}),
  };
}

function parsePreference(contents: string): ModelPreference | null {
  try {
    const raw: unknown = JSON.parse(contents);
    if (typeof raw !== "object" || raw === null) return null;
    const o = raw as Record<string, unknown>;
    if (typeof o.model !== "string" || !o.model.trim()) return null;
    const reviewerModel =
      typeof o.reviewerModel === "string" && o.reviewerModel.trim() ? o.reviewerModel : undefined;
    const toolEfforts = parseToolEfforts(o.toolEfforts);
    return {
      model: o.model,
      ...(isEffort(o.effort) ? { effort: o.effort } : {}),
      ...(reviewerModel ? { reviewerModel } : {}),
      ...(isEffort(o.reviewerEffort) ? { reviewerEffort: o.reviewerEffort } : {}),
      ...(toolEfforts ? { toolEfforts } : {}),
      setAt: typeof o.setAt === "string" ? o.setAt : "",
    };
  } catch {
    return null;
  }
}

/**
 * The preference on disk, shared by every MCP client on the machine.
 *
 * "Ask once, then that's it" only holds if the answer outlives the process
 * that asked. Writes go to a temp file and are renamed into place, so a
 * concurrent reader never sees a half-written file.
 *
 * The old product's choice is read only while the new file is absent. Saving
 * a choice or clearing it writes the new file; an explicit clear is an empty
 * object, so an old choice cannot reappear after restarting. No legacy file
 * is moved, overwritten or removed. An explicitly supplied directory is
 * isolated unless the caller also supplies a legacy directory.
 */
export class FilePreferenceStore implements PreferenceStore {
  private readonly file: string;
  private readonly legacyFile?: string;
  private cached: CachedPreference | undefined;

  constructor(
    dir?: string,
    legacyDir?: string,
    private readonly renameOpts?: RenameAtomicOptions,
  ) {
    this.file = path.join(dir ?? configDir(), "preferences.json");
    const previousDir = legacyDir ?? (dir === undefined ? legacyConfigDir() : undefined);
    if (previousDir !== undefined) this.legacyFile = path.join(previousDir, "preferences.json");
  }

  private loadFile(
    file: string,
  ): { ok: true; value: ModelPreference | null } | { ok: false; code?: string } {
    let st;
    try {
      st = statSync(file);
    } catch (err) {
      return { ok: false, code: (err as NodeJS.ErrnoException).code };
    }
    if (!st.isFile()) {
      this.cached = undefined;
      return { ok: true, value: null };
    }
    const hit = this.cached;
    if (
      hit &&
      hit.file === file &&
      hit.ino === st.ino &&
      hit.size === st.size &&
      hit.mtimeMs === st.mtimeMs &&
      hit.ctimeMs === st.ctimeMs
    ) {
      return { ok: true, value: clonePreference(hit.value) };
    }
    let contents: string;
    try {
      contents = readFileSync(file, "utf8");
    } catch (err) {
      this.cached = undefined;
      return { ok: false, code: (err as NodeJS.ErrnoException).code };
    }
    const value = parsePreference(contents);
    this.cached = {
      file,
      ino: st.ino,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      value,
    };
    return { ok: true, value: clonePreference(value) };
  }

  load(): ModelPreference | null {
    const primary = this.loadFile(this.file);
    if (primary.ok) return primary.value;
    if (primary.code !== "ENOENT" || !this.legacyFile) {
      this.cached = undefined;
      return null;
    }
    const legacy = this.loadFile(this.legacyFile);
    if (!legacy.ok) {
      this.cached = undefined;
      return null;
    }
    return legacy.value;
  }

  save(pref: ModelPreference | null): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    // Unique per write: two saves in one process shared a temp name and could
    // rename each other's half-written file into place.
    const tmp = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(pref ?? {}, null, 2), "utf8");
      renameAtomicSync(tmp, this.file, this.renameOpts);
      this.cached = undefined;
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  }
}

export class MemoryPreferenceStore implements PreferenceStore {
  private pref: ModelPreference | null = null;
  load(): ModelPreference | null {
    if (!this.pref) return null;
    return {
      ...this.pref,
      ...(this.pref.toolEfforts ? { toolEfforts: { ...this.pref.toolEfforts } } : {}),
    };
  }
  save(pref: ModelPreference | null): void {
    this.pref = pref
      ? { ...pref, ...(pref.toolEfforts ? { toolEfforts: { ...pref.toolEfforts } } : {}) }
      : null;
  }
}
