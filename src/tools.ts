import { WRITE_PROFILES } from "./sandbox-profiles.js";
import path from "node:path";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { z } from "zod";
import { redact } from "./egress.js";
import { EFFORTS } from "./models.js";
import { AGY_STATUS_OUTPUT_SCHEMA, SET_MODEL_OUTPUT_SCHEMA } from "./live-runs.js";
import { ADVERSARIAL_CHAIN, COUNCIL_CHAIN, FAST_CHAIN, SEARCH_CHAIN } from "./routing.js";
import type { RunMode } from "./runner.js";
import {
  CANCEL_RUN_SCHEMA,
  flagValue,
  GET_RUN_SCHEMA,
  LIST_RUNS_SCHEMA,
  paths,
  safePath,
  SET_MODEL_SCHEMA,
  STATUS_SCHEMA,
  STEER_RUN_SCHEMA,
} from "./tool-schemas.js";
export {
  CANCEL_RUN_SCHEMA,
  GET_RUN_SCHEMA,
  LIST_RUNS_SCHEMA,
  SET_MODEL_SCHEMA,
  STATUS_SCHEMA,
  STEER_RUN_SCHEMA,
} from "./tool-schemas.js";

const OUTPUT_RULES =
  "Answer directly with no preamble or closing remarks. Be thorough but concise. " +
  "Cite file:line for every code-level finding.";

export function resolveFiles(files: string[], cwd: string): string[] {
  return files.map((f) => (path.isAbsolute(f) ? f : path.resolve(cwd, f)));
}

/** Most legs one `delegate_many` call may start; each is a full model run on shared quota. */
export const MAX_FANOUT = 8;

const text = () => z.string().regex(/\S/, "must not be empty or whitespace");

