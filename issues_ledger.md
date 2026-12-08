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

## Unattended agent observability (audit of 2026-12-08)

Read at commit `bbb49ba52c2e3f9fa3ed4546656012836db049ed`.

Question: when the server runs unattended, can the calling agent, or the delegated `agy` agent,
report a fault of the harness or its environment (a missing `dist/` or `agy` binary, a missing or
expired login, an empty response, a silent tool failure, a time limit)?

Verdict: partial. At that commit the server reported the result of a delegated task and nothing
else. The change that added this file also tells every connected agent to offer the user a GitHub
bug report for a fault of the bridge. The server still records no fault by itself, and an agent
gets no instruction when the server never starts (see AG-01).

| Channel                   | What it covers                                                            | Where                                                   |
| ------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------- |
| Tool result               | The failure of one run, with a `reason` when partial output exists        | `src/server.ts:570`, `src/server.ts:586`                |
| `get_run`, `list_runs`    | Stored runs: state, error text, partial output, session                   | `src/run-store.ts:40`                                   |
| `agy_status`              | A snapshot of the startup probe, the quota read and the confinement state | `src/capabilities.ts:102`, `src/status-view.ts:177`     |
| Plugin hooks              | Errors shown in the session only; nothing is stored                       | `hooks/state.js:25`                                     |
| MCP `instructions`, skill | Tell the agent to offer a GitHub bug report, with the user's agreement    | `src/identity.ts:16`, `skills/antigravity-mcp/SKILL.md` |
| A tool to report a fault  | None of the twelve tools                                                  | `test/tools.test.ts:5`                                  |

The delegated `agy` agent has no channel at all: it can only describe a fault in its output text.

### Recommendation (not built)

A GitHub issue needs an agent that notices the fault, a user who agrees and a network. Add a
`report_issue` tool and one local store that the server also writes to by itself, so a fault is on
record without those three:

- Input: `category` (`not_installed`, `auth`, `missing_file`, `empty_response`, `timeout`,
  `sandbox`, `tool_failure`, `other`), `severity` (`blocker`, `degraded`, `minor`), `summary` (at
  most 200 characters), and optional `detail`, `run_id`, `session_id` and `tool`.
- The server adds the time, its own version, the `agy` version, the platform and the run's failure
  kind.
- Store: one JSON line per report in `issues.jsonl` in the server's cache directory, owner-readable
  only, redacted before the write. Equal reports merge into one row with a count. The store has a
  size bound.
- A failed write is returned to the caller as an error. It is not swallowed (see AG-04).
- The server records `not_installed`, `unauthenticated`, `empty_response` and store failures by
  itself. The launcher appends a line before it exits non-zero, because no tool exists when the
  server never starts (see AG-01).
- `agy_status` at its full detail level shows the open reports. A maintainer moves a report to a
  GitHub issue or to this file. The server never writes into a checkout.
- Owner: a new `src/issue-ledger.ts`, registered in `src/tools.ts` and handled in `src/server.ts`.
  The tool count in `test/tools.test.ts` and the tool tables in `README.md` and `AGENTS.md` change
  with it.

## Open entries

### AG-01 The launcher fails without a message

- Where: `scripts/launch-mcp.mjs:47`, `scripts/launch-mcp.mjs:65`, `scripts/launch-mcp.mjs:123`
- Trigger: the plugin directory has no `dist/` or cannot resolve its runtime, the global binary
  probe fails, and the `npx` fallback then exits non-zero (for example with no network).
- Seen: the client reports a closed connection and no tools. The launcher prints a message only when
  the child cannot be spawned, not when it exits with an error.
- Consequence: the agent cannot tell why the server is absent, and nothing is recorded.
- Proposed fix: before a non-zero exit, print one line naming the missing runtime and the command
  that restores it.
