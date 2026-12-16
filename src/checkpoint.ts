import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Lane, Priority } from "./concurrency.js";
import { renameAtomicSync } from "./cooldown-store.js";
import type { WriteScope } from "./delegation-types.js";
import { redact } from "./egress.js";
import type { FailureKind } from "./failure.js";
import type { GitTruthSummary, RunRecord, WriteSummary } from "./run-store.js";
import { isValidRunId } from "./run-store.js";
import { assertPromptIsSendable } from "./runner-args.js";
import type { WriteProfile } from "./sandbox-profiles.js";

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
  save(spec: ResumeSpec): void;
  get(runId: string): ResumeSpec | null;
  delete(runId: string): void;
  prune(validRunIds: ReadonlySet<string>): void;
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
  const { capturedAt, reason, spec, record } = params;
  const turnCount = Math.max(spec?.turns.length ?? 0, record.numTurns ?? 0);
  const lastStep = record.lastStep ?? record.liveSteps;
  const promptFile = spec?.promptFile ?? record.promptFile;
  const promptSha256 = spec?.promptSha256 ?? record.promptSha256;
  const outputPath = spec?.outputPath ?? record.outputPath;
  const hasBrief = Boolean(promptFile || spec?.briefExcerpt);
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
  };
}

/**
 * Decides whether a failed run stopped mid-work on a recoverable condition and
 * should transition to `paused` instead of `failed` (`AG-22`).
 *
 * Pre-start failures, token-budget ceilings, unconfirmed child kills, fan-out
 * parents, and zero-work failures remain `failed`.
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
  if (opts.finishedReason === "idle_stall") {
    return { pause: true, reason: "idle_stall" };
  }
  if (!midWork) return { pause: false };
  if (opts.failureKind === "quota") return { pause: true, reason: "quota" };
  if (opts.failureKind === "unauthenticated") return { pause: true, reason: "unauthenticated" };
  if (opts.failureKind === "network") return { pause: true, reason: "network" };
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
    lines.push("- Working tree: clean");
  }
  return lines;
}

function formatWriteChangesBlock(
  summary: WriteSummary | undefined,
  redactOutput: boolean,
): string[] {
  if (!summary || summary.totalChanged === 0) return [];
  const scrub = (s: string) => (redactOutput ? redact(s).text : s);
  const lines = [`Files modified before interruption (${summary.totalChanged} total):`];
  for (const f of summary.changedFiles.slice(0, 30)) {
    lines.push(`- [${f.status}] ${scrub(f.path)}`);
  }
  if (summary.totalChanged > 30) {
    lines.push(`- ... and ${summary.totalChanged - 30} more file(s)`);
  }
  return lines;
}

/**
 * Builds a compact, scrubbed fresh-session continuation prompt from the saved
 * checkpoint, live git truth, turn history, and optional caller guidance.
 *
 * When `hasPromptFile` is true, the original brief is passed via `prompt_file`
 * rather than duplicated inline here.
 */
