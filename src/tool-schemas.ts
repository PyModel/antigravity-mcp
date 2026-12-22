import { z } from "zod";
import { EFFORTS } from "./models.js";
import { MAX_STEER_CHARS, MAX_STEER_REPLACE_CHARS } from "./steering.js";

export const flagValue = () =>
  z.string().trim().min(1).max(512).regex(/^[^-]/, "must not start with '-'");

export const safePath = () =>
  z
    .string()
    .min(1)
    .refine((p) => !p.includes("\0"), "must not contain NUL bytes")
    .refine((p) => !/^\s*-/.test(p), "must not start with '-'");

export const paths = () => z.array(safePath()).max(256);

export const SET_MODEL_SCHEMA = z.object({
  model: flagValue()
    .optional()
    .describe(
      'Primary model: a display name ("Gemini 4 Neon (High)"), an id ("gemini-4-neon-high"), ' +
        'or a family selector ("gemini-neon@latest-high"). Omit to accept the default.',
    ),
  effort: z
    .enum(EFFORTS)
    .optional()
    .describe("The tier the user chose. Omit to take the tier the model name carries."),
  reviewer_model: flagValue()
    .optional()
    .describe(
      "Dedicated default model for `adversarial_review` so reviews use an independent model instead of the implementer's saved model.",
    ),
  reviewer_effort: z
    .enum(EFFORTS)
    .optional()
    .describe("Optional reasoning tier for `reviewer_model`."),
  tool_efforts: z
    .record(z.string(), z.enum(EFFORTS))
    .optional()
    .describe(
      'Per-tool effort defaults, e.g. { "delegate": "xhigh", "adversarial_review": "high", "deep_search": "medium" }.',
    ),
});

export const STATUS_SCHEMA = z.object({
  detail: z
    .enum(["live", "full"])
    .optional()
    .describe(
      '"full" (default) probes live account quota, models, and agents; "live" returns an ' +
        "instant in-memory snapshot of active/recent runs, spend, cooldowns, and warm sessions " +
        "with zero subprocess spawns (for UI live polling).",
    ),
  force_refresh: z
    .boolean()
    .optional()
    .describe('In "full" mode, bypass the 60s quota/agents cache and re-probe agy immediately.'),
  recent_runs: z
    .number()
    .int()
    .min(0)
    .max(25)
    .optional()
    .describe(
      "How many recently finished runs to include (default 5; pass 0 for a compact snapshot of active runs, spend and quota, or up to 25 for full history).",
    ),
});

export const GET_RUN_SCHEMA = z
  .object({
    run_id: flagValue()
      .optional()
      .describe(
        "Single run ID returned by a delegation tool or `list_runs`/`agy_status`. Mutually exclusive with `run_ids`.",
      ),
    run_ids: z
      .array(flagValue())
      .min(1)
      .max(32)
      .optional()
      .describe(
        "Multiple run IDs for wait-any mode: returns as soon as ANY listed run reaches a terminal state (or `wait_sec` elapses), summarizing all runs and showing the first finished run's details. Mutually exclusive with `run_id`.",
      ),
    wait_sec: z
      .number()
      .int()
      .min(0)
      .max(3600)
      .optional()
      .describe(
        "Optional seconds to wait if the run(s) are still queued or running (default 0). Note: some MCP hosts move waits >120s to background and report the poll returning as 'completed' even while the run is still active - prefer wait_sec <= 90 interactively and always check `state:` in the response.",
      ),
    include_output: z
      .boolean()
      .optional()
      .describe("Include full/partial output payload (default true)."),
  })
  .refine(
    (v) => Boolean(v.run_id) !== Boolean(v.run_ids?.length),
    "Provide either `run_id` or `run_ids` (not both).",
  );

