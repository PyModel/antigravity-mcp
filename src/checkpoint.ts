import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Lane, Priority } from "./concurrency.js";
import { renameAtomicSync } from "./cooldown-store.js";
import type { WriteScope } from "./delegation-types.js";
import { redact } from "./egress.js";
import type { FailureKind } from "./failure.js";
import { emptyStatusText } from "./git-truth.js";
import type { GitTruthSummary, RunRecord, WriteSummary } from "./run-store.js";
import { isValidRunId } from "./run-store.js";
import { assertPromptIsSendable, MAX_PROMPT_BYTES } from "./runner-args.js";
import { WRITE_PROFILES, type WriteProfile } from "./sandbox-profiles.js";

const CP_TMP_PID_RE = /\.(\d+)\.[0-9a-f]+\.tmp$/;
const CP_TMP_STALE_MS = 10 * 60_000;
const CP_TMP_LIVE_OWNER_STALE_MS = 60 * 60_000;
const VALID_WRITE_SCOPES = new Set<string>(["unrestricted", "workspace", "paths"]);
const VALID_WRITE_PROFILES = new Set<string>(WRITE_PROFILES);
const VALID_LANES = new Set<string>(["read", "write"]);
const VALID_PRIORITIES = new Set<string>(["high", "normal", "low"]);
const VALID_TURN_KINDS = new Set<string>(["work", "steer", "wrap_up", "pause", "failure"]);

/** Maximum per-turn checkpoint entries retained per run. */
export const MAX_CHECKPOINT_TURNS = 12;
/** Maximum scrubbed brief excerpt chars persisted when no `prompt_file` was used. */
export const MAX_BRIEF_EXCERPT_CHARS = 32_000;
/** Maximum scrubbed excerpt chars persisted per turn entry. */
export const MAX_TURN_EXCERPT_CHARS = 1_500;
/** Maximum scrubbed partial-output tail chars persisted in the checkpoint artifact. */
export const MAX_HANDOFF_PARTIAL_CHARS = 12_000;

/** Sentinel abort reason for explicit `cancel_run({ pause: true })` requests (`AG-22`). */
export const PAUSE_ABORT_REASON = Object.assign(
  new Error("antigravity-mcp run paused via cancel_run."),
  { agyPause: true as const },
);

export function isPauseAbortReason(reason: unknown): boolean {
  return (
    reason === PAUSE_ABORT_REASON ||
    Boolean(
      reason && typeof reason === "object" && (reason as { agyPause?: unknown }).agyPause === true,
    )
  );
}

export interface TurnProgressEntry {
  turn: number;
  at: number;
  kind: "work" | "steer" | "wrap_up" | "pause" | "failure";
  sessionId?: string;
  model?: string;
  steps?: number;
  tokens?: number;
  timedOut?: boolean;
  finishedReason?: string;
  excerpt?: string;
}

/** Compact checkpoint metadata persisted directly on `RunRecord` (`AG-22`). */
export interface RunCheckpoint {
  capturedAt: number;
  reason: string;
  turnCount: number;
  lastStep?: number;
  sessionId?: string;
  model?: string;
  promptFile?: string;
  promptSha256?: string;
  outputPath?: string;
  hasBrief: boolean;
  resumable: boolean;
  /** False when persisting the full checkpoint spec failed (e.g. unwritable cache dir). */
  saved?: boolean;
}

/**
 * Full scrubbed resume specification stored in `<runStoreDir>/checkpoints/<runId>.json`
 * (0600 inside 0700 dir) so paused, interrupted, timed-out, or failed runs can resume
 * cheaply in a fresh session without replaying full conversation history (`AG-22`).
 */
export interface ResumeSpec {
  version: 1;
  runId: string;
  tool: string;
  lane: Lane;
  priority: Priority;
  cwd: string;
  dirs?: string[];
  referenceDirs?: string[];
  writableDirs?: string[];
  writeScope?: WriteScope;
  writePaths?: string[];
  writeProfiles?: WriteProfile[];
  backup?: boolean;
  briefPrecedence?: boolean;
  sandbox?: boolean;
  agent?: string;
  project?: string;
  remoteAgent?: boolean;
  slashCommands?: boolean;
  jsonSchema?: string;
  timeoutSec: number;
  wrapUpSec?: number;
  maxTokens?: number;
  maxCacheReadTokens?: number;
  idleTimeoutSec?: number;
  title?: string;
  promptFile?: string;
  promptSha256?: string;
  outputPath?: string;
  briefExcerpt?: string;
  briefTruncated?: boolean;
  turns: TurnProgressEntry[];
  partialOutputTail?: string;
  updatedAt: number;
}