- Evidence: confirmed. Reported as
  [#91](https://github.com/PyModel/antigravity-mcp/issues/91) (closed); the release-order fix did
  not add the message.

### AG-02 The failure kind is not stored

- Where: `src/run-manager.ts:273`, `src/server.ts:570`, `src/server.ts:600`
- Trigger: a run fails before it has a session, partial output or a write summary, for example
  `not_installed`, `unauthenticated` or a network failure.
- Seen: text only. The structured `reason` is sent only when partial output, a session or a write
  summary exists, and the stored run keeps the message without the kind.
- Consequence: `get_run` and `list_runs` cannot be filtered by cause, and a caller has to parse
  prose.
- Proposed fix: store the kind on the run record and send `reason` on every failure.
- Evidence: confirmed. Related:
  [#71](https://github.com/PyModel/antigravity-mcp/issues/71) (closed).

### AG-03 Degraded mode can report empty output as success

- Where: `src/capabilities.ts:88`, `src/runner.ts:316`, `src/failure.ts:241`, `src/runner.ts:624`
- Trigger: the startup probe fails or passes its 15-second limit, so no output format is requested;
  `agy` then exits 0 with nothing on standard output.
- Seen: a successful result with empty output. The envelope guard runs only when an output format
  was requested, and the degraded-mode warning goes to standard error.
- Consequence: an unattended caller treats an empty answer as a finished task.
- Proposed fix: treat exit 0 with empty output as `empty_response` in degraded mode too.
- Evidence: the code path is confirmed. Candidate for the trigger: decide by starting the server
  with a probe that times out and running one delegation against a stub that prints nothing.

### AG-04 Run-store write errors are swallowed

- Where: `src/run-store.ts:186`
- Trigger: the cache directory is read-only, full or missing.
- Seen: nothing. After a restart `get_run` reports an unknown run.
- Consequence: the record of a background run is lost without notice, and `agy_status` does not say
  that the store is failing.
- Proposed fix: count failed writes, show the count and the last error in `agy_status`, and record
  one report (see the recommendation).
- Evidence: confirmed. Related:
  [#82](https://github.com/PyModel/antigravity-mcp/issues/82) (closed).

### AG-05 The login is not probed and the model-listing error is dropped

- Where: `src/models.ts:239`
- Trigger: the login is missing or expired, or the model listing fails for another reason.
- Seen: `agy_status` says the models could not be listed and gives no cause. A login fault shows up
  only after a run fails.
- Consequence: an unattended session spends a run to learn that it is not logged in.
- Proposed fix: keep the listing error and show it; add a login field to `agy_status`.
- Evidence: confirmed for the dropped error. Candidate: that no path probes the login before a run;
  decide by reading every caller of the failure classifier in `src/failure.ts`.

### AG-06 An `agy` child may outlive a killed server

- Where: `src/runner.ts:173`, `src/run-store.ts:120`
- Trigger: the server process is killed with a signal it cannot handle while a run is active.
- Seen: the run is later relabelled `interrupted`. The record holds the server's process id, not the
  child's, so nothing stops the child.
- Consequence: a detached `agy` process may keep running and writing.
- Proposed fix: store the child's process group on the run record and stop it when a stale record is
  healed.
- Evidence: candidate. Decide by killing the server mid-run and listing `agy` processes. Related:
  [#70](https://github.com/PyModel/antigravity-mcp/issues/70) (open).

### AG-07 Plugin hooks show faults in the session only

- Where: `hooks/state.js:25`, `hooks/poller.js:120`
- Trigger: the server is unavailable, or a hook handler throws.
- Seen: an `unavailable` connection state and a toast in the session; no stored record.
- Consequence: a fault in an unattended session is gone when the session ends.
- Proposed fix: write hook faults to the same store as the recommendation.
- Evidence: candidate. Decide by stopping the server during a session and reading what remains
  after the session closes.

### AG-08 Smaller reporting gaps

- Where: `src/server.ts:396`, `src/server.ts:533`, `src/runner.ts:595`, `src/update.ts:664`
- Trigger: reading back an interrupted or cancelled run; a run that passes its time limit; a failed
  update check.
- Seen: a result without an error flag; a time-limit failure with no cause; nothing.
- Consequence: each hides a cause that an unattended caller would need.
- Proposed fix: set the error flag on interrupted and cancelled runs, classify the output of a
  timed-out run, and show the update-check error in `agy_status`.
- Evidence: candidate. Decide by reading each site and adding a test for the behaviour it should
  have.