export const LIST_RUNS_SCHEMA = z.object({
  state: z
    .enum([
      "all",
      "active",
      "recovery",
      "queued",
      "running",
      "paused",
      "completed",
      "failed",
      "timed_out",
      "cancelled",
      "interrupted",
    ])
    .optional()
    .describe(
      "Filter runs by state (default `all`). `recovery` lists paused, interrupted, failed, timed-out and cancelled work for inspection or checkpoint resume.",
    ),
  limit: z.number().int().min(1).max(200).optional().describe("Max runs to return (default 30)."),
  cwd: safePath().optional().describe("Optional working directory filter."),
  failure_kind: z
    .enum([
      "quota",
      "billing",
      "session_not_found",
      "invalid_model",
      "unauthenticated",
      "network",
      "empty_response",
      "agy_error",
      "not_installed",
    ])
    .optional()
    .describe("Optional failure-cause filter for failed runs."),
});

export const CANCEL_RUN_SCHEMA = z
  .object({
    run_id: flagValue().optional().describe("Specific run_id to cancel, pause, or dequeue."),
    all_queued: z
      .boolean()
      .optional()
      .describe(
        "Dequeue every waiting run of this session without interrupting currently running runs.",
      ),
    all: z
      .boolean()
      .optional()
      .describe("Cancel or pause every queued and currently running run of this session."),
    pause: z
      .boolean()
      .optional()
      .describe(
        "When true with `run_id` or `all`, stop active turns cleanly, capture a checkpoint, and mark runs `paused` instead of `cancelled` so they can be resumed with `follow_up(resume_run_id=...)`.",
      ),
    drain: z
      .boolean()
      .optional()
      .describe(
        "Enter (`true`) or exit (`false`) drain mode for upgrades/restarts: refuses new dispatches of this session cleanly while letting running and already-queued runs finish (combine with `all_queued: true` to dequeue waiting runs too). Reports `safe_to_update` once active and queued counts hit 0 and no other session attached to the shared daemon can start runs; a session that attaches later still can, so restart that daemon with `antigravity-mcp daemon stop --drain`.",
      ),
  })
  .refine(
    (a) =>
      Boolean(a.run_id) || a.all_queued === true || a.all === true || typeof a.drain === "boolean",
    {
      message: "cancel_run requires `run_id`, `all_queued: true`, `all: true`, or `drain`.",
    },
  );

export const STEER_RUN_SCHEMA = z
  .object({
    run_id: flagValue().optional().describe("Single run_id to steer (queued or running)."),
    run_ids: z
      .array(flagValue())
      .min(1)
      .max(32)
      .optional()
      .describe(
        "Multiple run_ids to steer in one broadcast, returning per-run delivery/queue receipts.",
      ),
    all_active: z
      .boolean()
      .optional()
      .describe(
        "When true, broadcast the steering message to every queued or running non-fanout run of this session. Name a run of another session by its `run_id`.",
      ),
    mode: z
      .enum(["append", "replace", "interrupt"])
      .optional()
      .describe(
        'How to apply the message: "append" (default) folds into turn 1 while queued or runs as the next turn after the current turn; "replace" replaces a queued run\'s prompt in place before turn 1 starts (refused once running); "interrupt" cleanly interrupts an active turn and immediately runs the steering message on the next turn inside the same run, slot, and write lock (opt-in; preserves partial output).',
      ),
    message: z
      .string()
      .trim()
      .min(1)
      .max(MAX_STEER_REPLACE_CHARS)
      .describe(
        'Steering text (max 4,000 chars for mode="append" or "interrupt"; full replacement prompt up to 128,000 chars for mode="replace").',
      ),
  })
  .refine(
    (a) =>
      Number(Boolean(a.run_id)) +
        Number(Boolean(a.run_ids?.length)) +
        Number(a.all_active === true) ===
      1,
    {
      message: "steer_run requires exactly one of `run_id`, `run_ids`, or `all_active: true`.",
    },
  )
  .refine((a) => a.mode === "replace" || a.message.length <= MAX_STEER_CHARS, {
    message: `steer_run append/interrupt message must be at most ${MAX_STEER_CHARS} characters (use mode="replace" for full queued prompt replacement).`,
  });
