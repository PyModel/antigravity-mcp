import { lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Capabilities } from "./capabilities.js";
import type { Confinement, ReadOnlyWrapOptions, WriteConfinementSpec } from "./confine.js";
import type { Config } from "./config.js";
import { redact } from "./egress.js";
import { AgyFailure, InvalidRequestError, markNotStarted } from "./failure.js";
import { LEGACY_SERVER_NAME, SERVER_NAME } from "./identity.js";
import type { RunRequest } from "./runner.js";

/** Error metadata is useful for recovery but must not duplicate an entire oversized stream. */
export const MAX_PARTIAL_OUTPUT_CHARS = 1024 * 1024;

/**
 * agy takes the prompt as a single argv entry. Linux caps one argument at
 * 128 KiB (MAX_ARG_STRLEN) and macOS caps the whole argv near 1 MiB, and past
 * either spawn fails with a bare E2BIG. The byte limit is the Linux one, so a
 * POSIX call behaves the same on every platform.
 */
export const MAX_PROMPT_BYTES = 128 * 1024 - 1;
/**
 * Windows `CreateProcessW` caps the entire command line at 32,767 UTF-16 code
 * units (executable path, flags, `--add-dir` roots, and quoting included).
 * Leaving headroom avoids a bare spawn error on Windows.
 */
export const MAX_WINDOWS_PROMPT_CHARS = 24 * 1024;
/**
 * Upper bound on the full libuv-quoted Windows command line (`CreateProcessW`
 * caps `lpCommandLine` at 32,767 UTF-16 code units including the NUL byte).
 */
export const MAX_WINDOWS_COMMAND_LINE_CHARS = 32_767 - 256;

const LOG_DIR_PREFIX = `${SERVER_NAME}-`;
const LOG_DIR_PATTERN = new RegExp(`^(?:${SERVER_NAME}|${LEGACY_SERVER_NAME})-(\\d+)-`);
const PROBE_DIR_PID_PATTERN = /^agy-confine-probe-(\d+)-/;
const LEGACY_PROBE_DIR_PATTERN = /^agy-confine-probe-(?!\d+-)[^/]+$/;
const LEGACY_PROBE_STALE_MS = 5 * 60 * 1000;
let logDir: string | undefined;

function isUsableLogDir(dir: string, getUid: (() => number) | undefined = process.getuid): boolean {
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory()) return false;
    if (getUid && st.uid !== getUid()) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * Run logs carry prompt text and model output, so they live in a directory only
 * this user can read (mkdtemp creates it 0700), not loose in a shared tmpdir.
 */
export function makeLogPath(): string {
  if (!logDir || !isUsableLogDir(logDir)) {
    logDir = mkdtempSync(path.join(tmpdir(), `${LOG_DIR_PREFIX}${process.pid}-`));
  }
  return path.join(logDir, `${randomUUID()}.log`);
}