export interface CheckpointStore {
  save(spec: ResumeSpec): boolean;
  get(runId: string): ResumeSpec | null;
  delete(runId: string): void;
  prune(validRunIds: ReadonlySet<string>, now?: number): void;
}

function scrubAndClip(
  raw: string | undefined,
  maxChars: number,
  redactOutput: boolean,
  fromTail = false,
): { text?: string; truncated: boolean } {
  if (!raw || !raw.trim()) return { truncated: false };
  const safe = redactOutput ? redact(raw).text : raw;
  if (safe.length <= maxChars) return { text: safe, truncated: false };
  return {
    text: fromTail ? safe.slice(-maxChars) : safe.slice(0, maxChars),
    truncated: true,
  };
}

/** Scrubs and bounds a per-turn progress entry before persistence. */
export function buildTurnProgressEntry(
  input: Omit<TurnProgressEntry, "excerpt"> & { rawExcerpt?: string },
  redactOutput: boolean,
): TurnProgressEntry {
  const { rawExcerpt, ...rest } = input;
  const clipped = scrubAndClip(rawExcerpt?.trim(), MAX_TURN_EXCERPT_CHARS, redactOutput, true);
  return {
    ...rest,
    ...(clipped.text ? { excerpt: clipped.text } : {}),
  };
}

/** Appends a turn checkpoint into a bounded ring of the most recent turns. */
export function appendTurnProgress(
  turns: readonly TurnProgressEntry[],
  entry: TurnProgressEntry,
): TurnProgressEntry[] {
  const next = [...turns, entry];
  return next.length > MAX_CHECKPOINT_TURNS ? next.slice(-MAX_CHECKPOINT_TURNS) : next;
}

/** Scrubs and bounds partial output tail for checkpoint handoff. */
export function clipCheckpointTail(
  raw: string | undefined,
  redactOutput: boolean,
): string | undefined {
  return scrubAndClip(raw?.trim(), MAX_HANDOFF_PARTIAL_CHARS, redactOutput, true).text;
}

/** Builds an initial scrubbed `ResumeSpec` at run dispatch/start time. */
export function buildInitialResumeSpec(
  input: Omit<
    ResumeSpec,
    "version" | "briefExcerpt" | "briefTruncated" | "turns" | "partialOutputTail"
  > & {
    rawBrief?: string;
    redactOutput: boolean;
  },
): ResumeSpec {
  const { rawBrief, redactOutput, ...rest } = input;
  const maxBrief = rest.promptFile ? 8_000 : MAX_BRIEF_EXCERPT_CHARS;
  const brief = scrubAndClip(rawBrief, maxBrief, redactOutput, false);
  return {
    ...rest,
    version: 1,
    ...(brief.text ? { briefExcerpt: brief.text } : {}),
    ...(brief.truncated ? { briefTruncated: true } : {}),
    turns: [],
  };
}

/** Derives compact `RunCheckpoint` summary metadata for `RunRecord`. */
export function buildRunCheckpoint(params: {
  capturedAt: number;
  reason: string;
  spec?: ResumeSpec | null;
  saved?: boolean;
  record: Pick<
    RunRecord,
    | "sessionId"
    | "model"
    | "lastStep"
    | "liveSteps"
    | "numTurns"
    | "promptFile"
    | "promptSha256"
    | "outputPath"
    | "treeKillUnconfirmed"
    | "fanoutParent"
  >;
}): RunCheckpoint {
  const { capturedAt, reason, spec, saved, record } = params;
  const turnCount = Math.max(spec?.turns.length ?? 0, record.numTurns ?? 0);
  const lastStep = record.lastStep ?? record.liveSteps;
  const promptFile = spec?.promptFile ?? record.promptFile;
  const promptSha256 = spec?.promptSha256 ?? record.promptSha256;
  const outputPath = spec?.outputPath ?? record.outputPath;
  const hasBrief = Boolean(promptFile || (saved !== false && spec?.briefExcerpt));
  const resumable = !record.treeKillUnconfirmed && !record.fanoutParent;
  return {
    capturedAt,
    reason,
    turnCount,
    ...(lastStep !== undefined ? { lastStep } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.model ? { model: record.model } : {}),
    ...(promptFile ? { promptFile } : {}),
    ...(promptSha256 ? { promptSha256 } : {}),
    ...(outputPath ? { outputPath } : {}),
    hasBrief,
    resumable,
    ...(saved !== undefined ? { saved } : {}),
  };
}

