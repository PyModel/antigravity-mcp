# Issues ledger

Open issues in antigravity-mcp that are not fixed yet and have no GitHub issue of their own. An entry
stays here until it is fixed or moved to a GitHub issue; the change that does so removes the entry.

## How to use

- Add an entry for every fault you find and do not fix in the same change. Give it the next free
  `AG-` number; never reuse a number.
- Each entry names the commit it was read at, a `path:line`, the trigger, what the caller sees, the
  consequence and a proposed fix.
- `Evidence: confirmed` means the lines were read at that commit and show the behaviour.
  `Evidence: candidate` means the source suggests it; the entry then names the check that decides it.
- When work on an entry starts, open a GitHub issue with the issue form and link it from the entry.
- Never put a vulnerability here. Report it privately as `SECURITY.md` describes.
- Keep run output, credentials, local paths and personal data out of this file.

## Unattended agent observability (updated at v2.4.1+)

Question: when the server runs unattended, can the calling agent or maintainer see faults of the
bridge or its environment (a missing `dist/` or `agy` binary, a missing or expired login, an empty
response, a failed run-store write, a silent tool failure, a time limit, or a hook failure)?

Verdict: covered automatically without adding a 14th MCP tool. Every bridge component now records
allowlisted, redacted diagnostic metadata directly (never prompts, code, or paths) and surfaces it
in `agy_status` and structured tool errors:

| Channel                   | What it covers                                                                      | Where                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Tool result & `get_run`   | Structured `reason`, `retryable`, `started`, `next_action` on sync and async errors | `src/server.ts`, `src/render.ts`, `src/run-manager.ts`                |
| `list_runs`               | Stored `failureKind` on `RunRecord`, optional `failure_kind` filter                 | `src/run-store.ts`, `src/tools.ts`, `src/run-manager.ts`              |
| `agy_status`              | Capabilities (with live re-probe), `login`, `modelsError`, `runStore`, `faults`     | `src/status-view.ts`, `src/render.ts`, `src/fault-log.ts`             |
| Local diagnostics log     | Automatic bounded `0600` `faults.jsonl` written by server and launcher              | `src/fault-log.ts`, `scripts/launch-mcp.mjs`                          |
| Plugin hooks              | Bounded `$.store` fault ring (`recent_faults_v1`), persisted across sessions        | `hooks/state.js`, `hooks/poller.js`, `hooks/register.js`, `hooks/ui/` |
| MCP `instructions`, skill | Tell the agent to offer a GitHub bug report, with the user's agreement              | `src/identity.ts:16`, `skills/antigravity-mcp/SKILL.md`               |

An LLM-callable `report_issue` tool was deliberately omitted to avoid permanent MCP schema token
overhead on every host turn and a new untrusted disk-write surface; revisit only if real unattended
runs expose faults that neither the server, launcher, nor hooks can observe directly.

## Field audit resolution summary (POS Rail B session, Dec 8-9 2026 -> v2.6.1+)

Audit of the complete POS Rail B multi-lane build session findings (Dec 8 to Dec 9 2026, 17:12 EST;
observed on bridge v2.1.0, v2.4.0, and v2.4.1 with v2.5.0 on disk before v2.6.0 / v2.6.1 / PR #124
landed) verified against commit `b5808cf`.

Measured session baseline (137 bridge run records):

- Mix: 133 write runs (112 `delegate`, 21 `follow_up`), 4 read runs.
- End states: 80 completed, 41 cancelled (coordinator stops/dequeues; 2 marked interrupted), 8 failed
  (5 network connection errors, 3 auth failed/timed out), 6 timed out (`print_timeout`), 2 running.
- Usage (93 runs with usage): 184 M total tokens (median 1.36 M, max 8.79 M) and 4.03 B cached reads
  (median 38.6 M, max 184.8 M).
- Timing: queue wait median 0 s, p90 45 min, max 2 h 32 min (30 runs > 10 min); run time median
  56 min, max 2 h 25 min.
- Blind reviews of lane commits: 106 total (94 BLOCK, 12 PASS).

### Bugs and errors (I1-I22) and delivered capabilities

