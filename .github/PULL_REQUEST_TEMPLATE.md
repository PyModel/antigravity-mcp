## Linear / Issue Links

<!-- Use magic keywords for Linear GitHub Sync & GitHub autoclose:
Closes PYM-123
Fixes #123
Refs PYM-456
-->

## Summary

<!-- 1–3 concise bullets: what changed and why. -->

-

## Scope & Compatibility

- **Area:** <!-- MCP Protocol / Model Routing & Quota / Containment & Sandbox / Warm Sessions / Relay & Skills / Docs & Governance -->
- **Host agents affected:** <!-- Claude Code / Codex CLI / OpenCode / Pi / Generic stdio MCP -->
- **Breaking or contract changes:** <!-- None, or list env var / schema / minimum Node or agy version changes -->

## Engineering Guardrails Checklist

- [ ] Every code file, tests included, is `<= 1000` lines (`npm run check:lines`)
- [ ] Security & confinement invariants preserved (fail-closed flags, `allowedRoots`, nonce fencing, redact-before-truncate, no blind whole-turn replay)
- [ ] New behavior and bug fixes have tests (regression tests fail before fix, pass after)
- [ ] No new unreviewed runtime dependencies (or justified in Summary above)
- [ ] Docs, skills, and release metadata updated if public behavior changed
- [ ] PR title and commits follow Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`, `ci:`)

## Verification Evidence

<!-- Paste exact commands run and pass/fail/skipped counts. -->

- [ ] `npm run check:lines`
- [ ] `npm run check:guards`
- [ ] `npm run format:check`
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run check:release`
- [ ] `npm run test:package`
- [ ] `npm run test:plugin-launch`
- [ ] `npm run test:agy-contract` (optional when authenticated `agy` is available locally)