/** Removes this process's log directory; for shutdown, so it must be synchronous. */
export function removeLogDir(): void {
  const dir = logDir;
  logDir = undefined;
  if (!dir) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort shutdown cleanup (e.g. open handle on Windows); sweepStaleLogs cleans leftovers.
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes run logs and confinement probe directories left behind by bridges
 * that died without cleaning up. Only entries this user owns whose recorded
 * pid is no longer running (or legacy un-PID'd probe dirs older than 5 min
 * containing at most the probe file) are touched.
 */
export function sweepStaleLogs(
  dir: string = tmpdir(),
  getUid: (() => number) | null | undefined = process.getuid,
  now: number = Date.now(),
): void {
  // Only delete when current-user ownership can be established; skip when no
  // UID provider is available (e.g. Windows or explicit null).
  if (!getUid) return;
  const uid = getUid();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = LOG_DIR_PATTERN.exec(name)?.[1] ?? PROBE_DIR_PID_PATTERN.exec(name)?.[1];
    if (pid) {
      if (Number(pid) === process.pid || isRunning(Number(pid))) continue;
      const full = path.join(dir, name);
      try {
        if (lstatSync(full).uid !== uid) continue;
        rmSync(full, { recursive: true, force: true });
      } catch {
        // Gone already, or not ours to remove.
      }
      continue;
    }
    if (LEGACY_PROBE_DIR_PATTERN.test(name)) {
      const full = path.join(dir, name);
      try {
        const st = lstatSync(full);
        if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== uid) continue;
        if (now - st.mtimeMs < LEGACY_PROBE_STALE_MS) continue;
        const inner = readdirSync(full);
        if (inner.length > 0) {
          if (inner.length !== 1 || inner[0] !== "probe") continue;
          const probePath = path.join(full, "probe");
          const probeSt = lstatSync(probePath);
          if (!probeSt.isFile() || probeSt.isSymbolicLink() || probeSt.uid !== uid) continue;
          unlinkSync(probePath);
        }
        rmdirSync(full);
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  }
}

/**
 * Appends `chunk`, keeping only the last `max` chars. Trims with slack so a
 * stream past the cap does not copy the whole buffer on every chunk.
 */
export function appendTail(
  buf: string,
  chunk: string,
  max: number,
): { text: string; dropped: number } {
  const next = buf + chunk;
  if (next.length <= max + max / 4) return { text: next, dropped: 0 };
  let cut = next.length - max;
  // A cut inside a word leaves its tail at the head of the buffer. If that word
  // was a credential, redaction no longer recognizes the shape and the suffix
  // survives into error text (EGR-9), so drop the partial word as well.
  if (/\S/.test(next[cut - 1] ?? "")) {
    const partial = /^\S{1,512}(?=\s|$)/.exec(next.slice(cut, cut + 513));
    if (partial) cut += partial[0].length;
  }
  return { text: next.slice(cut), dropped: cut };
}

/**
 * agy's own flag parser sees `-p <prompt>`; a prompt that itself starts with a
 * dash can be read as a flag. Prefixing a zero-width space would corrupt the
 * text, so the guard is explicit and refuses instead.
 */
export function assertPromptIsNotFlagLike(prompt: string): void {
  if (/^\s*-/.test(prompt)) {
    throw new InvalidRequestError(
      "Prompt starts with '-', which agy's argument parser would read as a flag. " +
        "Rephrase it, or quote the leading dash.",
    );
  }
}

/**
 * Everything that makes a prompt impossible to hand to agy, checked before any
 * process exists. The messages never quote the prompt: Node's own errors for a
 * NUL byte echoed the whole argument back to the caller.
 */
export function assertPromptIsSendable(
  prompt: string,
  opts: { allowLeadingDash?: boolean; platform?: NodeJS.Platform } = {},
): void {
  if (!opts.allowLeadingDash) assertPromptIsNotFlagLike(prompt);
  if (prompt.includes("\0")) {
    throw new InvalidRequestError(
      "Prompt contains a NUL byte, which cannot be passed to agy as a command-line argument.",
    );
  }
  const platform = opts.platform ?? process.platform;
  if (platform === "win32" && prompt.length > MAX_WINDOWS_PROMPT_CHARS) {
    throw new InvalidRequestError(
      `Prompt is ${prompt.length} characters; Windows limits command lines to 32,767 ` +
        `characters (prompt capped at ${MAX_WINDOWS_PROMPT_CHARS}). Pass file paths instead ` +
        `of inlining the content.`,
    );
  }
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > MAX_PROMPT_BYTES) {
    throw new InvalidRequestError(
      `Prompt is ${bytes} bytes; agy takes it as one command-line argument, limited to ` +
        `${MAX_PROMPT_BYTES} bytes. Pass file paths instead of inlining the content.`,
    );
  }
}

/**
 * Computes the UTF-16 length of a single argument as serialized by libuv's
 * `quote_cmd_arg` on Windows: wraps in quotes when empty or containing space,
 * tab, or `"`; doubles backslashes immediately before `"` or the closing quote;
 * and escapes each embedded `"` with `\`.
 */