const commonShape = {
  title: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine((t) => !t.includes("\0"), "must not contain NUL bytes")
    .optional()
    .describe(
      "A short name for this run (e.g. `L1 · Verification evidence`). Shown by monitors in place of the prompt's first line; the prompt itself is unchanged.",
    ),
  cwd: safePath()
    .optional()
    .describe(
      "Absolute path to the working directory / project root. Defaults to the server's cwd.",
    ),
  dirs: paths()
    .optional()
    .describe(
      "Extra directories to add to agy's workspace, for cross-repo or worktree-vs-base analysis. On write runs they are writable and write-locked like `cwd`.",
    ),
  reference_dirs: paths()
    .optional()
    .describe(
      "Read-only context directories (shared briefs, a base checkout, another repo). Added to agy's workspace like `dirs`, but a write run never write-locks them and cannot write to them under `write_scope`, so lanes in separate worktrees that read the same material run in parallel.",
    ),
  scratch_dir: safePath()
    .optional()
    .describe(
      "Explicit writable scratch or external report folder allowed on both read-only runs and confined write runs (carved out of macOS sandbox, valid for `output_path`, and excluded from read-only violation alerts).",
    ),
  writable_dirs: paths()
    .optional()
    .describe(
      "Additional writable scratch or external report folders carved out of macOS read-only and `write_scope` confinement (cannot equal or enclose a read-only workspace root).",
    ),
  model: flagValue()
    .optional()
    .describe(
      'Override the model. Accepts a display name ("Gemini 4 Neon (High)"), an id ' +
        '("gemini-4-neon-high"), or a family selector ("gemini-neon@latest-high"). ' +
        "Normally omit — the tool routes automatically.",
    ),
  effort: z
    .enum(EFFORTS)
    .optional()
    .describe(
      "Reasoning tier supported by the selected model in `agy models`. A family selector " +
        "can choose its listed sibling at this tier. An exact model ID or label fixes the " +
        "variant: a conflicting effort is rejected. xhigh/max require a listed variant.",
    ),
  exclude_model_family: flagValue()
    .optional()
    .describe(
      'Exclude a model family or vendor prefix (e.g. "gemini-neon" or "gemini") when routing automatically.',
    ),
  priority: z
    .enum(["high", "normal", "low"])
    .optional()
    .describe(
      "Queue priority (`high` > `normal` > `low`). Read-only calls default to `high` and have a reserved fast lane; write calls default to `normal`.",
    ),
  background: z
    .boolean()
    .optional()
    .describe(
      "Return a persistent `run_id` immediately without waiting for agy to finish. Fetch results later with `get_run` (in-flight runs survive client disconnects and restarts under the default local daemon `AGY_DAEMON=auto`, or stop on server exit when `AGY_DAEMON=off`; finished records persist on disk).",
    ),
  wait_sec: z
    .number()
    .int()
    .min(0)
    .max(3600)
    .optional()
    .describe(
      "Wait up to N seconds for completion; if still running when N elapses, detach cleanly and return `run_id` without killing agy. Use 0 for immediate background dispatch.",
    ),
  timeout_sec: z
    .number()
    .int()
    .min(1)
    .max(7 * 24 * 3600)
    .optional()
    .describe(
      "Per-call execution time limit in seconds (starts when the run begins executing, after queueing). Overrides AGY_TIMEOUT.",
    ),
  wrap_up_sec: z
    .number()
    .int()
    .min(0)
    .max(600)
    .optional()
    .describe(
      "Opt-in soft-deadline wrap-up reserve in seconds (`0` disables). Splits `timeout_sec` into a work phase and, if the work phase times out with a session, a strictly read-only (`plan`) wrap-up summary turn. Overrides AGY_WRAP_UP_SEC.",
    ),
  max_tokens: z
    .number()
    .int()
    .min(100)
    .optional()
    .describe(
      "Per-call ceiling on the input tokens (system prompt, tool definitions, files read) plus output tokens that agy reports, added up over every turn. Cached reads do not count here; max_cache_read_tokens limits them. It is not an answer-length limit: the first turn alone often uses tens of thousands of input tokens, so a value such as 4000 stops the run before it can answer. To get a short answer, ask for one in the prompt. Stops agy cleanly mid-stream when reached, preserving partial output and session_id. Overrides AGY_MAX_TOKENS_PER_RUN.",
    ),
  max_cache_read_tokens: z
    .number()
    .int()
    .min(1000)
    .optional()
    .describe(
      "Per-call cached-read token ceiling (agy reports cache reads apart from max_tokens). Stops agy cleanly mid-stream when reached, preserving partial output and session_id. Overrides AGY_MAX_CACHE_READ_TOKENS_PER_RUN.",
    ),
  max_queue_wait_sec: z
    .number()
    .int()
    .min(1)
    .max(7 * 24 * 3600)
    .optional()
    .describe(
      "Fail fast without spawning agy if this call waits longer than N seconds in the admission queue, dependency gate, or host-load gate.",
    ),
  after: z
    .array(flagValue())
    .min(1)
    .max(16)
    .optional()
    .describe(
      "Dependency run_ids that must all reach `completed` before this run starts (does not hold concurrency slots or write locks while waiting; fails fast as `not_started` if any dependency fails, times out, or is cancelled).",
    ),
  idle_timeout_sec: z
    .number()
    .int()
    .min(10)
    .max(7 * 24 * 3600)
    .optional()
    .describe(
      "Opt-in mid-run idle/stall watchdog in seconds: stops agy cleanly (preserving partial output and session_id) if stdout, stderr, and log output all go silent for N seconds. Overrides AGY_IDLE_STALL_SEC.",
    ),
  idempotency_key: flagValue()
    .optional()
    .describe(
      "Caller-chosen key for deduplicating retries: re-sending the same key attaches to the earlier run with that key (excluding cancelled reads, cancelled queued runs and pre-spawn `not_started` failures), instead of spawning a duplicate. A started write keeps its key even after cancellation. Inspect changes before retrying. Reusing a key with different execution or output choices is rejected; pass `retry_failed: true` to deliberately start the next numbered attempt after a failed, timed_out, interrupted, or a cancelled started write run.",
    ),
  retry_failed: z
    .boolean()
    .optional()
    .describe(
      "When true with `idempotency_key`, starts the next numbered attempt (`attempt: #2`, `#3`, ...) if the latest run for this key ended in failed, timed_out, interrupted, or a cancelled started write. Active (queued/running) and completed runs are still reused and never duplicated.",
    ),
  allow_duplicate: z
    .boolean()
    .optional()
    .describe(
      "Allow dispatching an identical write run even when an active copy is already queued or running.",
    ),
  client_ref: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/, "letters, digits, '_' and '-' only, at most 128")
    // Reported back verbatim: a value redaction would rewrite could never be matched.
    .refine((v) => redact(v).text === v, "must not look like a credential")
    .optional()
    .describe(
      "Set by a client such as the AGY monitor to find this call's run in agy_status (as `clientRef`). Leave unset.",
    ),
  brief_precedence: z
    .boolean()
    .optional()
    .describe(
      "Prepend an authoritative directive stating this brief overrides conflicting AGENTS.md, CLAUDE.md, GEMINI.md, and global commit/branch rules.",
    ),
  slash_commands: z
    .boolean()
    .optional()
    .describe(
      "Let agy expand your slash commands and skills into the prompt. Off by default: a " +
        "hostile file in the workspace can otherwise steer the delegated model.",
    ),
  agent: flagValue()
    .optional()
    .describe(
      "Antigravity agent name from `agy agents` (or `agy_status`) to run for this session.",
    ),
  project: flagValue()
    .optional()
    .describe(
      "Antigravity project ID or name (`--project`) for a new session. Cannot be combined with `session_id`.",
    ),
  remote_agent: z
    .boolean()
    .optional()
    .describe(
      "Run this session using Antigravity cloud remote agents (`--remote-agent`, optionally paired with `project`).",
    ),
};