/**
 * Shared classifier used by both execution and settlement so live status and
 * persisted run records always agree on whether a run did real mid-run work.
 */
export function hasMidRunWork(input: {
  lastStep?: number;
  liveSteps?: number;
  totalTokens?: number;
  partialOutput?: string;
  hasWriteSummary?: boolean;
  failureKind?: FailureKind;
}): boolean {
  if ((input.lastStep ?? 0) > 0 || (input.liveSteps ?? 0) > 0) return true;
  if (input.partialOutput?.trim()) return true;
  if (input.hasWriteSummary) return true;
  // Positive token usage on quota exhaustion proves model work ran; bare auth
  // startup errors without steps/output stay zero-work.
  if ((input.totalTokens ?? 0) > 0 && input.failureKind !== "unauthenticated") return true;
  return false;
}

/**
 * Decides whether a failed run stopped mid-work on a recoverable condition and
 * should transition to `paused` instead of `failed` (`AG-22`).
 *
 * Pre-start failures, token-budget ceilings, unconfirmed child kills, fan-out
 * parents, and zero-work failures (including zero-work auth stalls) remain `failed`.
 */
export function shouldPauseOnFailure(opts: {
  failureKind?: FailureKind;
  finishedReason?: string;
  startedAt?: number;
  hasWork: boolean;
  replayRefused: boolean;
  treeKillUnconfirmed: boolean;
  fanoutParent: boolean;
}): { pause: true; reason: string } | { pause: false } {
  if (
    opts.treeKillUnconfirmed ||
    opts.fanoutParent ||
    opts.finishedReason === "not_started" ||
    opts.finishedReason === "token_budget_exceeded"
  ) {
    return { pause: false };
  }
  const midWork = opts.hasWork || opts.replayRefused;
  if (!midWork) return { pause: false };
  if (opts.finishedReason === "idle_stall") {
    return { pause: true, reason: "idle_stall" };
  }
  if (opts.failureKind === "quota") return { pause: true, reason: "quota" };
  if (opts.failureKind === "unauthenticated") return { pause: true, reason: "unauthenticated" };
  return { pause: false };
}

function formatGitTruthBlock(git: GitTruthSummary | undefined, redactOutput: boolean): string[] {
  if (!git) return [];
  const scrub = (s: string) => (redactOutput ? redact(s).text : s);
  const lines: string[] = ["Workspace git truth since prior run started:"];
  const head =
    git.beforeHead && git.afterHead
      ? git.beforeHead === git.afterHead
        ? `${git.afterHead.slice(0, 12)} (unchanged)`
        : `${git.beforeHead.slice(0, 12)} -> ${git.afterHead.slice(0, 12)}`
      : git.afterHead
        ? `(unborn) -> ${git.afterHead.slice(0, 12)}`
        : "unborn";
  lines.push(`- HEAD: ${head}${git.branch ? ` (branch: ${scrub(git.branch)})` : ""}`);
  if (git.commits?.length) {
    lines.push(`- Commits created (${git.totalCommits ?? git.commits.length}):`);
    for (const c of git.commits.slice(0, 10)) {
      lines.push(`  - ${c.sha.slice(0, 12)} ${scrub(c.subject)}`);
    }
  }
  if (git.diffStat) {
    lines.push("- git diff --stat:");
    for (const l of scrub(git.diffStat).split(/\r?\n/).slice(0, 20)) {
      lines.push(`  ${l}`);
    }
  }
  if (git.porcelain?.length) {
    lines.push(`- Dirty paths (${git.porcelain.length}${git.porcelainTruncated ? "+" : ""}):`);
    for (const l of git.porcelain.slice(0, 25)) {
      lines.push(`  ${scrub(l)}`);
    }
  } else {
    lines.push(`- Working tree: ${emptyStatusText(git)}`);
  }
  return lines;
}