| Finding                                        | Status                                                            | Resolution / Tracking & Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1 Silent write-lock serialization             | **Resolved** (silent lock & `scratch_dir`); residual in `AG-24`   | `Admission.queueBlocker` surfaces exact `blocked by write lock on <path>, held by <runId>` at dispatch, in `get_run`, and in `agy_status` (full + live); per-lane `scratch_dir`/`writable_dirs` lock at their canonical path without git-toplevel expansion so disjoint worktrees run in parallel (`src/concurrency.ts`, `src/write-lock.ts`, `src/delegation.ts`, `src/delegation-policy.ts`, `src/render.ts`, `src/status-view.ts`). Re-seen Dec 9 on v2.4.1; residual read-only `dirs` git-toplevel locking and fail-fast refusal tracked in `AG-24`.                                                                                                                                                                                                                  |
| I2 Timeout / `max_tokens` loses report/session | **Resolved** (timeout & session ID); residual in `AG-11`, `AG-23` | `stream-json` timeout falls back to accumulated streamed text when the final envelope response is empty (cold and warm turns), `init` captures `session_id` early, active runs no longer let stale log blips override clean deadline `timed_out`, and `RunManager` preserves `partialOutput` into `output` on timeout (`src/runner.ts`, `src/warm.ts`, `src/delegation-warm.ts`, `src/run-manager.ts`). Re-seen Dec 9 on v2.4.1; soft-deadline wrap-up tracked in `AG-11`, and `output_path` skipping `max_tokens`/abort failures tracked in `AG-23`.                                                                                                                                                                                                                     |
| I3 `steer_run` late / silent drop              | **Resolved** (bridge); mid-turn in `AG-11`, edit/bcast in `AG-26` | Steers arriving while queued fold directly into turn 1's prompt (`afterTurn: 0`, guarded by argv size checks); dropped steers render scrubbed undelivered text + reason in `renderDelegation`, `get_run`, sync failures, and `structuredContent.steering` (`src/steering.ts`, `src/delegation.ts`, `src/render.ts`, `src/server.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| I4 Wrong changed-file info                     | **Resolved** (manifest starvation); git truth/cancel in `AG-23`   | Git-aware two-phase `captureFileManifest` seeds `git ls-files --cached --others --exclude-standard` first so large gitignored caches cannot starve real repo edits or cause phantom diffs; `scratch_dir`/`writable_dirs` are excluded unless explicitly listed in `write_paths`, and gitignored entries are tagged and sorted last (`src/write-tracker.ts`, `src/delegation-policy.ts`, `src/render.ts`). Remaining gap (git truth `HEAD`/commits/diff-stat/porcelain and cancel/shutdown summaries) tracked in `AG-23`.                                                                                                                                                                                                                                                  |
| I5 Poll "completed" != run completed           | **Resolved** (`get_run` banner + `wait_any`); push in `AG-25`     | `get_run` with `wait_sec > 0` prints an explicit `STILL RUNNING (... NOT finished)` banner when the run is still active, `GET_RUN_SCHEMA.wait_sec` warns about host ~120s backgrounding, and `get_run(run_ids)` supports `wait_any` (`src/render.ts`, `src/server.ts`, `src/tools.ts`). Server-pushed notifications tracked in `AG-25`.                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| I6 `agy_status` token cost (~9k)               | **Resolved**                                                      | Default `recent_runs` lowered from `25` to `5` (`recent_runs: 0` gives compact output); monitor poller explicitly requests `recent_runs: 25` (`src/server.ts`, `src/tools.ts`, `hooks/poller.js`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| I7 Duration includes queue wait                | **Resolved**                                                      | `Delegation.durationMs` measures from `turnStartedAt` (excluding queue wait); `renderStatus` prints `queued=Xs (not started)` for queued-cancelled runs; `LiveRunSnapshot.runningAt` splits `queued Xs` vs `run Ys` in live status (`src/delegation.ts`, `src/live-runs.ts`, `src/status-view.ts`, `src/render.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| I8 `delegate_many` overflow & parent ID        | **Resolved**                                                      | Persistent parent `RunRecord` resolves in `get_run`; water-filling `clipFanoutLegOutputs` caps aggregate `delegate_many` text and stored parent output to `cfg.maxOutputChars` and points clipped legs to `get_run(run_id=...)` (`src/delegation-fanout.ts`, `src/render.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| I9 No quota failover on 429                    | **Resolved** (zero-turn/RO); mid-run pause/resume in `AG-22`      | Zero-turn `earlyQuotaFailure` and zero-turn structured error envelopes set `usageKnown: true, numTurns: 0` so `write: true` runs fail over cleanly; `FAST_CHAIN` appends cross-family Claude fallbacks after Gemini (`src/runner.ts`, `src/routing.ts`). Mid-run checkpointed pause/failover after writes tracked in `AG-22`.                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| I10 Auth failure surfaces late / unresumable   | **Resolved** (startup detection); preflight/pause in `AG-25`/`22` | Interactive OAuth and `authStallMs` detection gate on `!upstreamAlive && modelSteps === 0` rather than `!streamedConversationId` (which `agy` emits locally before contacting auth servers); `unauthenticated` invalidates the model cache (`src/runner.ts`, `src/delegation.ts`). Pre-dispatch auth preflight in `AG-25`; `paused` state in `AG-22`.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| I11 Saved-model error dispatches nothing       | **Resolved**                                                      | `resolveRoute` surfaces `unauthenticated`/`not_installed` directly, degrades cleanly when a saved CLI ID cannot be re-verified due to a transient `agy models` error, preserves strict refusal for genuinely retired pins, and lists available IDs (`src/routing.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| I12 Single read slot / RO shell PTY start      | **Resolved** (PTY & tunable cap); separate read pool in `AR17`    | `DEVICE_WRITE_RULE` allows `/dev/ptmx` and `/dev/ttys[0-9]+`, and default `workspace` mode leaves non-workspace writes open (`src/confine.ts`). Idle write slots serve reads and `AGY_MAX_WRITE_CONCURRENCY` controls reserved read slots (defaults to `maxConcurrency - 1`, i.e., 1 reserved slot when writes saturate `limit 6, write 5`; `src/delegation.ts:102-106`, `src/config.ts:361-365`). Dedicated separate read pool tracked in `AR17`.                                                                                                                                                                                                                                                                                                                        |
| I13 Cross-task output mismatch                 | **Resolved**                                                      | Reusing an `idempotency_key` with mismatched task `fingerprint` now fails loudly with `InvalidRequestError` instead of returning an unrelated run's output; stale PID recycling also healed via `pidStart` (`src/run-manager.ts`, `src/delegation-fanout.ts`, `src/run-store.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| I14 Missing `dist/` in package                 | **Resolved** (npm); offline git-clone tracked in `AG-14`          | npm package ships `dist/` (`package.json` `files` + `scripts/check-release.mjs` + `scripts/smoke-package.mjs`); `scripts/launch-mcp.mjs` falls back from local `dist/` to a version-matched global binary or `npx`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| I15 `idempotency_key` retry trap               | **Resolved** (`cancelled`/`not_started`); started runs in `AG-26` | `isReusableForIdempotency` skips `cancelled` and pre-spawn `failed (finishedReason: "not_started")` runs so zero-side-effect refusals retry cleanly under the same key, while started failures/timeouts remain safely guarded (`src/run-store.ts`, `src/run-manager.ts`, `src/tools.ts`). Logical-task attempt numbering / resume-or-retry tracked in `AG-26`.                                                                                                                                                                                                                                                                                                                                                                                                            |
| I16 Stale cooldown at 100% quota               | **Resolved**                                                      | `reconcileWithQuota` clears stale cooldowns when live account quota shows ~100% remaining; transient 429s without `resetSeconds` on a full group record only a short 60s single-model backoff without poisoning siblings; non-timed-out success clears the model's cooldown (`src/account-quota.ts`, `src/quota.ts`, `src/cooldown-store.ts`, `src/delegation-quota.ts`, `src/delegation.ts`, `src/status-view.ts`).                                                                                                                                                                                                                                                                                                                                                      |
| I17 `write_scope: "workspace"` worktree/cache  | **Open** -> `AG-15`                                               | Linked git worktree `.git` dirs, external report paths, and language build caches are refused under `(deny file-write*)` (`src/confine.ts`, `src/delegation-policy.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| I18 `write_paths` fixture failure / silent     | **Open** -> `AG-16`                                               | Deny-by-default Seatbelt write profile breaks subprocess/integration fixtures with zero Seatbelt denial capture or diagnostic reporting (`src/confine.ts`, `src/runner.ts`, `src/render.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| I19 Bridge drop leaves non-terminal runs       | **Open** -> `AG-17` (disk heal), `AG-21` (daemon survival)        | Lazy `healStaleRecord` does not persist back to disk or set `finishedAt`, and `reapStaleChildren` skips runs without `childPid` (`src/run-store.ts`, `src/stale-reaper.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| I20 No priority aging (starvation)             | **Open** -> `AG-18`                                               | `Semaphore.pickNextWaiterIndex` uses static `(PRIORITY_RANK, seq)` with no aging (`src/concurrency.ts:260-276`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| I21 No live token count / cache-read blindspot | **Open** -> `AG-19`                                               | `RunRecord.usage` stays empty until termination; `RunProgress`/`LiveRunTracker` drop `cacheReadTokens` and `max_tokens` ignores cached reads (`src/runner.ts`, `src/run-manager.ts`, `src/live-runs.ts`, `src/envelope.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| I22 Unlabeled header ID / version drift        | **Open** -> `AG-20`                                               | Per-call fence nonce `[antigravity-mcp <hex>]` is unlabeled, non-status replies omit server version/instance ID, and on-disk vs running version drift is never checked (`src/render.ts`, `src/status-view.ts`, `src/server.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| E5 Multi-run `wait_any` (`AG-12`)              | **Resolved** (`wait_any`); server push in `AG-25`                 | `get_run` accepts `run_ids` (1-32 IDs, mutually exclusive with `run_id`) and wakes as soon as ANY listed run settles or `wait_sec` elapses, summarizing all runs and rendering the first finished run without adding a 14th tool (`src/tools.ts`, `src/run-manager.ts`, `src/delegation.ts`, `src/render.ts`, `src/server.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| E6 `prompt_file` & `output_path` (`AG-13`)     | **Resolved** (completion/timeout); abort/`max_tokens` in `AG-23`  | Single-run delegation tools accept workspace/allowed-root-confined `prompt_file` (bounded to `MAX_PROMPT_BYTES`, `O_NONBLOCK`/`O_NOFOLLOW`, UTF-8 verified, SHA-256 recorded on the run and headers; `prompt` optional on `delegate`) and `output_path` (confined to explicit `scratch_dir`/`writable_dirs` on read-only runs and `write_paths`/`writable_dirs` under `write_scope: "paths"`, `.git` forbidden, validated against frozen canonical pre-run roots and symlink-free path traversal, scrubbed and written atomically with full untruncated output after tree/write snapshots, including on timeout) (`src/file-io.ts`, `src/tools.ts`, `src/delegation-policy.ts`, `src/delegation.ts`, `src/delegation-attempt.ts`, `src/run-manager.ts`, `src/render.ts`). |
| E42 Secret redaction on saved output           | **Resolved**                                                      | `RunManager.persist` scrubs `output`, `partialOutput`, `error`, `outputError`, `structuredOutput`, and fanout leg errors before disk writes (`src/run-manager.ts:177-202`); `writeScrubbedOutputFile` scrubs `output_path` before atomic write (`src/file-io.ts:277`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Also clarified in tool docs (L1): `background` explicitly states that finished run records persist
across restarts while in-flight runs stop if the MCP server exits (`src/tools.ts:83`).

## POS Rail B session triage (L1-L5, FR1-FR16, E1-E43, OP1-OP13, AR1-AR20)

Every limit, friction point, capability request, optimization, and greenfield architecture item from
the Dec 8-9 2026 report is mapped below to avoid duplicate tracking and separate bridge work from
higher-level orchestration or host/workflow concerns. The report identified **AR1+AR2**, **AR3+AR6**,
**AR8+AR9**, **AR10**, and **AR13** as the highest-impact cluster for large multi-lane builds.

### Architecture, limits, friction, and capabilities map

| Area / Architecture                            | Related IDs                                      | Current status / Disposition                                                                                                                                                                                                                                      |
| ---------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| AR1 Durable control plane (daemon)             | L1, E13, E34, I19                                | **Open** -> `AG-21` (and `AG-17` for disk terminal-state healing).                                                                                                                                                                                                |
| AR2 Journaled state machine & checkpoints      | L2, E12, E14, E15, E17, E18, E20                 | **Open** -> `AG-22` (resumable checkpoints, `paused` state, bulk resume).                                                                                                                                                                                         |
| AR3 First-class lane primitive                 | FR1, E25, E35, I1                                | **Partial / Greenfield**: per-worktree lock + fail-fast refusal in `AG-24`; worktree/branch/port/compose lifecycle (`FR1`, `E35`) is an orchestration layer above the MCP bridge.                                                                                 |
| AR4 Results from git truth                     | I4, E7, E16, E37, FR3, FR16                      | **Open** -> `AG-23` (`HEAD`/commits/`diff --stat`/porcelain, cancel/fail summaries); built-in branch harvest (`E37`) is orchestration scope.                                                                                                                      |
| AR5 Capability-profile sandbox + denial log    | I17, I18, L3, FR12, E36                          | **Open** -> `AG-15` (worktrees, caches, external report paths) & `AG-16` (fixture compatibility + Seatbelt denial diagnostics).                                                                                                                                   |
| AR6 Scheduler (locks, aging, deps, load)       | I1, I20, FR2, FR11, E1-E2, E9, E21, E23-E25, E39 | **Partial**: wait reasons (`E1`) and `scratch_dir` locks (`E2`) resolved; aging in `AG-18`, read-only `dirs` / fail-fast lock (`E25`) in `AG-24`, deps/preflight/load (`E9`, `E23`, `E39`) in `AG-25`; auto-refill queue manifest (`E24`) is orchestration scope. |
| AR7 Event stream to host (no polling)          | L4, I5, FR4, E5, E26                             | **Partial**: `wait_any` (`E5`) resolved in `AG-12`; server push (`L4`) and mid-run stall detection (`E26`) open in `AG-25`.                                                                                                                                       |
| AR8 Structured brief & report verification     | I2, FR8, FR9, E3, E31, OP10                      | **Partial**: `--json-schema` (`E31` partial) exists (`src/tools.ts:205-216`); soft deadline (`E3`) in `AG-11`; brief manifest + item-ID coverage verification is greenfield scope.                                                                                |
| AR9 Post-run pipeline outside agent budget     | FR8, E28, E38, OP2, OP9                          | **Partial / Greenfield**: cross-family blind review (`adversarial_review` with `different_family_from_session`/`reviewer_model`, `E38` partial) exists; automated post-run check/commit/review pipeline (`E28`, `OP9`) is orchestration scope.                    |
| AR10 Shared cached context pack + slice read   | OP6, E29                                         | **Greenfield**: content-addressed wave context packs and large-file symbol/slice tooling sit in the coordinator/workspace layer (cached reads were 4.03 B tokens).                                                                                                |
| AR11 Live counters, budgets & runway           | I21, E30, E41, E43, OP13                         | **Partial**: `max_tokens` / `AGY_MAX_TOKENS_PER_RUN` (`E30` partial) exists; live counters & cache-read accounting (`E43`) in `AG-19`; quota runway forecast (`E41`) in `AG-25`.                                                                                  |
| AR12 Steering channel (next-tool, edit, bcast) | I3, FR10, E4, E22, E27                           | **Partial**: turn-boundary steering + delivery/drop receipts (`E4`) resolved in I3; mid-turn/next-tool-call (`E27`) in `AG-11`; queued in-place edit (`E22`) & broadcast in `AG-26`.                                                                              |
| AR13 Drain and upgrade protocol                | FR15, E33, E34                                   | **Open** -> `AG-21`.                                                                                                                                                                                                                                              |
| AR14 Failure taxonomy & checkpoint failover    | I9, I10, I19                                     | **Partial**: structured `reason`/`retryable`/`started`/`next_action` and zero-turn safe retry exist (`src/failure.ts`, `src/delegation-attempt.ts`); disk healing in `AG-17`, paused checkpoint failover in `AG-22`.                                              |
| AR15 Append-only run ledger & monitor          | FR5, FR6, E40                                    | **Partial / Greenfield**: per-run JSON store (`FileRunStore`), `output_path` (`AG-13`), and Claude Code monitor (`hooks/ui/`) exist; unified append-only JSONL ledger (`E40`) is greenfield scope.                                                                |
| AR16 Protected paths, redaction & audit log    | FR12, E42                                        | **Partial**: persisted output redaction (`E42`) **Resolved** (`src/run-manager.ts:177-202`, `src/file-io.ts:277`); protected-path enforcement & command audit log tie into `AG-15`/`AG-16` and upstream CLI telemetry.                                            |
| AR17 Separate read pool + blind review job     | I12, FR7, E8                                     | **Partial / Greenfield**: `AGY_MAX_WRITE_CONCURRENCY` tunes reserved read slots (default reserves 1 slot) and `adversarial_review` supports blind cross-family review; a separate read pool independent of write limits is greenfield scope.                      |
| AR18 Idempotency by logical task               | I15, FR14, E19                                   | **Partial**: pre-spawn/cancelled reuse resolved in I15; started-run attempt numbering / resume-or-next-attempt open in `AG-26`.                                                                                                                                   |
| AR19 Small, paged results with full handles    | I6, I8, E6, E10, E32                             | **Mostly resolved**: compact `agy_status` (`E10`), capped `delegate_many` with per-leg `get_run` (`E32`), and `output_path` (`E6`); cursor pagination on `list_runs` is greenfield polish.                                                                        |
| AR20 Reply identity & version-drift warning    | I14, I22, E11                                    | **Open** -> `AG-20` (and `AG-14` for offline git-clone `dist/`).                                                                                                                                                                                                  |
| Host / client limits & resolved friction       | L5, FR13                                         | `FR13` **Resolved** in I11 (`resolveRoute`); `L5` (schema reload after context compaction) is host-side MCP client behavior (`SERVER_CACHE_HINTS` already set at `src/server.ts:85-88`).                                                                          |

### Workflow & optimization notes (OP1-OP13)

- **Coordinator / caller practices (outside bridge code):** `OP1` (one bounded concern per brief),
  `OP2` (targeted lane checks; one full gate per merged batch), `OP3` (write report before final
  check), `OP4` (fresh runs over `follow_up` due to L2 history cost), `OP5` (exemplar lane first),
  `OP7` (warm DB template per lane), `OP11` (recurring review findings as shared self-check rules).
- **Bridge- and architecture-linked optimizations:** `OP6` (large-file index/slice reads -> `AR10`),
  `OP8` (run dependencies -> `AG-25`), `OP9` (auto blind review at commit -> `AR9`; manual
  cross-family review works today via `adversarial_review`), `OP10` (checkpoint review at stop-edit
  minute -> `AG-11` / `AR8`), `OP12` (uniform priority workaround until `AG-18` aging lands), `OP13`
  (quota burn measurement -> `AG-19` + `AG-25` runway forecast).

## Open entries

### AG-10 Windows descendants that outlive a self-exiting leader cannot be reaped

- Where: `skills/antigravity-mcp/scripts/kill-tree.mjs:49-82`, `src/agy-process.ts:112,130`
- Trigger: on Windows, `agy` spawns helper descendants and the leader `agy` process exits before a
  timeout or kill runs, leaving descendants running while the leader PID is eligible for reuse.
- Seen: `killChild` refuses to call `taskkill /PID <pid> /T /F` once `leaderExited` is true (to
  avoid killing an unrelated process that reused the PID), returning `false`, and `src/agy-process.ts`
  reports `treeKillUnconfirmed: true`.
- Consequence: helper processes spawned by `agy` on Windows can outlive a timed-out or cancelled
  run after the leader exits.
- Proposed fix: bind spawned Windows child trees to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)
  once Node.js exposes a native Job Object option or an audited optional native helper is introduced
  (pure-JS PowerShell `Add-Type` wrappers break Constrained Language Mode / AppLocker and add
  multi-second startup overhead per spawn).
- Evidence: confirmed in code (`skills/antigravity-mcp/scripts/kill-tree.mjs:49-58`).

### AG-11 No mid-turn steering or soft-deadline wrap-up inside an active `agy` turn (E3 / E27 / I3 / OP10 upstream)

- Where: `src/runner.ts`, `src/steering.ts`
- Trigger: a run is already executing turn 1 inside `agy --print` when the orchestrator sends a
  `steer_run` message or the run approaches `timeout_sec` during a long final test gate.
- Seen: steers sent after turn 1 starts wait until turn 1 ends before running as turn 2, and a run
  reaching `timeout_sec` is killed directly at the hard deadline (partial output and `session_id`
  are now preserved, but the model is not prompted to summarize before termination).
- Consequence: long turns cannot be redirected mid-flight without cancelling (forcing FR10 cancel +
  redispatch), and a run killed at its hard deadline may end mid-tool-call rather than with a
  structured wrap-up or stop-edit checkpoint (FR8, OP10).
- Proposed fix: track upstream `agy` CLI support for mid-turn stdin injection or interrupt signals;
  if added, forward steers live (next tool call, E27) and optionally send a soft-deadline wrap-up
  notice before hard kill (E3).
- Evidence: confirmed in code (`src/steering.ts:5-10`, `src/runner.ts`).

### AG-14 Offline git-clone / plugin-cache installs without `dist/` cannot launch without registry/global binary (E11 / I14)

- Where: `scripts/launch-mcp.mjs`, `package.json`
- Trigger: a plugin host installs directly from a git checkout (not the npm tarball, which ships
  `dist/`) in an offline or registry-restricted environment with no matching global `antigravity-mcp`
  binary installed.
- Seen: `scripts/launch-mcp.mjs` falls back from local `dist/index.js` to a version-matched global
  `antigravity-mcp` on `PATH` and then `npx -y @pymodel/antigravity-mcp@<version>`, which fails
  offline and directs the user to run `npm ci && npm run build`.
- Consequence: plugin updates from git-only channels fail to launch offline until `dist/` is built
  locally or the published npm version is installed.
- Proposed fix: ship prebuilt release artifacts via GitHub Release / dedicated release tag or
  marketplace bundle while keeping `main` free of generated bundle diffs.
- Evidence: confirmed in code (`scripts/launch-mcp.mjs:5-9,154-179,317`, `package.json:13-29`).

### AG-15 `write_scope: "workspace"` blocks linked git worktree `.git` dirs, external report paths, and build caches (I17 / L3 / E36 / AR5)

- Read at: `b5808cf`
- Where: `src/confine.ts:136-173,302-304,334-361`, `src/delegation-policy.ts:175-233,482-506`
- Trigger: a macOS write run enables `write_scope: "workspace"` inside a linked `git worktree`,
  compiles with a toolchain whose cache lives outside `tmpdir()` (such as Go `GOCACHE` /
  `GOMODCACHE` or `~/Library/Caches`), or asks the agent/bridge to write a report outside the
  worktree root.
- Seen: `sandboxWriteProfile` (`src/confine.ts:145`) denies all writes globally except
  `baseWritableDirs` (`~/.gemini`, `tmpdir()`, `/tmp`; `src/confine.ts:302-304`) and `allowedDirs`
  (`[...roots, ...extraWritable]`; `src/delegation-policy.ts:229`). On a linked worktree, `.git` is
  a file pointing to the main repository's `.git/worktrees/<name>` and shared `.git` directory
  outside `cwd`, so `git add` and `git commit` fail with permission errors; toolchain caches outside
  `tmpdir()` and external report paths are likewise refused (`src/delegation-policy.ts:497-506`).
- Consequence: write confinement is unusable for standard multi-worktree engineering lanes, forcing
  operators back to unconfined writes (`AGY_WRITE_CONFINEMENT=off`, L3 / FR12).
- Proposed fix: resolve and carve out linked git worktree `--git-dir` (and scoped common-dir write
  targets needed for staging/commits) when confining a git worktree, add opt-in capability profiles
  for language build caches (e.g. `GOCACHE`, cargo/npm/pip caches), and document or support
  explicit scratch/report path carve-outs cleanly.
- Evidence: confirmed (`src/confine.ts:136-173,302-304,334-361`, `src/delegation-policy.ts:175-233,482-506`).

### AG-16 Seatbelt write confinement breaks subprocess/integration fixtures and logs zero denials (I18 / L3 / FR12 / E36 / AR5)

- Read at: `b5808cf`
- Where: `src/confine.ts:76-78,136-173,334-361`, `src/runner.ts:380-398`, `src/render.ts:125-134`
- Trigger: a write run uses `write_scope: "paths"` (or `"workspace"`) while executing integration
  tests or fixtures that manage child process groups, sockets (e.g. Docker/Postgres), or runtime
  files outside the enumerated `write_paths` and `tmpdir()`.
- Seen: in field testing, a standalone clone with `write_paths` covering the clone, scratch dir, and
  Go build cache passed build/vet/commit, then failed integration fixture teardown ("could not
  verify termination of fixture process group") in 26 s where the same unconfined command passed in
  39 s. `sandboxWriteProfile` (`src/confine.ts:136-173`) emits plain `(deny file-write*)` with no
  denial capture, and `renderDelegation` (`src/render.ts:125-134`) surfaces only `agy`'s own
  auto-denied tool actions, leaving zero Seatbelt denial evidence in the run result or fault log.
- Consequence: callers cannot diagnose whether a confined test failure is a real bug or a sandbox
  denial without running an unconfined control run, making write confinement impractical (L3 / FR12).
- Proposed fix: capture or query Seatbelt denials for confined runs (or tag profile rules and
  report denied paths/operations in `RunRecord` / `renderDelegation` / `fault-log.ts`) and add
  capability profiles for Docker/Unix sockets and fixture process-group workflows.
- Evidence: confirmed for missing Seatbelt denial capture and deny-by-default profile
  (`src/confine.ts:136-173,334-361`, `src/runner.ts:380-398`, `src/render.ts:125-134`); candidate
  for the specific fixture process-group termination failure (check: run the failing fixture under
  the generated `sandbox-exec` write profile while streaming
  `log stream --predicate 'subsystem == "com.apple.sandbox"'` to confirm the exact denied operation).

### AG-17 Crash-interrupted runs stay non-terminal on disk without `finishedAt` (I19 / AR14)

- Read at: `b5808cf`
- Where: `src/run-store.ts:260-306,465-475,519-543`, `src/stale-reaper.ts:88-90`
- Trigger: the MCP server process crashes, drops abruptly, or is killed with `SIGKILL` while runs
  are `queued` or `running`.
- Seen: `FileRunStore.get` (`src/run-store.ts:471`) and `FileRunStore.list` (`src/run-store.ts:540`)
  call `healStaleRecord` lazily in memory only without writing the healed `"interrupted"` state back
  to `<runId>.json`, and `healStaleRecord` (`src/run-store.ts:283-303`) never sets `finishedAt`.
  On restart, `reapStaleChildren` (`src/stale-reaper.ts:88-90`) skips every `interrupted` record
  lacking `childPid`/`childPgid`/`childLogPath` (including all queued or pre-spawn runs), so their
  JSON files stay stuck in `"state": "queued"` or `"running"` on disk with no terminal state.
- Consequence: external watchers, post-mortem scripts, and run-record audits see orphaned runs with
  no terminal state or completion timestamp after a bridge outage (8 runs observed on Dec 8).
- Proposed fix: persist healed `"interrupted"` records back to disk during startup recovery (and
  optionally on read) with a bounded `finishedAt` timestamp and `finishedReason: "server_exited"`,
  including queued runs that never spawned a child.
- Evidence: confirmed (`src/run-store.ts:260-306,465-475,519-543`, `src/stale-reaper.ts:88-90`).

### AG-18 No priority aging in admission semaphore; high-priority traffic starves normal/low lanes (I20 / OP12 / E21 / AR6)

- Read at: `b5808cf`
- Where: `src/concurrency.ts:51,201,260-276`, `src/delegation-policy.ts:520`
- Trigger: `normal`-priority (default for write runs) or `low`-priority runs are queued while newer
  `high`-priority runs keep arriving.
- Seen: `Semaphore.pickNextWaiterIndex` (`src/concurrency.ts:260-276`) strictly selects by static
  `PRIORITY_RANK[w.priority]` (`high: 0, normal: 1, low: 2`; `src/concurrency.ts:51`) and FIFO
  `seq`, with no enqueue timestamp or age-based promotion.
- Consequence: under continuous `high`-priority traffic, `normal`-priority lanes can starve for
  hours (four normal lanes waited ~2 hours on Dec 9), forcing callers to disable priorities (OP12).
- Proposed fix: record `enqueuedAt` on each `Waiter` and promote effective priority after a
  configurable aging interval (or apply weighted fair queuing across priority classes) so long-
  waiting `normal`/`low` runs make guaranteed forward progress.
- Evidence: confirmed (`src/concurrency.ts:51,201,260-276`).

### AG-19 No live token/turn counts on `RunRecord` (`get_run`) and `cacheReadTokens` is absent from live progress and `max_tokens` (I21 / E30 / E43 / AR11)

- Read at: `b5808cf`
- Where: `src/runner.ts:482-495`, `src/delegation.ts:516-520`, `src/run-manager.ts:290-364,436`, `src/live-runs.ts:145`, `src/envelope.ts:15`, `src/render.ts:529`
- Trigger: an orchestrator inspects an active run with `get_run` / `list_runs` or enforces
  `max_tokens` on a long run with heavy prompt caching (session runs hit up to 184.8 M cached read
  tokens).
- Seen: `runner.ts:482-489` parses `ev.usage` on `step_update` events (when emitted by `agy`), but
  `RunProgress` forwards only scalar `tokens: streamedUsage?.totalTokens ?? 0`, dropping
  `cacheReadTokens`, `inputTokens`, `outputTokens`, and `thinkingTokens`. `RunManager`
  (`src/run-manager.ts:290-364`) has no live `onUsage` or `onStep` callback, so `RunRecord.usage`
  and `numTurns` stay unset until completion (`src/run-manager.ts:436`, `src/render.ts:529`).
  `req.maxTokens` (`src/runner.ts:493`) checks only `ev.usage.totalTokens >= req.maxTokens`,
  ignoring `cacheReadTokens` (which `src/envelope.ts:15` documents is reported separately).
- Consequence: coordinators have zero live spend visibility in `get_run` and no warning or budget
  guard when cached reads grow to tens or hundreds of millions of tokens mid-run.
- Proposed fix: carry full `AgyUsage` and step/turn counters through `RunProgress` into throttled
  `RunRecord` updates and `LiveRunTracker`, surface live `usage` (including `cacheReadTokens`) and
  step/turn count in `get_run` and `agy_status`, and add configurable cache-read / combined-token
  budget warnings and caps.
- Evidence: confirmed (`src/runner.ts:482-495`, `src/delegation.ts:516-520`, `src/run-manager.ts:290-364,436`, `src/live-runs.ts:145`, `src/envelope.ts:15`, `src/render.ts:529`).

### AG-20 Unlabeled per-call hex nonce in reply headers mimics an unstable ID; replies omit version, instance ID, and version-drift warnings (I22 / AR20)

- Read at: `b5808cf`
- Where: `src/render.ts:224,474,555,703,748`, `src/status-view.ts:60-62`, `src/server.ts:77-81,215`, `src/run-store.ts:213`
- Trigger: a caller inspects reply headers across consecutive tool calls or upgrades the installed
  package on disk while an older MCP server process is still running.
- Seen: every tool reply prefixes headers with `[antigravity-mcp <12-hex>]` where `<12-hex>` is a
  fresh per-call security fence nonce (`makeNonce()` at `src/status-view.ts:60-62`, `src/server.ts:215`),
  with no label distinguishing it from a build or server-instance ID. Non-status replies omit running
  `VERSION` (`src/server.ts:77-81`) and `PROCESS_BOOT_ID` (`src/run-store.ts:213`), and the server
  never re-reads on-disk `package.json` to warn when the installed version differs from the running
  process (on Dec 9, v2.5.0 was installed on disk while an older server stayed loaded unnoticed).
- Consequence: operators mistake the per-call nonce for server restarts or version drift and cannot
  tell from tool headers which bridge version or instance handled a call.
- Proposed fix: label or document the fence token clearly (keeping nonce-fencing intact for prompt
  injection defense), include compact server version + instance identity (`vX.Y.Z` / short boot ID)
  in reply headers or structured metadata, and emit a warning when on-disk `package.json` version
  differs from running `VERSION`.
- Evidence: confirmed (`src/render.ts:224,474,555,703,748`, `src/status-view.ts:60-62`, `src/server.ts:77-81,215`, `src/run-store.ts:213`).

### AG-21 Runs and queue die with the host stdio MCP process; no drain mode or upgrade handoff (L1 / FR15 / E13 / E33 / E34 / AR1 / AR13)

- Read at: `b5808cf`
- Where: `src/index.ts:28-48`, `src/server.ts:621-715`, `src/delegation.ts:305-313`, `src/run-manager.ts:869-886`
- Trigger: the host MCP client restarts, compacts/reloads its MCP connection, crashes, or the
  operator needs to upgrade the bridge while multi-minute lanes are queued or running.
- Seen: `src/index.ts:41-47` binds `runtime.shutdown()` directly to `process.stdin` `end`/`close`,
  which immediately cancels all live and queued runs (`src/run-manager.ts:869-886`) and kills every
  `agy` child (`src/delegation.ts:305-313`). There is no drain mode to halt new intake while active
  runs finish and report safe-to-update (FR15), and no persistent local daemon decoupled from stdio.
- Consequence: host restarts or bridge upgrades destroy active multi-lane work (50-145 min runs),
  requiring manual cancellation and re-dispatch.
- Proposed fix: first add an explicit drain mode (stop accepting new runs, surface draining status
  and "safe to update" when active count hits 0; E33); longer term, separate a durable local daemon
  control plane from thin stdio MCP clients so runs and queues survive client restarts and hot
  upgrades (AR1 / AR13 / E13 / E34).
- Evidence: confirmed (`src/index.ts:28-48`, `src/server.ts:621-715`, `src/delegation.ts:305-313`, `src/run-manager.ts:869-886`).

### AG-22 No checkpointed pause/resume lifecycle, per-turn progress state, or bulk interrupted-run recovery (L2 / E12 / E14 / E15 / E17 / E18 / E20 / AR2 / AR14)

- Read at: `b5808cf`
- Where: `src/run-store.ts:20-21,60-130`, `src/delegation-attempt.ts:251-306`, `src/tools.ts:586-615,745-830`
- Trigger: a long write run hits mid-run quota exhaustion, auth expiration, interruption, or needs
  to resume across sessions without replaying an entire multi-million-token conversation history.
- Seen: `RunState` (`src/run-store.ts:20-21`) has no `paused` or `checkpointed` state; mid-run
  quota/auth failures on started write runs end in terminal `failed` (`src/delegation-attempt.ts:274-295`);
  there is no `resume_run` or bulk resume-interrupted action, no per-turn progress file or git
  checkpoint ref, and resuming relies on `follow_up(session_id)` (`src/tools.ts:586-615`), which
  replays full history (3-9 M tokens vs 1-3 M for a fresh run, L2).
- Consequence: transient mid-run auth/quota outages and bridge drops require expensive manual
  re-triage or costly full-history `follow_up` replays.
- Proposed fix: add a `paused` / `checkpointed` run state (recording git ref / progress metadata)
  for mid-run quota/auth/interrupt halts, support cheap state-file or cross-model resume (`E12`,
  `E14`, `E17`, `E20`), and add bulk recovery for interrupted runs (`E18`).
- Evidence: confirmed (`src/run-store.ts:20-21,60-130`, `src/delegation-attempt.ts:251-306`, `src/tools.ts:586-615,745-830`).

### AG-23 Write-tracking lacks git truth (`HEAD`/commits/diff-stat/porcelain), omits summaries on `cancel_run`/`shutdown`, and skips `output_path` on `max_tokens`/abort (I4 residual / I2 residual / FR3 / FR16 / E7 / E16 / AR4)

- Read at: `b5808cf`
- Where: `src/write-tracker.ts:386-511`, `src/delegation.ts:549-572,638-662`, `src/run-manager.ts:32,474-538,839-865,869-886`, `src/render.ts:106-111,809-842`, `src/tools.ts:201`
- Trigger: an orchestrator inspects changed files after a write run, cancels a running write run,
  or hits `max_tokens` / failure while `output_path` is set.
- Seen:
  - `diffFileManifests` (`src/write-tracker.ts:386-511`) diffs raw filesystem manifests ("every
    file changed under the run's roots while it ran, by any process", `src/render.ts:107-108`)
    without capturing git `HEAD` before/after, commits created, `git diff --stat`, or
    `git status --porcelain`; concurrent edits by other actors and gitignored build output remain
    mixed into the manifest diff (FR3).
  - `cancel_run` waits at most `1500ms` for settlement (`src/run-manager.ts:848`) and
    `renderCancelResult` (`src/render.ts:809-842`) omits `writeSummary` altogether (telling the
    caller to inspect manually, FR16); `shutdown()` (`src/run-manager.ts:869-886`) marks runs
    terminal synchronously before any post-abort diff can persist.
  - `output_path` (`src/delegation.ts:638-662`, `src/tools.ts:201`) is written only on completion or
    `timed_out`, skipping `max_tokens` (`token_budget_exceeded`), `failed`, and `cancelled` runs,
    which retain only a 16 KB `partialOutput` tail (`src/run-manager.ts:32`).
- Consequence: coordinators must run external git helpers to verify lane outputs and manually
  inspect worktrees after cancellations or failures (FR3, FR16, E16).
- Proposed fix: enrich `WriteSummary` inside git repos with pre/post `HEAD`, commit list,
  `git diff --stat`, and porcelain status (AR4); ensure `cancel_run` surfaces collected diff stat
  and `output_path` writes scrubbed partial output on every terminal state (`max_tokens`, `failed`,
  `cancelled`, `timed_out`) when partial text exists (E16).
- Evidence: confirmed (`src/write-tracker.ts:386-511`, `src/delegation.ts:549-572,638-662`, `src/run-manager.ts:32,474-538,839-865,869-886`, `src/render.ts:106-111,809-842`, `src/tools.ts:201`).

### AG-24 Unconfined write runs git-toplevel-lock read-only `dirs`, and conflicting writers queue instead of supporting fail-fast refusal (I1 residual / FR2 / E2 / E25 / AR6)

- Read at: `b5808cf`
- Where: `src/write-lock.ts:148-189`, `src/delegation.ts:388-400`, `src/delegation-policy.ts:448-449,473-478`, `src/concurrency.ts:511-541`, `src/tools.ts:111-119`
- Trigger: multiple parallel write lanes in separate git worktrees attach a shared read-only
  reference or briefs directory inside a git checkout via `dirs`, or a caller wants a conflicting
  second writer on the same worktree rejected immediately at dispatch.
- Seen: `roots` combines `[req.cwd, ...dirsForRequest(req)]` (`src/delegation-policy.ts:448-449`),
  and in default unconfined mode (`AGY_WRITE_CONFINEMENT=off`) `resolveWriteLockKeys`
  (`src/write-lock.ts:158-161`) expands every `dirs` entry via `git rev-parse --show-toplevel` into
  the write lock set (whereas `scratch_dir`/`writable_dirs` skip git-toplevel expansion). In
  addition, `OverlapMutex.acquire` (`src/concurrency.ts:511-541`) always queues conflicting writers,
  and `max_queue_wait_sec` enforces `min(1)` (`src/tools.ts:111-119`), leaving no immediate
  fail-fast conflict refusal (E25).
- Consequence: referencing a shared repo/briefs directory in `dirs` still serializes independent
  worktrees (forcing FR2 copying briefs outside checkouts unless `AGY_ALLOWED_ROOTS` is set for
  `prompt_file`), and accidental double-writers on one worktree silently park instead of failing
  fast at dispatch.
- Proposed fix: distinguish read-only reference `dirs` from writable roots (or lock `cwd` +
  explicit writable targets without git-toplevel-expanding read-only reference `dirs`), and add an
  opt-in fail-fast write-lock conflict mode (or `max_queue_wait_sec: 0`) that refuses a second
  writer on an active worktree at dispatch (E25).
- Evidence: confirmed (`src/write-lock.ts:148-189`, `src/delegation.ts:388-400`, `src/delegation-policy.ts:448-449`, `src/concurrency.ts:511-541`, `src/tools.ts:111-119`).

### AG-25 No server-pushed completion/stall events, run dependencies, mid-run stall watchdog, host-load admission, or auth/quota preflight & runway forecast (L4 / FR4 / FR11 / E5 push / E9 / E23 / E26 / E39 / E41 / OP8 / AR6 / AR7 / AR11)

- Read at: `b5808cf`
- Where: `src/server.ts:293-350,621-741`, `src/concurrency.ts:576-722`, `src/runner.ts:520-620`, `src/delegation-quota.ts:139-166`
- Trigger: an orchestrator runs a multi-wave build with dependent slices, high host CPU load, or
  wants push wakeups and proactive stall/quota/auth gating.
- Seen:
  - `get_run(run_ids)` (`src/server.ts:297-319`) provides multi-run `wait_any`, but the bridge emits
    no MCP resource-update or push notification on completion, stall, or budget threshold (L4, FR4).
  - `Admission` (`src/concurrency.ts:576-722`) has no run dependency parameter (`after: [run_id]`,
    E23 / OP8) and does not inspect host load average before admitting heavy build/test lanes
    (FR11 / E39; host load hit 32-36 on 18 cores).
  - `runner.ts:520-620` detects startup auth (`authStallSec`) and 429 (`quotaStallSec`) stalls, but
    has no general mid-run idle/stall detector once model steps begin (E26).
  - `QuotaInventory.coolingFor` (`src/delegation-quota.ts:139-166`) checks cached quota exhaustion
    per candidate, but there is no pre-dispatch auth/quota preflight gate (E9) or quota runway
    forecast based on recent burn rate (E41 / OP13).
- Consequence: orchestrators still restart polling loops, dispatch second slices manually, overload
  the host during parallel integration gates, and discover auth/quota depletion reactively.
- Proposed fix: add optional `after: [run_id]` dependency gating and configurable host-load
  admission thresholds in `Admission`, add an opt-in mid-run idle/stall detector in `runner.ts`,
  expose preflight auth/quota & runway metrics in `agy_status`, and adopt MCP push notifications
  once target hosts support server-initiated wakeups.
- Evidence: confirmed (`src/server.ts:293-350`, `src/concurrency.ts:576-722`, `src/runner.ts:520-620`, `src/delegation-quota.ts:139-166`).

### AG-26 Started failed/timed-out runs permanently claim `idempotency_key` (no attempt numbering), and queued prompts cannot be edited in place or broadcast-steered (I15 residual / FR10 / FR14 / E19 / E22 / AR12 / AR18)

- Read at: `b5808cf`
- Where: `src/run-store.ts:234-238`, `src/run-manager.ts:241-278`, `src/steering.ts:89-113,199-247`, `src/tools.ts:120-124,420-431`
- Trigger: an orchestrator wants to retry/resume a logical task after a started failure or timeout
  without inventing manual versioned keys (`a1`, `a2`), or wants to replace a queued brief / push a
  changed rule to all active lanes.
- Seen: `isReusableForIdempotency` (`src/run-store.ts:234-238`) ignores only `cancelled` and
  `not_started` failures, so any started `failed`, `timed_out`, or `interrupted` run permanently
  binds `idempotency_key` (`src/run-manager.ts:241-278`) with no logical-task attempt numbering or
  explicit retry/resume mode (FR14 / E19 / AR18). Meanwhile `steer_run` (`src/tools.ts:420-431`,
  `src/steering.ts:199-247`) accepts a single `run_id` and only appends text to a queued prompt
  rather than replacing a queued brief in place (`E22`) or broadcasting an update across active runs
  (`AR12` / `FR10`).
- Consequence: coordinators version idempotency keys by hand after failures and must cancel and
  re-dispatch queued lanes when a brief or shared rule changes.
- Proposed fix: support logical-task idempotency with explicit attempt/resume semantics (never
  spawning a second concurrent writer, while allowing a deliberate next numbered attempt after a
  terminal failure; E19 / AR18), and allow `steer_run` to replace a queued run's prompt in place
  (`E22`) or target multiple active `run_ids` with per-run receipts (`AR12`).
- Evidence: confirmed (`src/run-store.ts:234-238`, `src/run-manager.ts:241-278`, `src/steering.ts:89-113,199-247`, `src/tools.ts:120-124,420-431`).
