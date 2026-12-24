# Contributing to `@pymodel/antigravity-mcp`

Thanks for helping make `@pymodel/antigravity-mcp` clean, reliable, and safe across every CLI coding agent. Small, focused PRs with concrete verification evidence land fastest.

## Local Setup & Verification

Use **Node.js 24**, as CI does. The published package supports Node.js 20+.

```bash
scripts/check.sh         # every check that must pass before a PR
```

It installs missing or outdated dependencies, runs all checks even when one fails, and lists the
failed ones at the end. CI runs the same script on Ubuntu and macOS. To run one check at a time:

```bash
npm ci
npm run check:lines      # enforces <= 1000 lines per code file, tests included
npm run check:guards     # enforces doc links, env parity, plugin manifests, workflow & stdin safety
npm run format:check     # Prettier formatting check
npm run typecheck        # strict TypeScript check
npm test                 # Vitest unit, protocol, confinement, and relay suites
npm run build            # esbuild bundle to dist/index.js
npm run check:release    # metadata, docs, and template consistency check
npm run test:package     # clean production tarball install + stdio smoke
npm run test:plugin-launch # fault-injection matrix for the git-installed Claude Code plugin (see below)
```

The mod's own type-check (`npm run typecheck:mod`) needs the declarations the engine writes into
`.claude-plugin/types` when a session loads this plugin from the folder; it skips when they are
absent. Editors that resolve modules through `node_modules` alone cannot see them, so after such a
session run `node scripts/dev-mod-types.mjs` to write a local, untracked shim that points at them.

### Claude Code plugin launch

Claude Code installs the plugin from the `stable` branch as a git checkout without `dist/`.
`scripts/launch-mcp.mjs` starts it; its resolution order is in
[docs/multi-client-support.md](docs/multi-client-support.md). `stable` also carries
`plugin-runtime/`, a self-contained bundle with a sha256 manifest
(`npm run build:plugin-runtime` writes it locally; it is gitignored on `main`).

`npm run test:plugin-launch` runs the fault-injection matrix (`scripts/smoke-plugin-launch.mjs`,
cells in `scripts/plugin-launch-matrix.mjs`) over the installed shape: the tracked tree plus or
minus the bundle, started with the command from `.claude-plugin/mcp.json`, across working
directory, global binary, npm `offline`/`prefer-offline` from env and `.npmrc`, cache state
(cold, warm, stale, corrupt runtime, corrupt bundle) and blocked network (proxies at
`127.0.0.1:9`, `npm`/`npx` traps exiting 97). One cell replays a stale cached packument on a
local Verdaccio (`scripts/plugin-launch-registry.mjs`), installed with `--ignore-scripts` into a
temp prefix at the exact version pinned there; it is test tooling, not a dependency. The matrix
needs `npm run build` first, a POSIX shell, and network for the Verdaccio install and the
published-version cells. Useful flags: `--skip-unpublished` (release PRs), `--only <regex>`,
`--skip-registry`, `--tree-rev <tag>` (test an old release, for example `v2.10.0`), `--keep`.
CI runs it on Linux and macOS with Node 20 and 24, and `release.yml` runs it in full from the
tag before `stable` moves.

Every launcher bug fixed so far has a case in `test/launcher-regressions.test.ts`.
`node scripts/replay-launcher-regressions.mjs` (full history needed) proves each case fails on
the revision before its fix and passes on the working tree. Add a case and a `CASES` row with
every launcher fix.

Optional checks when an authenticated `agy` binary is on `PATH`:

```bash
npm run test:agy-contract # read-only live agy CLI contract probe (0 model turns)
npx vitest run test/agy.live.test.ts
```

On busy macOS hosts, `ps` output can exceed the 1 MiB default for `spawnSync`. Both process snapshots in
`scripts/run-ci-tests.mjs` use a bounded 64 MiB buffer so the watchdog can still find detached helpers.
If a cleanup test times out, check the watchdog’s stderr for a `ps` snapshot failure with `ENOBUFS`
before changing any timeout. The diagnostic identifies which snapshot failed and omits its contents.
For monitor tests, advance the polling clock with the monitor open. Mount the animated pane at the
first visual assertion when earlier frames are irrelevant to the test.

## Engineering Guardrails

Every change must uphold these invariants. Reviewers and CI reject PRs that weaken them.

1. **Single-file length cap (`<= 1000` lines):** Every code file in the repository, tests included, must stay at or below 1,000 lines (`npm run check:lines`). Split cohesive modules before adding code that would cross the limit.
2. **Fail-closed authority & path containment:**
   - Explicit restrictions (`--mode plan`, explicit `--sandbox`, `AGY_READ_ONLY_ENFORCEMENT=require` or `strict`) must fail closed if the installed `agy` or OS cannot honor them.
   - Normalize `cwd`, `dirs`, `files`, and non-JSON `schema` file paths against `req.cwd` and validate them with `assertWithinRoots` before spawning any child process.
   - Reject NUL bytes and leading `-` flag-shaped path/option values before spawn; bind prompts via `--print=<prompt>` when supported.
   - Keep macOS read-only Seatbelt confinement blocking all writes beneath workspace roots and ancestor unlinks by default (`workspace` mode, so shell tools, web search, caches, and MCP subprocesses keep working), and preserve opt-in deny-by-default confinement (`AGY_READ_ONLY_ENFORCEMENT=strict`) allowing only null/tty devices, `agy` state (`~/.gemini`), and temp directories.