function formatWriteChangesBlock(
  summary: WriteSummary | undefined,
  redactOutput: boolean,
): string[] {
  if (!summary || (summary.totalChanged === 0 && !summary.reason)) return [];
  const scrub = (s: string) => (redactOutput ? redact(s).text : s);
  const lines = [`Files modified before interruption (${summary.totalChanged} total):`];
  if (summary.reason) {
    lines.push(
      `- This list can be incomplete: ${scrub(summary.reason)}. Check the files yourself.`,
    );
  }
  for (const f of summary.changedFiles.slice(0, 30)) {
    lines.push(`- [${f.status}] ${scrub(f.path)}`);
  }
  if (summary.totalChanged > 30) {
    lines.push(`- ... and ${summary.totalChanged - 30} more file(s)`);
  }
  return lines;
}

function clipUtf8Bytes(
  text: string,
  maxBytes: number,
  fromTail = false,
): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: "", truncated: text.length > 0 };
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, truncated: false };
  // Binary search on UTF-16 code units, stepping off surrogate pairs cleanly.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = fromTail ? text.slice(text.length - mid) : text.slice(0, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let sliced = fromTail ? text.slice(text.length - lo) : text.slice(0, lo);
  if (
    fromTail &&
    sliced.length > 0 &&
    sliced.charCodeAt(0) >= 0xdc00 &&
    sliced.charCodeAt(0) <= 0xdfff
  ) {
    sliced = sliced.slice(1);
  }
  if (!fromTail && sliced.length > 0) {
    const last = sliced.charCodeAt(sliced.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) sliced = sliced.slice(0, -1);
  }
  return { text: sliced, truncated: true };
}

/**
 * Builds a compact, scrubbed fresh-session continuation prompt from the saved
 * checkpoint, live git truth, turn history, and optional caller guidance.
 *
 * Enforces a total UTF-8 byte budget below `MAX_PROMPT_BYTES` (accounting for
 * any prepended `prompt_file` bytes) so multi-byte UTF-8 recovery briefs never
 * exceed the transport limit.
 */