const writeControlShape = {
  write: z.boolean().optional().describe("Allow file edits and command execution. Off by default."),
  write_scope: z
    .enum(["unrestricted", "workspace", "paths"])
    .optional()
    .describe(
      "Confine a write run to the workspace roots (`workspace`, automatically carving out linked git worktree metadata) or exact `write_paths` (`paths`) via macOS Seatbelt + post-run verification. Use `scratch_dir`/`writable_dirs` for external report folders and `write_profiles` for build caches or Docker sockets.",
    ),
  write_paths: paths()
    .optional()
    .describe(
      'Limit a write run to these exact files or directories (e.g. ["docs/spec.md"]). Implies `write_scope: "paths"`.',
    ),
  write_profiles: z
    .array(z.enum(WRITE_PROFILES))
    .optional()
    .describe(
      "Opt-in capability profiles carved out of macOS write confinement without adding write locks: `go`, `node`, `rust`, `python`, `caches` (all four), `docker` (Docker/Colima/OrbStack sockets), or `sockets` (Docker + Postgres/runtime Unix sockets). Merged with `AGY_WRITE_PROFILES`.",
    ),
  backup: z
    .boolean()
    .optional()
    .describe(
      "Save pre-run backup copies of modified/deleted files (including gitignored files) before executing a write run.",
    ),
  on_write_conflict: z
    .enum(["queue", "refuse"])
    .optional()
    .describe(
      "What a write run does when another run holds the write lock on its worktree: `queue` (default) waits its turn; `refuse` fails at dispatch with the holder's run id, starting nothing.",
    ),
};

const fileIoShape = {
  prompt_file: safePath()
    .optional()
    .describe(
      "Path (relative to cwd or absolute, confined to workspace/allowed roots) to a UTF-8 file containing the task brief. Recorded with its SHA-256 hash on the run record. For `delegate`, `prompt` may be omitted when `prompt_file` is supplied; otherwise the file brief is prepended.",
    ),
  output_path: safePath()
    .optional()
    .describe(
      'Path (relative to cwd or absolute) where scrubbed full run output is written atomically when the run ends (even if inline output is truncated). A run that failed, timed out, hit max_tokens or was cancelled writes whatever text it produced, headed by a partial-output line; a run that produced no text writes nothing. On read-only runs, must sit inside an explicit `scratch_dir` or `writable_dirs`; under `write_scope: "paths"`, must sit inside `write_paths`/`writable_dirs`; never inside `.git`.',
    ),
};

