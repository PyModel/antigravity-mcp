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

## Open entries

### AG-10 Windows descendants that outlive a self-exiting leader cannot be reaped

- Where: `skills/antigravity-mcp/scripts/kill-tree.mjs:49-82`
- Trigger: on Windows, `agy` spawns helper descendants and the leader `agy` process exits before a
  timeout or kill runs, leaving descendants running while the leader PID is eligible for reuse.
- Seen: `killChild` refuses to call `taskkill /PID <pid> /T /F` once `leaderExited` is true (to
  avoid killing an unrelated process that reused the PID) and reports `treeKillUnconfirmed: true`.
- Consequence: helper processes spawned by `agy` on Windows can outlive a timed-out or cancelled
  run after the leader exits.
- Proposed fix: bind spawned Windows child trees to a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`)
  once Node.js exposes a native Job Object option or an audited optional native helper is introduced
  (pure-JS PowerShell `Add-Type` wrappers break Constrained Language Mode / AppLocker and add
  multi-second startup overhead per spawn).
- Evidence: confirmed in code (`skills/antigravity-mcp/scripts/kill-tree.mjs:49-58`).