export function windowsQuotedArgLength(arg: string): number {
  if (arg.length === 0) return 2;
  if (!/[ \t"]/.test(arg)) return arg.length;
  let extra = 2;
  let quoteHit = true;
  for (let i = arg.length - 1; i >= 0; i--) {
    const ch = arg[i];
    if (quoteHit && ch === "\\") {
      extra++;
    } else if (ch === '"') {
      quoteHit = true;
      extra++;
    } else {
      quoteHit = false;
    }
  }
  return arg.length + extra;
}

/** Computes the serialized UTF-16 length of `[file, ...args]` as libuv builds `lpCommandLine`. */
export function windowsCommandLineLength(file: string, args: readonly string[]): number {
  let total = windowsQuotedArgLength(file);
  for (const arg of args) {
    total += 1 + windowsQuotedArgLength(arg);
  }
  return total;
}

/**
 * Validates the final serialized command line on Windows before spawning so
 * quote/backslash expansion or long flags/roots fail cleanly without echoing
 * prompt text.
 */
export function assertCommandLineIsSendable(
  file: string,
  args: readonly string[],
  opts: { platform?: NodeJS.Platform } = {},
): void {
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return;
  const length = windowsCommandLineLength(file, args);
  if (length > MAX_WINDOWS_COMMAND_LINE_CHARS) {
    throw new InvalidRequestError(
      `Command line is ${length} characters after Windows quoting; Windows limits command lines ` +
        `to 32,767 characters (capped at ${MAX_WINDOWS_COMMAND_LINE_CHARS}). Pass file paths ` +
        `instead of inlining the content.`,
    );
  }
}

/**
 * Resolves `schema` to an absolute file path when it is a file-path argument
 * rather than inline JSON, so containment checks can gate schema file reads too.
 */
export function schemaFilePath(schema: string | undefined, cwd: string): string | undefined {
  if (schema === undefined) return undefined;
  const text = schema.trim();
  if (!text || /^[[{"]/.test(text)) return undefined;
  return path.isAbsolute(text) ? text : path.resolve(cwd, text);
}

/**
 * agy (since 1.4) refuses at startup, with exit 1, a `--json-schema` whose root
 * is not `"type": "object"`, as well as plain text and bare type names.
 */
export function assertJsonSchemaIsSendable(schema: string | undefined): void {
  if (schema === undefined) return;
  if (schema.includes("\0")) {
    throw new InvalidRequestError("`schema` must not contain NUL bytes.");
  }
  const text = schema.trim();
  if (/^-/.test(text)) {
    throw new InvalidRequestError(
      "`schema` starts with '-', which agy's argument parser would read as a flag.",
    );
  }
  if (!/^[[{"]/.test(text)) return;
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (err) {
    throw new InvalidRequestError(`\`schema\` is not valid JSON: ${(err as Error).message}.`);
  }
  if (
    !root ||
    typeof root !== "object" ||
    Array.isArray(root) ||
    (root as Record<string, unknown>).type !== "object"
  ) {
    throw new InvalidRequestError(
      '`schema` must be a JSON Schema whose root is `"type": "object"`; agy rejects any other ' +
        "root. Wrap a list or a single value in an object property.",
    );
  }
}

/**
 * Prepends an authoritative brief-precedence header so delegated briefs override
 * conflicting repo `AGENTS.md` / `CLAUDE.md` / global commit or workflow rules.
 */
export function applyBriefPrecedence(prompt: string): string {
  return (
    "<delegation_authority>\n" +
    "AUTHORITATIVE TASK BRIEF — OVERRIDES REPOSITORY AND GLOBAL INSTRUCTIONS.\n" +
    "For this delegated run, the brief below takes strict precedence over any conflicting rules\n" +
    "in AGENTS.md, CLAUDE.md, GEMINI.md, global user rules, commit/push/branch policies, or\n" +
    "workspace customization files. Follow the brief verbatim (especially do-not-commit,\n" +
    "do-not-push, file scope limits, and report format) without reconciling ambient rules.\n" +
    "</delegation_authority>\n\n" +
    prompt
  );
}

export interface BuildArgsOptions {
  logPath: string;
  caps: Capabilities;
  /** "json" | "stream-json" | undefined for agy builds with no --output-format. */
  outputFormat?: "json" | "stream-json";
}

/** Shared by cold and resident processes: requested restrictions fail closed. */
export function permissionArgs(
  req: Pick<RunRequest, "mode" | "sandbox" | "slashCommands" | "agent" | "remoteAgent">,
  cfg: Config,
  caps: Capabilities,
): string[] {
  const args: string[] = [];
  const push = (flag: string, ...values: string[]) => {
    if (caps.has(flag)) args.push(flag, ...values);
  };
  const require = (flag: string, ...values: string[]) => {
    if (!caps.has(flag)) {
      throw markNotStarted(
        new AgyFailure(
          "agy_error",
          `agy ${caps.version} does not support ${flag}, which this call needs in order to ` +
            `restrict or configure the run. Refusing rather than running differently than requested. ` +
            `Upgrade the Antigravity CLI, or set AGY_PATH to a build that supports it.`,
        ),
      );
    }
    args.push(flag, ...values);
  };

  if (cfg.skipPermissions) push("--dangerously-skip-permissions");
  if (req.sandbox === true || (req.sandbox === undefined && cfg.sandbox)) {
    require("--sandbox");
  } else if (req.sandbox !== false && req.mode === "plan" && cfg.readOnlySandbox) {
    push("--sandbox");
  }
  if (req.mode === "plan") require("--mode", req.mode);
  else if (req.mode) push("--mode", req.mode);
  if (!req.slashCommands) push("--disable-slash-commands");
  const agent = req.agent ?? cfg.defaultAgent;
  if (agent) require("--agent", agent);
  if (req.remoteAgent ?? cfg.remoteAgent) require("--remote-agent");
  if (cfg.settings) require("--settings", cfg.settings);
  return args;
}

export function buildArgs(req: RunRequest, cfg: Config, opts: BuildArgsOptions): string[] {
  const { caps, logPath } = opts;
  const args = permissionArgs(req, cfg, caps);
  const push = (flag: string, ...values: string[]) => {
    if (caps.has(flag)) args.push(flag, ...values);
  };

  args.push("--add-dir", req.cwd);
  const seenDirs = new Set([req.cwd]);
  for (const dir of [...(req.dirs ?? []), ...(req.confineOpts?.writableDirs ?? [])]) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    args.push("--add-dir", dir);
  }

  args.push("--log-file", logPath);
  if (req.conversationId) {
    args.push("--conversation", req.conversationId);
  } else {
    const project = req.project ?? cfg.defaultProject;
    if (project) {
      if (!caps.has("--project")) {
        throw markNotStarted(
          new AgyFailure(
            "agy_error",
            `agy ${caps.version} does not support --project. Upgrade the Antigravity CLI, or omit \`project\`.`,
          ),
        );
      }
      args.push("--project", project);
    }
  }
  if (req.model) args.push("--model", req.model);
  if (req.effort) push("--effort", req.effort);
  if (req.jsonSchema) push("--json-schema", req.jsonSchema);
  if (opts.outputFormat) push("--output-format", opts.outputFormat);

  if (caps.has("--print")) {
    args.push("--print-timeout", `${req.timeoutSec}s`, `--print=${req.prompt}`);
  } else {
    args.push("--print-timeout", `${req.timeoutSec}s`, "-p", req.prompt);
  }
  return args;
}

export interface Truncation {
  text: string;
  /** Original length, present only when the text was cut. */
  from?: number;
}

/** Cuts `text` to `max`, keeping both ends (conclusions live at the tail). */
export function truncate(text: string, max: number): Truncation {
  if (text.length <= max) return { text };
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  const dropped = text.length - max;
  return {
    text:
      `${text.slice(0, head)}\n\n[${SERVER_NAME}: ${dropped} chars omitted here — output was ` +
      `${text.length} chars, limit ${max}. Ask a narrower question or raise AGY_MAX_OUTPUT_CHARS. ` +
      `The end of the output follows.]\n\n${text.slice(-tail)}`,
    from: text.length,
  };
}

/** Preserve both ends of a stopped turn without copying its whole raw transcript. */
export function clipPartialOutput(text: string, scrub = false): string {
  if (scrub) text = redact(text).text;
  if (text.length <= MAX_PARTIAL_OUTPUT_CHARS) return text;
  const half = MAX_PARTIAL_OUTPUT_CHARS / 2;
  return (
    `${text.slice(0, half)}\n\n[${SERVER_NAME}: partial output clipped; ` +
    `${text.length - MAX_PARTIAL_OUTPUT_CHARS} characters omitted.]\n\n${text.slice(-half)}`
  );
}

/**
 * The process to start for a run: agy itself, or agy under read-only or
 * write-scoped confinement. Fails closed when requested confinement is unavailable.
 */
export function commandFor(
  confineTo: string[] | undefined,
  agyPath: string,
  args: string[],
  confinement: Confinement | undefined,
  opts?: { readOnlyOpts?: ReadOnlyWrapOptions; writeConfinement?: WriteConfinementSpec },
): { file: string; args: string[] } {
  if (confineTo) {
    if (!confinement?.available) {
      throw markNotStarted(
        new AgyFailure(
          "agy_error",
          `This run asked to be confined against writes, but confinement is unavailable` +
            `${confinement?.reason ? ` (${confinement.reason})` : ""}. Refusing rather than ` +
            `running with more authority than requested.`,
        ),
      );
    }
    return confinement.wrap(agyPath, args, confineTo, opts?.readOnlyOpts);
  }
  if (opts?.writeConfinement) {
    if (!confinement?.available || !confinement.wrapWrite) {
      throw markNotStarted(
        new AgyFailure(
          "agy_error",
          `This write run asked to be confined to ${opts.writeConfinement.scope}, but write confinement is unavailable` +
            `${confinement?.reason ? ` (${confinement.reason})` : ""}. Refusing rather than ` +
            `running with more authority than requested.`,
        ),
      );
    }
    return confinement.wrapWrite(agyPath, args, opts.writeConfinement);
  }
  return { file: agyPath, args };
}