const structuredShape = {
  schema: z
    .string()
    .refine((s) => !s.includes("\0"), "must not contain NUL bytes")
    .refine((s) => !/^\s*-/.test(s), "must not start with '-'")
    .optional()
    .describe(
      "JSON Schema (as a string) constraining the answer. Returns structuredContent as well " +
        "as text. Costs noticeably more latency and tokens, so use it only when you will parse " +
        "the result.",
    ),
};

/**
 * The arguments the server itself reads to route a call, as opposed to the
 * arguments a tool turns into a prompt.
 */
export const ROUTING_ARGS = z.object({
  ...commonShape,
  ...fileIoShape,
  ...structuredShape,
  ...writeControlShape,
  session_id: flagValue().optional(),
  different_family_from_session: flagValue().optional(),
  sandbox: z.boolean().optional(),
});

type ToolSchema = z.ZodObject<z.ZodRawShape>;
export type Privilege = "read-only" | "caller-chooses";
export type ToolKind =
  | "delegate"
  | "fanout"
  | "status"
  | "configure"
  | "get_run"
  | "list_runs"
  | "cancel_run"
  | "steer_run";

export interface ToolDef {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  schema: ToolSchema;
  /** Optional MCP outputSchema; when set, non-error calls return matching structuredContent. */
  outputSchema?: ToolSchema;
  /** Model preference order. Omitted when the tool has no say — `follow_up` reuses its session's model. */
  chain?: string[];
  privilege: Privilege;
  kind: ToolKind;
  buildPrompt(args: unknown, cwd: string): string;
  extraDirs(args: unknown, cwd: string): string[];
  touchedPaths(args: unknown, cwd: string): string[];
}

export function modeFor(tool: ToolDef, write: boolean | undefined): RunMode {
  if (tool.privilege === "read-only") return "plan";
  return write ? "accept-edits" : "plan";
}

function defineTool<S extends ToolSchema>(def: {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  schema: S;
  outputSchema?: ToolSchema;
  chain?: string[];
  privilege: Privilege;
  kind?: ToolKind;
  prompt(args: z.output<S>, cwd: string): string;
  paths?(args: z.output<S>, cwd: string): string[];
}): ToolDef {
  const { prompt, paths, kind, ...rest } = def;
  const pathsOf = (args: unknown, cwd: string) => paths?.(def.schema.parse(args), cwd) ?? [];
  return {
    ...rest,
    kind: kind ?? "delegate",
    buildPrompt: (args, cwd) => prompt(def.schema.parse(args), cwd),
    extraDirs: (args, cwd) => [...new Set(pathsOf(args, cwd).map((p) => path.dirname(p)))],
    touchedPaths: pathsOf,
  };
}