export function buildCheckpointHandoffPrompt(params: {
  prior: RunRecord;
  spec: ResumeSpec | null;
  liveGit?: GitTruthSummary;
  hasPromptFile: boolean;
  promptFileBytes?: number;
  question?: string;
  redactOutput: boolean;
  allowLeadingDash: boolean;
}): string {
  const {
    prior,
    spec,
    liveGit,
    hasPromptFile,
    promptFileBytes = 0,
    question,
    redactOutput,
    allowLeadingDash,
  } = params;
  const scrub = (s: string) => (redactOutput ? redact(s).text : s);

  const reason =
    prior.checkpoint?.reason ?? prior.failureKind ?? prior.finishedReason ?? prior.state;
  const headerLines = [
    `[Checkpoint Resume from ${prior.runId}]`,
    `Prior state: ${prior.state} (reason: ${scrub(reason)})`,
    `Prior tool: ${prior.tool} | lane: ${prior.lane}${prior.model ? ` | prior model: ${scrub(prior.model)}` : ""}`,
  ];
  if (prior.lastStep !== undefined) headerLines.push(`Last observed step: ${prior.lastStep}`);
  if (prior.promptFile) {
    const label = hasPromptFile
      ? "Authoritative brief file"
      : "Original brief file (unavailable on disk)";
    headerLines.push(
      `${label}: ${scrub(prior.promptFile)}${prior.promptSha256 ? ` (sha256:${prior.promptSha256.slice(0, 12)})` : ""}`,
    );
  }
  const headerSection = headerLines.join("\n");
  const footerSection =
    "Instructions: Continue the task from the verified workspace state and progress above. " +
    "Inspect existing files and git status before editing; do not redo already-completed changes or commits.";

  // Reserve room for any prepended prompt_file + wrapper overhead (`loadPromptFile` separator & briefPrecedence).
  const wrapperOverhead = 1_024;
  const maxAvailableBytes = Math.max(
    0,
    MAX_PROMPT_BYTES - (hasPromptFile ? promptFileBytes + 2 : 0) - wrapperOverhead,
  );
  const headerBytes = Buffer.byteLength(headerSection, "utf8");
  const footerBytes = Buffer.byteLength(footerSection, "utf8");
  if (hasPromptFile && headerBytes + 4 > maxAvailableBytes) {
    const compact = `[Checkpoint Resume from ${prior.runId}; prior=${prior.state}]`;
    const tightLimit = Math.max(0, MAX_PROMPT_BYTES - promptFileBytes - 600);
    if (Buffer.byteLength(compact, "utf8") <= tightLimit) {
      assertPromptIsSendable(compact, { allowLeadingDash });
      return compact;
    }
    return "";
  }
  const includeFooter = headerBytes + footerBytes + 4 <= maxAvailableBytes;
  let remaining = Math.max(
    0,
    maxAvailableBytes - headerBytes - (includeFooter ? footerBytes + 4 : 2),
  );
  const takeBytes = (text: string): boolean => {
    const cost = Buffer.byteLength(text, "utf8") + 2;
    if (cost > remaining) return false;
    remaining -= cost;
    return true;
  };

  // Reserve caller guidance first so explicit user instructions are never squeezed out.
  let guidanceSection: string | undefined;
  if (question?.trim() && remaining > 64) {
    const prefix = "Additional guidance for this resumed run:\n";
    const guidanceBudget = Math.max(512, Math.floor(remaining * 0.4));
    const clipped = clipUtf8Bytes(
      scrub(question.trim()),
      Math.min(Math.max(0, remaining - Buffer.byteLength(prefix, "utf8") - 2), guidanceBudget),
    );
    if (clipped.text) {
      guidanceSection = `${prefix}${clipped.text}`;
      takeBytes(guidanceSection);
    }
  }

  // Reserve original task brief next.
  let briefSection: string | undefined;
  if (spec?.briefExcerpt && remaining > 128) {
    const basePrefix = hasPromptFile
      ? "Supplemental brief from prior run:\n"
      : `Original task brief${spec.briefTruncated ? " (excerpt)" : ""}:\n`;
    const maxBriefBytes = Math.max(0, remaining - Buffer.byteLength(basePrefix, "utf8") - 20);
    const clipped = clipUtf8Bytes(scrub(spec.briefExcerpt), maxBriefBytes);
    if (clipped.text) {
      const prefix = hasPromptFile
        ? "Supplemental brief from prior run:\n"
        : `Original task brief${spec.briefTruncated || clipped.truncated ? " (excerpt)" : ""}:\n`;
      briefSection = `${prefix}${clipped.text}`;
      takeBytes(briefSection);
    }
  }

  const middleSections: string[] = [];
  const git = liveGit ?? prior.writeSummary?.git;
  const gitLines = formatGitTruthBlock(git, redactOutput);
  if (gitLines.length) {
    const block = gitLines.join("\n");
    if (takeBytes(block)) middleSections.push(block);
  }

  const fileLines = formatWriteChangesBlock(prior.writeSummary, redactOutput);
  if (fileLines.length) {
    const block = fileLines.join("\n");
    if (takeBytes(block)) middleSections.push(block);
  }

  const turns = spec?.turns ?? [];
  if (turns.length > 0 && remaining > 256) {
    const selected: string[] = [];
    const header = `Recorded turn checkpoints (${turns.length}):`;
    let used = Buffer.byteLength(header, "utf8") + 2;
    const recentTurns = turns.slice(-6);
    for (let i = recentTurns.length - 1; i >= 0; i--) {
      const t = recentTurns[i]!;
      const meta = [
        `turn #${t.turn} (${t.kind})`,
        t.model ? `model=${scrub(t.model)}` : undefined,
        t.steps ? `steps=${t.steps}` : undefined,
        t.tokens ? `tokens=${t.tokens}` : undefined,
        t.timedOut ? "timed_out" : undefined,
        t.finishedReason ? `reason=${scrub(t.finishedReason)}` : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      const entryLines = [`- ${meta}`];
      if (t.excerpt) {
        const snippet = scrub(t.excerpt).slice(-600);
        entryLines.push(`  excerpt: ${snippet.replace(/\r?\n/g, " ")}`);
      }
      const entryText = entryLines.join("\n");
      const entryCost = Buffer.byteLength(entryText, "utf8") + 1;
      if (used + entryCost > Math.floor(remaining * 0.5)) break;
      used += entryCost;
      selected.unshift(entryText);
    }
    if (selected.length > 0) {
      const block = [header, ...selected].join("\n");
      if (takeBytes(block)) middleSections.push(block);
    }
  }

  // Prefer newer persisted crash partialOutput over an older turn checkpoint tail.
  const preferRecordPartial = Boolean(
    prior.partialOutput &&
    (prior.state === "interrupted" ||
      !spec ||
      (prior.finishedAt !== undefined && prior.finishedAt > spec.updatedAt)),
  );
  const tail = preferRecordPartial
    ? prior.partialOutput
    : (spec?.partialOutputTail ?? prior.partialOutput ?? prior.output);
  if (tail && tail.trim() && remaining > 128) {
    const clippedChars = scrubAndClip(tail.trim(), MAX_HANDOFF_PARTIAL_CHARS, redactOutput, true);
    if (clippedChars.text) {
      const prefix = "Last partial output before stopping (tail):\n";
      const byteClipped = clipUtf8Bytes(
        clippedChars.text,
        Math.max(0, remaining - Buffer.byteLength(prefix, "utf8") - 4),
        true,
      );
      if (byteClipped.text) {
        const label =
          clippedChars.truncated || byteClipped.truncated
            ? "Last partial output before stopping (tail):\n"
            : "Last partial output before stopping:\n";
        const block = `${label}${byteClipped.text}`;
        if (takeBytes(block)) middleSections.push(block);
      }
    }
  }

  const sections = [
    headerSection,
    ...(briefSection ? [briefSection] : []),
    ...middleSections,
    ...(guidanceSection ? [guidanceSection] : []),
    ...(includeFooter ? [footerSection] : []),
  ];
  const prompt = sections.join("\n\n");
  assertPromptIsSendable(prompt, { allowLeadingDash });
  return prompt;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function isOptString(v: unknown): v is string | undefined {
  return v === undefined || typeof v === "string";
}

function isOptBool(v: unknown): v is boolean | undefined {
  return v === undefined || typeof v === "boolean";
}

function isOptFiniteNum(v: unknown): v is number | undefined {
  return v === undefined || (typeof v === "number" && Number.isFinite(v));
}

function isValidTurnEntry(v: unknown): v is TurnProgressEntry {
  if (!v || typeof v !== "object") return false;
  const t = v as Record<string, unknown>;
  return (
    typeof t.turn === "number" &&
    Number.isFinite(t.turn) &&
    typeof t.at === "number" &&
    Number.isFinite(t.at) &&
    typeof t.kind === "string" &&
    VALID_TURN_KINDS.has(t.kind) &&
    isOptString(t.sessionId) &&
    isOptString(t.model) &&
    isOptFiniteNum(t.steps) &&
    isOptFiniteNum(t.tokens) &&
    isOptBool(t.timedOut) &&
    isOptString(t.finishedReason) &&
    isOptString(t.excerpt)
  );
}

function isValidResumeSpec(raw: unknown, expectedRunId: string): raw is ResumeSpec {
  if (!raw || typeof raw !== "object") return false;
  const s = raw as Record<string, unknown>;
  if (
    s.version !== 1 ||
    s.runId !== expectedRunId ||
    typeof s.tool !== "string" ||
    !s.tool ||
    typeof s.lane !== "string" ||
    !VALID_LANES.has(s.lane) ||
    typeof s.priority !== "string" ||
    !VALID_PRIORITIES.has(s.priority) ||
    typeof s.cwd !== "string" ||
    !s.cwd ||
    typeof s.timeoutSec !== "number" ||
    !Number.isFinite(s.timeoutSec) ||
    typeof s.updatedAt !== "number" ||
    !Number.isFinite(s.updatedAt) ||
    !Array.isArray(s.turns) ||
    !s.turns.every(isValidTurnEntry)
  ) {
    return false;
  }
  if (s.dirs !== undefined && !isStringArray(s.dirs)) return false;
  if (s.referenceDirs !== undefined && !isStringArray(s.referenceDirs)) return false;
  if (s.writableDirs !== undefined && !isStringArray(s.writableDirs)) return false;
  if (
    s.writeScope !== undefined &&
    (typeof s.writeScope !== "string" || !VALID_WRITE_SCOPES.has(s.writeScope))
  ) {
    return false;
  }
  if (s.writePaths !== undefined && !isStringArray(s.writePaths)) return false;
  if (
    s.writeProfiles !== undefined &&
    (!isStringArray(s.writeProfiles) || !s.writeProfiles.every((p) => VALID_WRITE_PROFILES.has(p)))
  ) {
    return false;
  }
  return (
    isOptBool(s.backup) &&
    isOptBool(s.briefPrecedence) &&
    isOptBool(s.sandbox) &&
    isOptString(s.agent) &&
    isOptString(s.project) &&
    isOptBool(s.remoteAgent) &&
    isOptBool(s.slashCommands) &&
    isOptString(s.jsonSchema) &&
    isOptFiniteNum(s.wrapUpSec) &&
    isOptFiniteNum(s.maxTokens) &&
    isOptFiniteNum(s.maxCacheReadTokens) &&
    isOptFiniteNum(s.idleTimeoutSec) &&
    isOptString(s.title) &&
    isOptString(s.promptFile) &&
    isOptString(s.promptSha256) &&
    isOptString(s.outputPath) &&
    isOptString(s.briefExcerpt) &&
    isOptBool(s.briefTruncated) &&
    isOptString(s.partialOutputTail)
  );
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Atomic file-backed checkpoint store under `<runStoreDir>/checkpoints/<runId>.json` (0600/0700). */
export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly dir: string) {}

  private fileFor(runId: string): string | null {
    if (!isValidRunId(runId)) return null;
    return path.join(this.dir, `${runId}.json`);
  }

  save(spec: ResumeSpec): boolean {
    const file = this.fileFor(spec.runId);
    if (!file) return false;
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      try {
        chmodSync(this.dir, 0o700);
      } catch {
        // best effort on non-POSIX filesystems
      }
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        writeFileSync(tmp, JSON.stringify(spec), { encoding: "utf8", mode: 0o600 });
        renameAtomicSync(tmp, file);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
      return true;
    } catch {
      // Read-only cache directory degrades cleanly without breaking delegation.
      return false;
    }
  }

  get(runId: string): ResumeSpec | null {
    const file = this.fileFor(runId);
    if (!file) return null;
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      return isValidResumeSpec(parsed, runId) ? parsed : null;
    } catch {
      return null;
    }
  }

  delete(runId: string): void {
    const file = this.fileFor(runId);
    if (!file) return;
    try {
      rmSync(file, { force: true });
    } catch {
      // ignore missing/unwritable
    }
  }

  prune(validRunIds: ReadonlySet<string>, now = Date.now()): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      const full = path.join(this.dir, name);
      if (name.endsWith(".json")) {
        const runId = name.slice(0, -5);
        if (!validRunIds.has(runId)) {
          try {
            rmSync(full, { force: true });
          } catch {
            // ignore
          }
        }
        continue;
      }
      const pidMatch = CP_TMP_PID_RE.exec(name);
      if (!pidMatch) continue;
      const tmpPid = Number(pidMatch[1]);
      const ownerAlive = tmpPid !== process.pid && isPidAlive(tmpPid);
      let old = false;
      try {
        old =
          now - statSync(full).mtimeMs >=
          (ownerAlive ? CP_TMP_LIVE_OWNER_STALE_MS : CP_TMP_STALE_MS);
      } catch {
        old = false;
      }
      if (old) {
        try {
          rmSync(full, { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

export class MemoryCheckpointStore implements CheckpointStore {
  private readonly map = new Map<string, ResumeSpec>();

  save(spec: ResumeSpec): boolean {
    this.map.set(spec.runId, structuredClone(spec));
    return true;
  }

  get(runId: string): ResumeSpec | null {
    const hit = this.map.get(runId);
    return hit ? structuredClone(hit) : null;
  }

  delete(runId: string): void {
    this.map.delete(runId);
  }

  prune(validRunIds: ReadonlySet<string>): void {
    for (const runId of this.map.keys()) {
      if (!validRunIds.has(runId)) this.map.delete(runId);
    }
  }
}