export function buildCheckpointHandoffPrompt(params: {
  prior: RunRecord;
  spec: ResumeSpec | null;
  liveGit?: GitTruthSummary;
  hasPromptFile: boolean;
  question?: string;
  redactOutput: boolean;
  allowLeadingDash: boolean;
}): string {
  const { prior, spec, liveGit, hasPromptFile, question, redactOutput, allowLeadingDash } = params;
  const scrub = (s: string) => (redactOutput ? redact(s).text : s);
  const sections: string[] = [];

  const reason =
    prior.checkpoint?.reason ?? prior.failureKind ?? prior.finishedReason ?? prior.state;
  const headerLines = [
    `[Checkpoint Resume from ${prior.runId}]`,
    `Prior state: ${prior.state} (reason: ${scrub(reason)})`,
    `Prior tool: ${prior.tool} | lane: ${prior.lane}${prior.model ? ` | prior model: ${scrub(prior.model)}` : ""}`,
  ];
  if (prior.lastStep !== undefined) headerLines.push(`Last observed step: ${prior.lastStep}`);
  if (prior.promptFile) {
    headerLines.push(
      `Authoritative brief file: ${scrub(prior.promptFile)}${prior.promptSha256 ? ` (sha256:${prior.promptSha256.slice(0, 12)})` : ""}`,
    );
  }
  sections.push(headerLines.join("\n"));

  if (!hasPromptFile && spec?.briefExcerpt) {
    sections.push(
      `Original task brief${spec.briefTruncated ? " (excerpt)" : ""}:\n${scrub(spec.briefExcerpt)}`,
    );
  } else if (hasPromptFile && spec?.briefExcerpt) {
    sections.push(`Supplemental brief from prior run:\n${scrub(spec.briefExcerpt)}`);
  }

  const git = liveGit ?? prior.writeSummary?.git;
  const gitLines = formatGitTruthBlock(git, redactOutput);
  if (gitLines.length) sections.push(gitLines.join("\n"));

  const fileLines = formatWriteChangesBlock(prior.writeSummary, redactOutput);
  if (fileLines.length) sections.push(fileLines.join("\n"));

  const turns = spec?.turns ?? [];
  if (turns.length > 0) {
    const turnLines = [`Recorded turn checkpoints (${turns.length}):`];
    for (const t of turns.slice(-6)) {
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
      turnLines.push(`- ${meta}`);
      if (t.excerpt) {
        const snippet = scrub(t.excerpt).slice(-600);
        turnLines.push(`  excerpt: ${snippet.replace(/\r?\n/g, " ")}`);
      }
    }
    sections.push(turnLines.join("\n"));
  }

  const tail = spec?.partialOutputTail ?? prior.partialOutput ?? prior.output;
  if (tail && tail.trim()) {
    const clipped = scrubAndClip(tail.trim(), MAX_HANDOFF_PARTIAL_CHARS, redactOutput, true);
    if (clipped.text) {
      sections.push(
        `Last partial output before stopping${clipped.truncated ? " (tail)" : ""}:\n${clipped.text}`,
      );
    }
  }

  if (question?.trim()) {
    sections.push(`Additional guidance for this resumed run:\n${scrub(question.trim())}`);
  }

  sections.push(
    "Instructions: Continue the task from the verified workspace state and progress above. " +
      "Inspect existing files and git status before editing; do not redo already-completed changes or commits.",
  );

  const prompt = sections.join("\n\n");
  assertPromptIsSendable(prompt, { allowLeadingDash });
  return prompt;
}

/** Atomic file-backed checkpoint store under `<runStoreDir>/checkpoints/<runId>.json` (0600/0700). */
export class FileCheckpointStore implements CheckpointStore {
  constructor(private readonly dir: string) {}

  private fileFor(runId: string): string | null {
    if (!isValidRunId(runId)) return null;
    return path.join(this.dir, `${runId}.json`);
  }

  save(spec: ResumeSpec): void {
    const file = this.fileFor(spec.runId);
    if (!file) return;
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
        rmSync(tmp, { force: true });
        throw err;
      }
    } catch {
      // Read-only cache directory degrades cleanly without breaking delegation.
    }
  }

  get(runId: string): ResumeSpec | null {
    const file = this.fileFor(runId);
    if (!file) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as ResumeSpec;
      if (!parsed || typeof parsed !== "object" || parsed.runId !== runId || parsed.version !== 1) {
        return null;
      }
      return parsed;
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

  prune(validRunIds: ReadonlySet<string>): void {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const runId = name.slice(0, -5);
      if (!validRunIds.has(runId)) {
        try {
          rmSync(path.join(this.dir, name), { force: true });
        } catch {
          // ignore
        }
      }
    }
  }
}

export class MemoryCheckpointStore implements CheckpointStore {
  private readonly map = new Map<string, ResumeSpec>();

  save(spec: ResumeSpec): void {
    this.map.set(spec.runId, structuredClone(spec));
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