export const TOOLS: ToolDef[] = [
  defineTool({
    name: "analyze_files",
    description:
      "Delegate file analysis to the Antigravity CLI (Gemini): logs, database dumps, generated " +
      "code, cross-file reviews and comparisons. The files stay out of your context; only the " +
      "answer comes back. Use this when the material would crowd your context and you need an " +
      "answer about it, not its exact text. Read a file yourself when you will edit it or must " +
      "quote it: each call is a separate model run that re-reads the files and spends quota. " +
      "Large video files (such as .mp4) are processed upstream by agy and can stall on long " +
      "clips or parallel calls; serialize video runs, set idle_timeout_sec, or pass extracted " +
      "frame images plus audio instead.",
    annotations: {
      title: "Analyze Files",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: z.object({
      files: paths().min(1).describe("File paths to analyze (relative to cwd or absolute)."),
      question: text().describe("What you want to know about these files."),
      ...commonShape,
      ...fileIoShape,
      ...structuredShape,
    }),
    chain: FAST_CHAIN,
    privilege: "read-only",
    paths: (args, cwd) => resolveFiles(args.files, cwd),
    prompt(args, cwd) {
      const files = resolveFiles(args.files, cwd);
      return (
        `Read and analyze these files:\n${files.map((f) => `- ${f}`).join("\n")}\n\n` +
        `Question: ${args.question}\n\n${OUTPUT_RULES}`
      );
    },
  }),
  defineTool({
    name: "deep_search",
    description:
      "Delegate codebase archaeology to the Antigravity CLI: git log/diff/blame spelunking, " +
      "wide greps across a repo, 'when/why did X change', 'where is Y used'. " +
      "Use this when answering would take many search commands; their output stays out of your " +
      "context. Run a single grep, or a lookup whose location you know, yourself.",
    annotations: {
      title: "Deep Search",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: z.object({
      query: text().describe(
        "What to find, e.g. 'when was the auth middleware refactored and why'.",
      ),
      ...commonShape,
      ...fileIoShape,
      ...structuredShape,
    }),
    chain: SEARCH_CHAIN,
    privilege: "read-only",
    prompt(args) {
      return (
        `Search this repository to answer the following. Use git log, git diff, git blame, ` +
        `and grep as needed.\n\nQuery: ${args.query}\n\n` +
        `Report findings with commit hashes where relevant. ${OUTPUT_RULES}`
      );
    },
  }),
  defineTool({
    name: "web_lookup",
    description:
      "Delegate a web/documentation lookup to the Antigravity CLI (Gemini with web access): " +
      "library docs, API references, error messages, current versions, external knowledge. " +
      "Use this when you need information you don't have or that may be newer than your training data.",
    annotations: {
      title: "Web Lookup",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z.object({
      query: text().describe("What to look up on the web."),
      ...commonShape,
      ...fileIoShape,
      ...structuredShape,
    }),
    chain: SEARCH_CHAIN,
    privilege: "read-only",
    prompt(args) {
      return `Look up on the web: ${args.query}\n\nInclude source URLs for key claims. ${OUTPUT_RULES}`;
    },
  }),
  defineTool({
    name: "adversarial_review",
    description:
      "Get an adversarial review from a dedicated reviewer model (set via `set_model(reviewer_model)` or AGY_REVIEWER_MODEL) " +
      "or a different model family from a prior session (`different_family_from_session`). " +
      "Pass either `content` or `files` — a call with neither is rejected. " +
      "Pass `schema` to get ranked findings back as data instead of prose.",
    annotations: {
      title: "Adversarial Review",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: z
      .object({
        content: z
          .string()
          .optional()
          .describe("Inline content to review (plan, diff, code snippet)."),
        files: paths().optional().describe("File paths to review instead of inline content."),
        focus: z
          .string()
          .optional()
          .describe("Optional focus area, e.g. 'security', 'concurrency'."),
        different_family_from_session: flagValue()
          .optional()
          .describe(
            "Session ID of the implementer run; automatically routes this review to a different model family.",
          ),
        ...commonShape,
        ...fileIoShape,
        ...structuredShape,
      })
      .refine((a) => Boolean(a.content?.trim()) || Boolean(a.files?.length), {
        message: "adversarial_review requires either `content` or `files`.",
      }),
    chain: ADVERSARIAL_CHAIN,
    privilege: "read-only",
    paths: (args, cwd) => resolveFiles(args.files ?? [], cwd),
    prompt(args, cwd) {
      const sections: string[] = [];
      if (args.content?.trim()) {
        sections.push(`Review the following:\n\n${args.content}`);
      }
      if (args.files?.length) {
        sections.push(
          `Read and review these files:\n${resolveFiles(args.files, cwd)
            .map((f) => `- ${f}`)
            .join("\n")}`,
        );
      }
      const subject = sections.join("\n\n");
      const focus = args.focus ? `\nFocus especially on: ${args.focus}.` : "";
      return (
        `You are an adversarial reviewer. Find real flaws: bugs, edge cases, security issues, ` +
        `performance traps, unstated assumptions, and simpler alternatives.${focus}\n\n${subject}\n\n` +
        `Rank findings by severity (critical/major/minor) and justify each. ` +
        `Do not pad with praise or restate the input. ${OUTPUT_RULES}`
      );
    },
  }),
  defineTool({
    name: "follow_up",
    description:
      "Continue a previous Antigravity session by `session_id`, OR resume paused/interrupted/failed " +
      "work by `resume_run_id` (or bulk-recover with `resume_run_ids` / `resume_state`). " +
      "With `session_id`, full prior context stays on agy's side; pass `model` for a second opinion " +
      'on the same history. With `resume_run_id` / bulk recovery, `resume_mode: "checkpoint"` ' +
      "(default) starts a cheap fresh session from the saved brief, live git truth, turn checkpoints, " +
      "and partial output tail (zero conversation replay, routes around cooling quota models); pass " +
      '`resume_mode: "session"` to reopen the prior agy conversation instead. ' +
      "Recovery uses the saved workspace. Only `resume_state` accepts a `cwd` filter. Inspect the successor of an already resumed run. Read-only by default. Pass `write: true` to continue edits on a prior write run.",
    annotations: {
      title: "Follow Up",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z
      .object({
        session_id: flagValue()
          .optional()
          .describe("The session id returned by a previous Antigravity MCP call."),
        question: text()
          .optional()
          .describe(
            "The follow-up question (required with `session_id`; optional guidance when resuming via `resume_run_id`, `resume_run_ids`, or `resume_state`).",
          ),
        resume_run_id: flagValue()
          .optional()
          .describe(
            "Resume one paused, interrupted, timed_out, or failed run by run_id (mutually exclusive with `session_id`, `resume_run_ids`, and `resume_state`).",
          ),
        resume_run_ids: z
          .array(flagValue())
          .min(1)
          .max(50)
          .optional()
          .describe(
            "Bulk-resume a specific list of paused/interrupted/failed run_ids in background mode, returning per-run receipts and `resumed_run_ids`.",
          ),
        resume_state: z
          .enum(["paused", "interrupted", "paused_or_interrupted"])
          .optional()
          .describe(
            "Bulk-resume recent runs matching this recovery state (`paused`, `interrupted`, or `paused_or_interrupted`), filtered by optional `cwd`, `max_age_sec`, and `limit`.",
          ),
        resume_mode: z
          .enum(["checkpoint", "session"])
          .optional()
          .describe(
            'How to resume `resume_run_id` / bulk targets: "checkpoint" (default, cheap fresh session from brief + live git truth + partial output, zero L2 history replay) or "session" (reopen prior `session_id`).',
          ),
        dry_run: z
          .boolean()
          .optional()
          .describe("Preview bulk recovery candidates without dispatching any runs."),
        max_age_sec: z
          .number()
          .int()
          .min(60)
          .max(30 * 24 * 3600)
          .optional()
          .describe("Max age in seconds for `resume_state` bulk selection (default 86400 = 24h)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max runs to process in one bulk recovery call (default 20, max 50)."),
        ...writeControlShape,
        ...commonShape,
        ...fileIoShape,
        ...structuredShape,
      })
      .refine(
        (a) => {
          const hasSession = Boolean(a.session_id);
          const hasSingleResume = Boolean(a.resume_run_id);
          const hasBulkResume = Boolean(a.resume_run_ids?.length || a.resume_state);
          return Number(hasSession) + Number(hasSingleResume) + Number(hasBulkResume) === 1;
        },
        {
          message:
            "follow_up requires exactly one mode: `session_id` (+ `question`), `resume_run_id`, or bulk `resume_run_ids`/`resume_state`.",
        },
      )
      .refine((a) => !a.session_id || Boolean(a.question?.trim()), {
        message: "follow_up with `session_id` requires a non-empty `question`.",
      })
      .refine((a) => !(a.resume_run_ids?.length && a.resume_state), {
        message: "Pass either `resume_run_ids` or `resume_state`, not both.",
      })
      .refine((a) => !a.dry_run || Boolean(a.resume_run_ids?.length || a.resume_state), {
        message: "`dry_run` is only supported with bulk `resume_run_ids` or `resume_state`.",
      })
      .superRefine((a, ctx) => {
        const reject = (...keys: (keyof typeof a)[]) => {
          for (const key of keys) {
            if (a[key] !== undefined) {
              ctx.addIssue({
                code: "custom",
                path: [key],
                message: `${key} is unsupported in this follow_up mode.`,
              });
            }
          }
        };
        if (a.session_id) {
          reject("resume_mode", "max_age_sec", "limit");
          return;
        }
        // Checkpoint recovery reuses saved routing and cannot honor new admission controls.
        reject(
          "dirs",
          "reference_dirs",
          "scratch_dir",
          "writable_dirs",
          "slash_commands",
          "agent",
          "project",
          "remote_agent",
          "prompt_file",
          "schema",
          "after",
          "max_queue_wait_sec",
          "idempotency_key",
          "retry_failed",
          "on_write_conflict",
        );
        if (!a.resume_state) reject("cwd", "max_age_sec");
        if (a.resume_run_id) reject("limit");
        else {
          reject("wait_sec", "title", "output_path");
          if (a.background === false) reject("background");
        }
      }),
    privilege: "caller-chooses",
    prompt(args) {
      return args.question ?? "";
    },
  }),
  defineTool({
    name: "delegate",
    description:
      "Raw delegation to the Antigravity CLI for heavy tasks that don't fit the other tools. " +
      "Read-only by default; pass `write: true` to edit files (with automatic per-run changed-file hashes, " +
      "optional `write_scope`/`write_paths` confinement, and optional `backup: true`). " +
      "Pass `background: true` or `wait_sec` to avoid host tool timeouts and fetch results via `get_run`.",
    annotations: {
      title: "Delegate Task",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z
      .object({
        prompt: text()
          .optional()
          .describe("The complete task prompt for agy. Optional when `prompt_file` is supplied."),
        ...writeControlShape,
        sandbox: z.boolean().optional().describe("Run agy with terminal restrictions enabled."),
        ...commonShape,
        ...fileIoShape,
        ...structuredShape,
      })
      .refine((a) => Boolean(a.prompt?.trim()) || Boolean(a.prompt_file?.trim()), {
        message: "delegate requires either `prompt` or `prompt_file`.",
      }),
    chain: FAST_CHAIN,
    privilege: "caller-chooses",
    prompt(args) {
      return args.prompt ?? "";
    },
  }),
  defineTool({
    name: "delegate_many",
    description:
      "Fan one question out to several models at once (a council, with a disagreement report), " +
      "or fan several sub-tasks out to one model. Runs behind the same concurrency cap as " +
      "everything else, so it queues rather than stampedes the shared quota. Read-only: no leg " +
      "can edit files, so make changes with separate `delegate` calls that pass `write: true`.",
    annotations: {
      title: "Delegate Many",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    schema: z
      .object({
        prompt: text().optional().describe("One prompt to send to every model in `models`."),
        tasks: z
          .array(text())
          .min(1)
          .max(MAX_FANOUT)
          .optional()
          .describe(`Several prompts to run, each as its own delegation (at most ${MAX_FANOUT}).`),
        models: z
          .array(flagValue())
          .min(1)
          .max(MAX_FANOUT)
          .refine((m) => new Set(m).size === m.length, "must not list a model twice")
          .optional()
          .describe(
            `Models to ask with \`prompt\` (at most ${MAX_FANOUT}). Defaults to a ` +
              "multi-family Gemini/Claude council.",
          ),
        ...commonShape,
      })
      .refine((a) => Boolean(a.prompt) !== Boolean(a.tasks), {
        message: "delegate_many requires exactly one of `prompt` or `tasks`.",
      })
      .refine((a) => !(a.tasks && a.models), {
        message:
          "delegate_many runs `tasks` on the automatic route; pass `models` only with `prompt`.",
      })
      .refine((a) => !(a.model && a.models), {
        message: "delegate_many accepts either singular `model` or `models`, not both.",
      }),
    chain: COUNCIL_CHAIN,
    privilege: "read-only",
    kind: "fanout",
    prompt(args) {
      return args.prompt ?? (args.tasks ?? []).join("\n\n");
    },
  }),
  defineTool({
    name: "set_model",
    description:
      "Choose the default model, optional dedicated `reviewer_model` for `adversarial_review`, " +
      "and optional per-tool `tool_efforts` (e.g. xhigh for delegate, high for adversarial_review). " +
      "Saved for this machine; explicit per-call `model`/`effort` always wins.",
    annotations: {
      title: "Set Default Model",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: SET_MODEL_SCHEMA,
    outputSchema: SET_MODEL_OUTPUT_SCHEMA,
    privilege: "read-only",
    kind: "configure",
    prompt() {
      return "";
    },
  }),
  defineTool({
    name: "agy_status",
    description:
      "Live status of this bridge: active and queued runs (with run_id, tool, lane, priority, " +
      "model, cwd, elapsed times, session_id), concurrency limits, recent persisted runs, " +
      "tokens by model (including incomplete-usage details), quota cooldowns, account quota, " +
      "model/reviewer/effort configuration, and agy version/flags.",
    annotations: {
      title: "Antigravity Status",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: STATUS_SCHEMA,
    outputSchema: AGY_STATUS_OUTPUT_SCHEMA,
    privilege: "read-only",
    kind: "status",
    prompt() {
      return "";
    },
  }),
  defineTool({
    name: "get_run",
    description:
      "Fetch the status, session_id, token usage, changed files, and full/partial output of any " +
      "run by `run_id`, or wait for the first of several background runs to finish via `run_ids` " +
      "(from live memory or persisted disk storage - finished records survive restarts). " +
      "Pass `wait_sec` to block up to N seconds waiting for completion. The cap is 3600 s; for a " +
      "longer run, call get_run again with the same run_id(s).",
    annotations: {
      title: "Get Run Result",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: GET_RUN_SCHEMA,
    privilege: "read-only",
    kind: "get_run",
    prompt() {
      return "";
    },
  }),
  defineTool({
    name: "list_runs",
    description:
      "List active and persisted recent delegation runs across this server and previous sessions, " +
      "showing run_id, state, tool, lane, priority, model, cwd, elapsed time, session_id, tokens, and changed-file counts.",
    annotations: {
      title: "List Runs",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: LIST_RUNS_SCHEMA,
    privilege: "read-only",
    kind: "list_runs",
    prompt() {
      return "";
    },
  }),
  defineTool({
    name: "cancel_run",
    description:
      "Request cancellation or checkpointed pause (`pause: true`) of an in-flight run, or dequeue a waiting run. " +
      "Check the outcome for pending or unconfirmed stops. Inspect write effects before retrying. You can also " +
      "toggle drain mode (`drain: true`/`false`) to refuse new dispatches while letting active " +
      "runs finish until `safe_to_update` is true. Pass `run_id`, `all_queued: true`, `all: true`, or `drain`.",
    annotations: {
      title: "Cancel Run",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    },
    schema: CANCEL_RUN_SCHEMA,
    privilege: "read-only",
    kind: "cancel_run",
    prompt() {
      return "";
    },
  }),
  defineTool({
    name: "steer_run",
    description:
      "Send a message to one or more queued or running delegations (a correction, narrower scope, " +
      "or changed rule) without cancelling them. Target a single `run_id`, a list of `run_ids`, " +
      'or `all_active: true` (returns per-run receipts). With `mode: "append"` (default), queued ' +
      "runs fold the message into turn 1 and running runs receive it at the next turn boundary " +
      'inside the same run (same slot, write lock, and token budget). With `mode: "replace"`, ' +
      "replaces a queued run's prompt in place before turn 1 starts (refused once running). " +
      'With `mode: "interrupt"`, cleanly interrupts an active turn and immediately runs the ' +
      "steering turn inside the same run, slot, and write lock (opt-in). " +
      "Steering a finished run is refused; use follow_up with its session_id. For delegate_many, " +
      "steer a leg's run_id.",
    annotations: {
      title: "Steer Run",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    schema: STEER_RUN_SCHEMA,
    privilege: "read-only",
    kind: "steer_run",
    prompt() {
      return "";
    },
  }),
];

export const TOOLS_BY_NAME: ReadonlyMap<string, ToolDef> = new Map(TOOLS.map((t) => [t.name, t]));
