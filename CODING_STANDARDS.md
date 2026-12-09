# Coding Standards (Review Reference)

Read during `/code-review`, not on every implementation turn. Mechanical checks live in
`npm run check:lines`, `npm run check:guards`, `npm run typecheck`, `npm run format:check`, and
`test/zap-properties.test.ts`; this file covers judgement calls automated linters cannot enforce.

## Safety & recovery invariants

- **Zero-turn replay proof:** Never let `write: true` failover treat a missing field or a silent
  `tool_call` step (no `text_delta`, no `usage`) as zero-turn. Watch for `boolean ?? boolean` dead
  fallbacks on optional-chained non-nullable booleans (`envelope?.usageKnown ?? fallback`).
- **Scrub before slice:** Any output, error text, steer text, or partial fallback clipped to a
  character cap must pass through `redact` / `redactDeep` _before_ slicing so secret fragments
  never survive a boundary.
- **Header-safe metadata:** Any dynamic string interpolated into a `|`-delimited nonce-fenced
  header (`render.ts`, `render-status.ts`, `server-errors.ts`, `status-view.ts`, `steering.ts`,
  `concurrency.ts`) must strip newlines/control chars and replace `|`.

## Concurrency, locking & quota state

- **Write-lock parity across confinement modes:** When changing `resolveWriteLockKeys` or
  `writeConfinementPlanFor`, check BOTH enforced `"overlap"` mode and unconfined/`"repo"` fallback
  (`writePlan.allowedPaths` carries `writableDirs` and must not accidentally git-toplevel-expand
  per-lane scratch dirs).
- **Multi-group quota & cooldown races:** A model can belong to multiple quota groups (e.g. 5h +
  weekly); `exhausted` is OR across groups while `full` is AND across groups. Set provisional
  cooldowns synchronously before awaiting `agy usage`, and protect concurrent `<= 60s` burst
  backoffs when reconciling stale cooldowns on disk.
- **Backward-compatible run records:** Stored/fixture `RunRecord` objects may omit `fingerprint`,
  `startedAt`, or `pidStart`. Guard new checks so legacy records stay compatible (see
  `test/followup-106-server.test.ts` and `test/core-contract.test.ts`).

## Module seams & contract preservation

- **Real seams over line compression:** When a file crosses ~920 lines, extract a deep helper with
  a narrow interface rather than condensing lines.
- **Preserve tool & chain contracts:** Keep `TOOLS` to the documented tool set (or update
  `test/tools.test.ts` and `hooks/parser.js` deliberately), keep `SEARCH_CHAIN` Gemini-only unless
  contract tests change, and keep `hooks/poller.js` explicit on `recent_runs` if server defaults
  change.
- **Ledger accuracy:** Verify every claim in `issues_ledger.md` against the actual implementation
  files before closing or opening an `AG-` entry; never reuse a retired `AG-` number.
