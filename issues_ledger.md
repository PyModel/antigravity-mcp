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

## Field audit resolution summary (v2.4.1 -> v2.6.0+)

Audit of the 16 bridge field findings (I1-I16) reported from Dec 8-9 / v2.4.1 multi-lane runs
against `main`, with all root-cause fixes landed and verified by regression tests:

| Finding                                      | Status                                                      | Resolution & Where                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| I1 Silent write-lock serialization           | **Resolved**                                                | `Admission.queueBlocker` surfaces exact `blocked by write lock on <path>, held by <runId>` at dispatch, in `get_run`, and in `agy_status` (full + live); per-lane `scratch_dir`/`writable_dirs` are locked at their canonical path without git-toplevel expansion so disjoint worktrees run in parallel (`src/concurrency.ts`, `src/write-lock.ts`, `src/delegation.ts`, `src/delegation-policy.ts`, `src/render.ts`, `src/status-view.ts`). |
| I2 Timeout loses report                      | **Resolved**                                                | `stream-json` timeout falls back to accumulated streamed text when the final envelope response is empty (cold and warm turns), active runs no longer let stale log blips override clean deadline `timed_out`, and `RunManager` preserves `partialOutput` into `output` on timeout (`src/runner.ts`, `src/warm.ts`, `src/delegation-warm.ts`, `src/run-manager.ts`).                                                                          |
| I3 `steer_run` late / silent drop            | **Resolved** (bridge); upstream mid-turn tracked in `AG-11` | Steers arriving while queued fold directly into turn 1's prompt (`afterTurn: 0`, guarded by argv size checks); dropped steers render scrubbed undelivered text + reason in `renderDelegation`, `get_run`, sync failures, and `structuredContent.steering` (`src/steering.ts`, `src/delegation.ts`, `src/render.ts`, `src/server.ts`).                                                                                                        |
| I4 Wrong changed-file info                   | **Resolved**                                                | Git-aware two-phase `captureFileManifest` seeds `git ls-files --cached --others --exclude-standard` first so large gitignored caches cannot starve real repo edits or cause phantom diffs; `scratch_dir`/`writable_dirs` are excluded unless explicitly listed in `write_paths` (`src/write-tracker.ts`, `src/delegation-policy.ts`, `src/render.ts`).                                                                                       |
| I5 Poll "completed" != run completed         | **Resolved**                                                | `get_run` with `wait_sec > 0` prints an explicit `STILL RUNNING (... NOT finished)` banner when the run is still active, and `GET_RUN_SCHEMA.wait_sec` warns about host ~120s backgrounding (`src/render.ts`, `src/server.ts`, `src/tools.ts`).                                                                                                                                                                                              |
| I6 `agy_status` token cost (~9k)             | **Resolved**                                                | Default `recent_runs` lowered from `25` to `5` (`recent_runs: 0` gives compact output); monitor poller explicitly requests `recent_runs: 25` (`src/server.ts`, `src/tools.ts`, `hooks/poller.js`).                                                                                                                                                                                                                                           |
| I7 Duration includes queue wait              | **Resolved**                                                | `Delegation.durationMs` measures from `turnStartedAt` (excluding queue wait); `renderStatus` prints `queued=Xs (not started)` for queued-cancelled runs; `LiveRunSnapshot.runningAt` splits `queued Xs` vs `run Ys` in live status (`src/delegation.ts`, `src/live-runs.ts`, `src/status-view.ts`, `src/render.ts`).                                                                                                                         |
| I8 `delegate_many` overflow & parent ID      | **Resolved**                                                | Persistent parent `RunRecord` resolves in `get_run`; water-filling `clipFanoutLegOutputs` caps aggregate `delegate_many` text and stored parent output to `cfg.maxOutputChars` and points clipped legs to `get_run(run_id=...)` (`src/delegation-fanout.ts`, `src/render.ts`).                                                                                                                                                               |
| I9 No quota failover on 429                  | **Resolved**                                                | Zero-turn `earlyQuotaFailure` and zero-turn structured error envelopes set `usageKnown: true, numTurns: 0` so `write: true` runs fail over cleanly; `FAST_CHAIN` appends cross-family Claude fallbacks after Gemini (`src/runner.ts`, `src/routing.ts`).                                                                                                                                                                                     |
| I10 Auth failure surfaces late / unresumable | **Resolved**                                                | Interactive OAuth and `authStallMs` detection gate on `!upstreamAlive && modelSteps === 0` rather than `!streamedConversationId` (which `agy` emits locally before contacting auth servers); `unauthenticated` invalidates the model cache (`src/runner.ts`, `src/delegation.ts`).                                                                                                                                                           |
| I11 Saved-model error dispatches nothing     | **Resolved**                                                | `resolveRoute` surfaces `unauthenticated`/`not_installed` directly, degrades cleanly when a saved CLI ID cannot be re-verified due to a transient `agy models` error, preserves strict refusal for genuinely retired pins, and lists available IDs (`src/routing.ts`).                                                                                                                                                                       |
| I12 Single read slot / RO shell start        | **Resolved** (prior + verified)                             | Default `maxWriteConcurrency = maxConcurrency - 1` reserves at least 1 dedicated read slot while idle write slots also serve reads (multiple concurrent read runs); workspace-mode Seatbelt allows shell tools/caches while blocking workspace writes (`src/delegation.ts`, `src/concurrency.ts`, `src/confine.ts`).                                                                                                                         |
| I13 Cross-task output mismatch               | **Resolved**                                                | Reusing an `idempotency_key` with mismatched task `fingerprint` now fails loudly with `InvalidRequestError` instead of returning an unrelated run's output; stale PID recycling also healed via `pidStart` (`src/run-manager.ts`, `src/delegation-fanout.ts`, `src/run-store.ts`).                                                                                                                                                           |
| I14 Missing `dist/` in package               | **Resolved** (npm); offline git-clone tracked in `AG-14`    | npm package ships `dist/` (`package.json` `files` + `scripts/check-release.mjs` + `scripts/smoke-package.mjs`); `scripts/launch-mcp.mjs` falls back from local `dist/` to a version-matched global binary or `npx`.                                                                                                                                                                                                                          |
| I15 `idempotency_key` retry trap             | **Resolved**                                                | `isReusableForIdempotency` skips `cancelled` and pre-spawn `failed (finishedReason: "not_started")` runs so zero-side-effect refusals retry cleanly under the same key, while started failures/timeouts remain safely guarded (`src/run-store.ts`, `src/run-manager.ts`, `src/tools.ts`).                                                                                                                                                    |
| I16 Stale cooldown at 100% quota             | **Resolved**                                                | `reconcileWithQuota` clears stale cooldowns when live account quota shows ~100% remaining; transient 429s without `resetSeconds` on a full group record only a short 60s single-model backoff without poisoning siblings; non-timed-out success clears the model's cooldown (`src/account-quota.ts`, `src/quota.ts`, `src/cooldown-store.ts`, `src/delegation-quota.ts`, `src/delegation.ts`, `src/status-view.ts`).                         |