3. **Nonce-fenced untrusted output & scrub-before-truncate egress:**
   - Every delegated answer, partial output, and error payload passes through `redact` / `redactDeep` _before_ truncation.
   - Never place trusted bridge metadata after untrusted model output; keep all headers nonce-fenced (`makeNonce()`).
4. **Safe recovery without blind write replay:**
   - Never automatically retry or fail over a writable (`write: true`) turn that executed turns or emitted partial output, or any run whose working tree moved (`NotRepeatedError`, `WarmTurnUncertain`).
   - Automatic failover (quota / `invalid_model`) and single transient network retry are allowed only when demonstrably safe (read-only plan run with unchanged working tree and no partial output, or a zero-turn/zero-token pre-execution failure) and within budget.
   - Cooldowns (per-model and shared quota groups from `agy usage --json`) govern candidate skipping across independent requests and safe failovers.
5. **Strict configuration & types:**
   - No `any`, unconstrained `unknown`, or `@ts-ignore`.
   - Security and runtime env vars must parse strictly (`ConfigError` on invalid values). Explicit `AGY_DEFAULT_MODEL` / `set_model` pins fail loudly when unlisted; unset defaults auto-adapt across live `agy models` inventories.
6. **Minimal production footprint & non-blocking MCP startup:**
   - Keep runtime dependencies minimal (`@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `zod`). Justify any new dependency in the PR description.
   - Never block MCP `initialize` on subprocess probes or temp-directory sweeps.
   - Declare accurate MCP `ToolAnnotations` on every tool and keep compatibility across Claude Code, Codex CLI, OpenCode, Pi, and generic stdio MCP clients.
7. **Regression tests & CLI contract coverage:**
   - New behavior ships with unit/protocol tests.
   - Bug fixes ship with a regression test that fails before the fix and passes after.
   - `agy` CLI protocol/wording changes ship with recorded fixtures in `test/agy-contract.test.ts`.
   - Never commit AI co-author trailers or generated footers in git commits or PR descriptions.

## Linear Integration & Issue / PR Workflow

This repository uses GitHub Issues and PRs structured for clean two-way **Linear GitHub Sync**:

### Issues

- Use the structured **Bug report** or **Feature request** issue forms in `.github/ISSUE_TEMPLATE/` (blank issues are disabled).
- Fill in **Area**, **Host Agent**, and **Severity** (for bugs) so Linear triage and label routing map cleanly without manual re-sorting.
- If an item already exists in Linear, paste its ID (for example `PYM-123`) in the **Linear Issue ID** field.

### Branches

Name branches using `<type>/<linear-id>-<short-slug>` (or `<type>/<short-slug>` for external community contributions):

```text
feat/PYM-142-shared-quota-cooldowns
fix/PYM-188-warm-stderr-diagnostics
docs/PYM-201-codex-pi-setup
```

Including the Linear ID in the branch name automatically links the branch in Linear and moves the issue to **In Progress**.

### Commits & Pull Requests

- Commits and PR titles must follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`, `ci:`), imperative mood, `<= 100` characters (`<= 72` recommended for PR titles). `commitlint` runs on `commit-msg` and CI ([`.github/workflows/pr-title.yml`](.github/workflows/pr-title.yml), [`.github/workflows/ci.yml`](.github/workflows/ci.yml)).
- The commit types set the next version: `!` gives a major version, `feat` a minor version and `fix` a patch. From five fixes on, the release is a minor version (`scripts/release-config.mjs`). Write the PR title for users: it becomes the line in the release notes.
- Open PRs against `main` using `.github/PULL_REQUEST_TEMPLATE.md`.
- Link the Linear issue in the PR body using magic keywords (`Closes PYM-123`, `Fixes PYM-123`, or `Refs PYM-123`) so Linear transitions the issue to **In Review** on open and **Done** on squash merge.
- Squash merge is the only enabled merge strategy. All CI checks (`scripts/check.sh` on Ubuntu and macOS, the Node 20 and Docker jobs, `pr-title`) must pass.
- Keep `package.json`, `package-lock.json`, `server.json`, `.claude-plugin/*`, `.codex-plugin/*`, `.agents/plugins/marketplace.json`, `README.md`, and `docs/multi-client-support.md` synchronized when changing versions or public copy (`npm run check:release` and `npm run check:guards`).

### Release & Upstream Bot CI Setup (Maintainers)

[`.github/workflows/release.yml`](.github/workflows/release.yml) and [`.github/workflows/sync-agy-upstream.yml`](.github/workflows/sync-agy-upstream.yml) act as the PyModel organization's `pymodel-release-bot` GitHub App (`Contents`, `Pull requests` and `Issues`: read & write; webhooks disabled), so release and upstream-sync PRs start CI without a maintainer approving the runs. The App's credentials live at the organization level, shared only with selected repositories:

- Organization variable `RELEASE_BOT_CLIENT_ID`: the App's Client ID.
- Organization secret `RELEASE_BOT_PRIVATE_KEY`: the App's private key.

To use the bot in another PyModel repository, add the repository to the App installation's selected repositories, and to the selected repositories of both the organization variable and the secret. Do not create repository-level copies: a repository variable or secret with the same name overrides the organization value.

Each job mints a short-lived, job-downscoped installation token via `actions/create-github-app-token` only when both values are set. If either is missing, the job falls back to `GITHUB_TOKEN`, warns which one is missing, and GitHub Actions holds the bot-opened PRs in `action_required` until a maintainer approves them.

## Security Vulnerabilities

Do **not** report security issues in public GitHub issues. Report them privately via [GitHub Security Advisories](https://github.com/PyModel/antigravity-mcp/security/advisories/new).