Also clarified in tool docs (L1): `background` explicitly states that finished run records persist
across restarts while in-flight runs stop if the MCP server exits (`src/tools.ts`).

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

### AG-11 No mid-turn steering or soft-deadline wrap-up inside an active `agy` turn (E3 / I3 upstream)

- Where: `src/runner.ts`, `src/steering.ts`
- Trigger: a run is already executing turn 1 inside `agy --print` when the orchestrator sends a
  `steer_run` message or the run approaches `timeout_sec` during a long final test gate.
- Seen: steers sent after turn 1 starts wait until turn 1 ends before running as turn 2, and a run
  reaching `timeout_sec` is killed directly at the hard deadline (partial output and `session_id`
  are now preserved, but the model is not prompted to summarize before termination).
- Consequence: long turns cannot be redirected mid-flight without cancelling, and a run killed at
  its hard deadline may end mid-tool-call rather than with a structured wrap-up.
- Proposed fix: track upstream `agy` CLI support for mid-turn stdin injection or interrupt signals;
  if added, forward steers live and optionally send a soft-deadline wrap-up notice before hard kill.
- Evidence: confirmed in code (`src/steering.ts:5-10`, `src/runner.ts`).

### AG-12 No multi-run `wait_any` or server-pushed completion notification (E5 / L4)

- Where: `src/server.ts`, `src/tools.ts`, `src/run-manager.ts`
- Trigger: an orchestrator dispatches multiple parallel `background: true` lanes and wants to wake
  as soon as the first lane completes without polling each `run_id` sequentially.
- Seen: callers must poll `get_run` per run or watch run-store JSON files externally.
- Consequence: extra polling turns or external watcher scripts during multi-lane waves.
- Proposed fix: evaluate adding either a `wait_any` parameter/tool accepting multiple `run_ids` or
  MCP resource-update subscriptions once target host clients support server-initiated wakeups.
- Evidence: confirmed in code (`src/tools.ts:326-341`, `src/server.ts:313-347`).

### AG-13 No file-backed `prompt_file` / `output_path` transport for oversized briefs and reports (E6)

- Where: `src/tools.ts`, `src/runner-args.ts`, `src/render.ts`
- Trigger: callers pass very large briefs or expect very large reports across MCP tool calls.
- Seen: prompts travel inline through MCP args and `agy` argv (capped at `MAX_PROMPT_BYTES` /
  Windows command-line limits), and full outputs return inline (capped at `maxOutputChars`).
- Consequence: large reports truncate at `maxOutputChars` and briefs must be kept compact or
  referenced manually as workspace files.
- Proposed fix: add optional workspace-confined `prompt_file` (recording SHA-256 hash in the run
  record) and `output_path` (writing the scrubbed full report to an allowed workspace path).
- Evidence: confirmed in code (`src/runner-args.ts:16-34`, `src/tools.ts`).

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
