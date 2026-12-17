# Upstream Antigravity CLI Changelog Sync

Synchronized automatically from [google-antigravity/antigravity-cli](https://github.com/google-antigravity/antigravity-cli) ([official CHANGELOG.md](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)) by [sync-agy-changelog.mjs](../../scripts/sync-agy-changelog.mjs) and [.github/workflows/sync-agy-upstream.yml](../../.github/workflows/sync-agy-upstream.yml).

- **Latest upstream release:** [`1.5.32`](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.32) (2026-12-16)
- **Upstream `CHANGELOG.md` SHA-256:** `a3943f3c5e8ee222`
- **Official repository:** `https://github.com/google-antigravity/antigravity-cli.git`

## Tracked Official Releases

| Upstream `agy` | Published  | Official Release                                                                            | MCP-Relevant Items |
| -------------- | ---------- | ------------------------------------------------------------------------------------------- | -----------------: |
| `1.5.32`       | 2026-12-16 | [Release 1.5.32](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.32) |                 19 |
| `1.5.31`       | 2026-12-15 | [Release 1.5.31](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.31) |                 15 |
| `1.5.30`       | 2026-12-12 | [Release 1.5.30](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.30) |                 13 |
| `1.5.29`       | 2026-12-11 | [Release 1.5.29](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.29) |                 11 |
| `1.5.28`       | 2026-12-10 | [Release 1.5.28](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28) |                 15 |
| `1.5.27`       | 2026-12-09 | [Release 1.5.27](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.27) |                  9 |
| `1.5.26`       | 2026-12-08 | [Release 1.5.26](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.26) |                  8 |
| `1.5.25`       | 2026-12-05 | [Release 1.5.25](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.25) |                  8 |
| `1.5.24`       | 2026-12-04 | [Release 1.5.24](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.24) |                  8 |
| `1.5.23`       | 2026-12-03 | [Release 1.5.23](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.23) |                  6 |

## Recent MCP-Relevant Upstream Changes

### [1.5.32](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.32) (2026-12-16)

- Added support for enforcing agent, browser, MCP, and feature governance (`agentControls`, `browserControls`, `mcpControls`, and `featureControls`) from an MDM-deployed `admin_settings.json` file for organizations without Gemini Enterprise cloud admin controls, with cloud admin controls taking precedence where they apply.
- Improved account eligibility refusal messages to display the server's message directly without the raw `Eligibility check failed: PERMISSION_DENIED (code 403):` prefix, appending `"Run /logout to sign in with another account."` for refused scopes or account-level permission denials without a remediation link.
- Fixed `-i` / `--prompt-interactive` sending its prompt before sign-in, settings validation, onboarding, workspace trust, and resumed-conversation loading finish, so declining workspace trust exits without running the prompt.
- Fixed extra folders added via `--add-dir` or `/add-dir` that sort alphabetically earlier from displacing the launch working directory as the primary workspace.
- Fixed `--add-dir` workspace folders being ignored in `agy remote-control serve` sessions, registering valid deduplicated directories while skipping missing or non-directory paths.
- Fixed `/mcp` showing a `?` indicator and inline actions for administrator-disabled MCP servers; they now render dimmed with a `-` indicator and `"disabled by admin"` status, hiding inline actions and sign-out prompts.
- Fixed `agy acp` ignoring `AGY_CLI_AUTO_COMPACT_OVERRIDE` by resolving it per session against the active model's context window while preserving existing checkpoint settings.
- Fixed `session/list` in `agy acp` ignoring the optional `cwd` filter (rejecting malformed parameters or non-absolute paths with JSON-RPC `-32602`) and properly decoded percent-encoded, Windows drive, and UNC/WSL `file://` workspace URIs.
- Fixed `/remote-control` and `--remote-control` reporting `"Remote control is not enabled for your account."` when blocked by an administrator; they now report `"Remote control is disabled by organization policy."` (including when the policy check fails closed).
- Fixed the background `agy remote-control` daemon on Windows flashing transient console windows when spawning child processes such as stdio MCP servers, hooks, or Git.
- Fixed Application Default Credentials (`AGY_ADC_AUTH`) sessions losing their model catalog and feature defaults when live default-config fetches fail with `USER_PROJECT_DENIED`, unstructured HTTP 403 proxy blocks, HTTP 407/502/503/504, or network, TLS, and timeout errors by falling back to built-in defaults while still failing fast on authentication, `IAM_PERMISSION_DENIED`, and HTTP 500 errors.
- Fixed Gemini Enterprise and other non-consumer sessions sending startup and quota requests to consumer endpoints, preventing spurious 100% consumer quota bars and blocked calls behind VPC Service Controls perimeters.
- Fixed workspace rule files (`AGENTS.md`, `GEMINI.md`, and `.agents/rules/*.md`) pulling in files outside the workspace via `@[label](path)` includes by blocking parent-directory traversal, home-relative and absolute paths, and escaping symlinks while leaving global rules and trusted global plugins unchanged.
- Fixed `/projects` creation and updates in `--remote-agent` sessions to reject files larger than 8 MiB before uploading, avoiding rolled-back project creates and partial updates.
- Fixed MCP tool and resource responses inlining empty, malformed, or MIME-mismatched binary media by validating payloads up front (and normalizing `image/jpg` to `image/jpeg`), keeping rejected media offloaded to disk so it cannot break later turns with HTTP 400 errors.
- Fixed binary media validation to restore PDF checks for `read_file`, `agy acp` prompts, and MCP media, and degraded unreadable legacy media references to text descriptors instead of failing subsequent turns.
- Fixed MCP OAuth sign-in reusing stale pending flows when a server's URL or configured OAuth client changes by binding pending flows to the server URL and client credentials and discarding mismatches.
- Fixed quota error classification to treat `third-party quota reached` responses as hard quota exhaustion instead of transient rate limits even when structured error metadata is absent.
- Fixed the Remote Control browser view keeping `Send` disabled and showing quota-exhausted warnings when the default Orchestrator model reached 0% quota while a selected custom planner model still had quota.

### [1.5.31](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.31) (2026-12-15)

- Added `/usage` command support to `agy acp` (advertised in `available_commands_update`), returning live session context usage, cumulative token counts (including resumed and forked history), and refreshed account quota without making a model call.
- Changed model selection in `/model`, `--model <model>`, and `agy acp` to honor each model family's server-configured default reasoning effort when selecting a non-default model family (previously always fell back to `medium`), while keeping explicit `--effort` overrides and saved per-family choices intact.
- Improved `/projects` to list the active session's project (`current`) directly below `+ New project...` across both local and `--remote-agent` sessions (including when it matches a search filter), while keeping remaining projects in their existing order.
- Improved terminal-output and browser-launch security by stripping ANSI escape sequences, control characters, and Unicode format characters from headless text reports (`agy models`, `agy usage`, and `-p` commands such as `-p "/usage"`, `-p "/model"`, and `-p "/credits"`), enforcing valid `https://` upgrade links in `-p "/credits"`, and validating `/plugin` and `/projects` OAuth sign-in URLs in `--remote-agent` sessions before opening a browser.
- Fixed the interactive `/usage` (and `/quota`) panel staying stuck on `"Loading quota summary..."` when the initial quota fetch fails; it now displays the account eligibility message (with any verification or appeal link) or the load error, keeps previously loaded quota visible on transient refresh failures, and clears stale errors on `/logout` and account switches.
- Fixed active MCP server connections, cached server states, and in-flight MCP reloads or OAuth sign-ins persisting across `/logout`, account switches, and billing plan or license changes by resetting and reloading MCP servers for the active session.
- Fixed workspace-scoped plugin MCP servers being stopped and removed when an organization's remote-agent admin policy refreshes or changes.
- Fixed `agy plugin import` dropping custom HTTP `headers` on remote MCP servers when importing Gemini CLI extensions, and wrote staged plugin `mcp_config.json` files atomically with owner-only `0600` permissions (previously `0644`).
- Fixed `agy acp` leaving active or steered `session/prompt` turns hung and pending permission or `ask_question` prompts orphaned across authentication rebinds or server shutdown (while keeping sessions usable for subsequent turns), and kept interaction contexts canceled after `session/close`.
- Fixed `--remote-agent` failing to block unsupported Gemini Enterprise Classic licenses and Application Default Credentials sessions locally before querying admin controls, and replaced the generic unavailability message with specific errors for administrator disablement and unsupported license or authentication modes.
- Fixed `--remote-agent` conversation file reads (such as `/artifact`) and `@` file searches falling back to local host files instead of failing when the cloud conversation route is unavailable.
- Fixed mid-stream connection resets on streamed model and `--remote-agent` responses raising a spurious decode error on the truncated trailing frame (or dropping the error on remote terminal streams) instead of delivering completed frames and reporting the transport error.
- Fixed `read_file` and `agy acp` prompt attachments accepting empty zero-duration MP4 and MOV videos (such as single-frame screen-recording rollover files) that then failed subsequent model turns with invalid-media errors, rejecting them up front while still allowing fragmented recordings.
- Fixed `/swarm` low-quota checks skipping chained execution handoffs (such as Orchestrator coordinator model handoffs) or checking a stale roster model instead of the currently active model.
- Fixed waiting MCP tool elicitation prompts in the Remote Control browser view hiding the pending tool call's inputs by adding a collapsible `"Show tool arguments"` section above `Submit` and `Decline`.

### [1.5.30](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.30) (2026-12-12)

- Added automatic fallback to the CLI's bundled Python runtime on Linux, macOS, and Windows for local MCP servers in official first-party Marketplace plugins and organization-managed plugins when no usable `python3` or `python` interpreter is on `PATH` (skipping uninstalled Windows Store aliases and unconfigured macOS Command Line Tools shims without opening OS install prompts, while still preferring an installed Python on `PATH`).
- Changed the default HTTP `User-Agent` header on outbound Streamable HTTP MCP and MCP OAuth requests from `Go-http-client` to `antigravity-client/<version>` while continuing to honor custom `User-Agent` headers configured for a server on same-origin requests.
- Improved `Usage Indicators` in `/config` to preview `Context window`, `Model quota`, and `Quota reset time` live on the bottom prompt divider and built-in status line as you toggle them with `Space` (restoring the saved state on `Esc`), and to fetch account quota automatically when a quota indicator is enabled without a cached snapshot.
- Improved browser MCP and enterprise URL-policy security by declaring `execute_url` permission targets on both eager and lazy calls across Chrome DevTools and browser-automation MCP servers (including Playwright, Puppeteer, Selenium, Browserbase, and `browser-use`), enforcing administrator browser-access (`browser_enabled`) and allowed-site (`actuation_allowed_urls`) policies directly across MCP tool calls, resource reads, tab switches, and post-navigation outputs (failing closed when policy cannot be verified), and preventing non-canonical or percent-encoded hostnames from widening URL grants past an organization's allowed sites.
- Improved `agy install` shell-profile safety when writing `PATH` entries to POSIX and Fish startup files by escaping shell metacharacters and rejecting `--dir` paths containing newlines, NUL bytes, or `:`.
- Fixed `agy acp` ignoring saved `permissions` rules (`allow`, `deny`, and `ask`) in `settings.json`, and isolated per-field decoding so an unrelated malformed setting no longer resets permission and sandbox settings to defaults.
- Fixed `/resume` (in both local and `--remote-agent` sessions) and `--continue` listing or resuming archived conversations, surfaced local storage errors when deleting a conversation in `/resume` instead of silently succeeding, and rejected path separators and `.`/`..` segments in local `/resume` ID lookups.
- Fixed `agy usage` and headless `-p "/usage"` printing empty text output on plans whose quota summary contains only informational groups without metered buckets (such as shared-pool Google Workspace plans).
- Fixed `agy conversations compact` (and `--undo`) leaving files split across original and backup paths when removing the source `-shm` file fails mid-swap by rolling back both the renamed SQLite database and its `-wal` file.
- Fixed `--remote-agent` model loading so signing out or switching accounts immediately clears cached remote models without caching transient auth errors, disjoint local and remote catalogs still list enabled remote models while honoring local and admin disables, and ineligible auth modes fail closed locally without contacting the consumer remote-agent endpoint.
- Fixed `--remote-control` and `/remote-control` keeping a previous account's reverse tunnel or cached Remote Control feature flags active across `/logout`, account switches, or personal-to-business plan changes by immediately disconnecting the tunnel, rejecting in-flight requests from the replaced session, staying disconnected while plan selection is pending, and reconnecting cleanly on eligible new accounts.
- Fixed `agy remote-control start` background daemon sessions omitting local cross-process conversation presence locks, so conversations open in both the Remote Control browser view and a local CLI instance now display the open-elsewhere warning on both sides and are recognized as active by `--continue` and `agy conversations` cleanup.
- Fixed `agy remote-control start` on Linux writing unescaped `systemd` user-service `ExecStart=` entries when the binary path or arguments (such as `--name`) contain `%`, `$`, `;`, or newlines.

### [1.5.29](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.29) (2026-12-11)

- Changed the client-side per-file inline attachment limit in `--remote-agent` cloud conversations from 20 MB to 8 MiB to match the server limit, so oversized attachments fail immediately with an error message before reading from disk, provisioning a cloud environment, or uploading (voice-turn audio clips remain exempt).
- Improved `/swarm board` open latency in `--remote-agent` sessions by displaying buffered board snapshots immediately while refreshing in the background, preempting passive polls, and reading swarm files in parallel.
- Improved local credential security by writing `mcp_config.json` with owner-only `0600` permissions (previously `0644`) to protect stored MCP secrets and `Authorization` headers and avoid loosening existing `0600` files on edit.
- Improved `--json-schema` validation security by blocking external `file://`, relative-path, and remote `$ref` and `$schema` loads while keeping embedded metaschemas and internal `#/$defs/...` references working.
- Fixed the interactive `/usage` panel showing `0.00%` and `"Quota exhausted"` for quota buckets with missing data or count-based remaining balances; it now displays `"Quota info unavailable"` when data is absent and `"<N> remaining"` for counted buckets.
- Fixed launching with `--remote-control` displaying `"Remote control on for this session."` and a companion link when Remote Control is disabled for the account; it now prints `"Remote control is not enabled for your account."`, matching `/remote-control`.
- Fixed a race during MCP server authentication where a late OAuth completion from a canceled or superseded sign-in attempt could overwrite a newly opened server's status.
- Fixed an in-flight quota refresh retaining or displaying the previous account's quota after signing out or switching accounts.
- Fixed subagents and hidden `run_workflow` child agents stalling on unseen MCP plugin sign-in prompts by reporting required sign-ins back to the parent agent so the prompt surfaces in the main conversation.
- Fixed active MCP server connections, pending OAuth flows, and stale admin policies outliving a sign-out, account switch, or plan switch in `agy remote-control` daemon sessions by resetting and reloading MCP and plugin MCP servers under the active session's controls.
- Fixed `--remote-agent` cloud-scoped conversation searches (`/resume` and `@conversation:`) running without a timeout by applying the remote search timeout, and scoped `@conversation:` autocomplete in the Remote Control browser view to the active composer's own backend and machine.

### [1.5.28](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.28) (2026-12-10)

- Added top-level `agy login` (`--no-browser`, `--status`) and `agy logout` subcommands to sign in (via browser OAuth with automatic paste-code fallback over SSH or headless Linux), check authentication status (exiting `0` when signed in or `1` otherwise), and clear saved OAuth credentials directly from the shell without opening the interactive TUI.
- Added an opt-in multi-select `Usage Indicators` setting in `/config` (`usageIndicators` in `settings.json`, `off` by default) with three options: `Context window` (`"context"`) to show context usage on the bottom prompt divider (such as `ctx 420k/1M`), `Model quota` (`"quota"`) to show the active model's remaining quota bar and percentage in the built-in status line, and `Quota reset time` (`"reset"`) to show time until the active model's quota resets on personal accounts.
- Added live `/swarm board` and active-items swarm tray support in `--remote-agent` sessions, tailing the remote sandbox's swarm board incrementally without waking stopped sandboxes during background polling.
- Added per-turn session forking in `agy acp` by attaching step-keyed `messageId` values to `agent_message_chunk` and `agent_thought_chunk` updates and honoring `_meta.jetbrains.air.fork` (`messageId`) in `session/fork` to branch after the turn containing that message (rejecting unknown or malformed IDs with JSON-RPC `-32602`).
- Improved CPU and memory usage on multi-core machines by capping the CLI process's default in-process `GOMAXPROCS` at `4` (matching `agy acp`) without changing the `GOMAXPROCS` environment variable inherited by shell commands or MCP subprocesses.
- Improved opening, switching, and rewinding conversations (`/resume`, `/rewind`, `--conversation`, and `--continue`) by displaying the `"Loading conversation"` status line and suppressing the brief startup banner flash until history loads.
- Improved MCP OAuth security by binding pre-registered OAuth clients to their canonical HTTPS MCP server and authorization server URLs and validating discovered authorization and token endpoints against allowlisted hosts.
- Fixed `agy acp` (including `--process-per-session` workers) automatically resuming unrelated interrupted conversations from earlier sessions in the background on startup, which could race with `session/resume`.
- Fixed `agy usage`, headless `-p "/usage"`, and custom `statusLine` JSON payloads reporting `0` remaining (`remaining_amount: 0`) when a quota bucket's remaining count is missing; text output now prints `"quota info unavailable"` and JSON output omits `remaining_amount` and `remaining_fraction` when absent.
- Fixed non-retryable quota-exceeded responses (`NON_RETRYABLE_QUOTA_EXCEEDED`) being repeatedly retried as transient rate limits instead of failing immediately.
- Fixed Streamable HTTP and plugin MCP OAuth sessions unnecessarily rotating or losing credentials during transient non-auth failures or concurrent sessions by restricting forced refreshes to HTTP 401/403 responses, coordinating refreshes across processes with file locks, and writing the MCP token store atomically.
- Fixed plugin MCP servers keeping the previous account's live sessions, credentials, and admin restrictions active after signing out or switching accounts by disconnecting prior sessions and verifying the active account scope on every request.
- Fixed subagents stalling indefinitely on unanswered MCP tool elicitation prompts by enforcing the subagent interaction timeout and canceling expired prompts while leaving interactive root sessions unbounded.
- Fixed `--remote-agent` cloud terminal routing and buffered input state staying cached across `/logout`, account switches, and conversation or project deletions, while keeping live terminals intact across routine same-account token refreshes.
- Fixed voice dictation in the Remote Control browser view collapsing backend failures into generic reconnect loops and misclassifying server permission-denied or daily quota errors as blocked browser microphone permissions or busy sessions.

### [1.5.27](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.27) (2026-12-09)

- Added multimodal audio, video, and PDF prompt support in `agy acp`, advertising `promptCapabilities.audio` in `initialize`, accepting inline `audio` content blocks and embedded `audio/*`, `video/*`, and `application/pdf` resources in `session/prompt`, and rejecting malformed or oversized media up front with JSON-RPC `-32602`.
- Improved conversation switching responsiveness in `/resume` (for both local and `--remote-agent` sessions) by loading conversation details once per switch instead of repeating the lookup multiple times.
- Fixed non-scope HTTP 403 and permission-denied responses being misclassified as missing OAuth scopes and prompting you to `/logout` and `/login`, and stopped queued prompts or mid-turn messages from retrying non-transient permission-denied send failures indefinitely.
- Fixed non-ADC Gemini Enterprise CLI sessions omitting the `X-Goog-User-Project` billing header on enterprise requests, and fixed switching enterprise licenses, Google Cloud projects, or Personal and Business plans leaving cached remote routing state pointed at the previous account or tenant.
- Fixed shell commands failing before spawning a shell when `$HOME` is out of disk space or quota (blocking cleanup commands such as `rm` or `df`), and stopped rewriting an unchanged `agentapi` helper on every command.
- Fixed background task, subagent, and scheduled timer notifications being silently dropped when disk space or quota is exhausted by buffering undelivered messages in memory and writing read-state files atomically.
- Fixed potential crashes in `/usage` and `agy usage` when a quota bucket has no reset timestamp or no account client is configured, and fixed concurrency races in `/btw` side-question timeouts and concurrent conversation starts or `/fork` operations.
- Fixed streaming RPC error trailers being treated as successful completions and dropping structured error details (such as quota exhaustion metadata) in the Remote Control browser view.
- Fixed failed plugin account disconnects silently closing the plugin detail page and fixed MCP authentication error banners staying hidden on the default Overview tab in the Remote Control browser view.

### [1.5.26](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.26) (2026-12-08)

- Added HTTP MCP server support (`mcpCapabilities.http`) in `agy acp`'s default single-process mode (previously available only with `--process-per-session`), isolating same-named servers with different URLs or headers per session and keeping explicit `Authorization` headers separate from the shared OAuth token store.
- Added the `/credentials` (alias `/creds`) slash command and in-chat credential prompt rendering for `--remote-agent` sessions, letting you list, add, rotate (`r`), and delete (`d`) cloud credentials through a masked interactive panel (or `/credentials list` and `/credentials delete <id>`) without saving secrets to prompt history or transcripts.
- Added remote conversation search in `/resume` and `@conversation:` completions during `--remote-agent` sessions, automatically reconnected remote conversation summary streams after disconnects, and warmed up the remote environment when switching to an existing conversation in `/resume` so the first prompt runs without waiting.
- Changed client-configured MCP servers in `agy acp` to load tools lazily through `call_mcp_tool` by default instead of loading every tool schema eagerly into the prompt; previously, attaching large MCP servers could exceed the customization token budget and drop tools across the session. Editors that need eager schemas can opt in via `_meta.antigravity.eagerMcpServers`, `_meta.antigravity.forceAllToolsEager`, or per-tool `_meta["antigravity/alwaysLoad"]`.
- Changed `Permission Preset` on the `Remote Agent` tab of `/config` in `--remote-agent` sessions to consolidate options down to `proceed-in-sandbox` and `always-proceed (turbo)`, retiring the separate `request review` preset.
- Fixed `/plugin` in `--remote-agent` sessions being hidden when no local marketplace was configured and routing subcommands to local disk; `/plugin` now routes `list` and `disconnect` through remote APIs, refuses local-disk subcommands, lists keyless and configured credential-backed plugins under `Installed` with an inline masked configuration form, and shows sync-latency guidance during browser OAuth sign-in.
- Fixed `agy acp` persisting client-provided MCP server environment variables, HTTP headers, and tokens into saved conversations and forks, and prevented client MCP server names from colliding with or hiding `mcp_config.json` or plugin servers while preserving enterprise MCP allowlist matching on renamed servers.
- Fixed `agy acp`'s JSON-RPC reader dropping a final newline-delimited message without a trailing newline at EOF and rejecting case-varied `Content-Length` headers.

### [1.5.25](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.25) (2026-12-05)

- Added an optional `Setup Script` step when creating or editing cloud projects in `/projects` during `--remote-agent` sessions, letting you preview, edit `setup.sh` in your configured editor, or clear the script while keeping existing project settings intact.
- Added `autoReview` metadata in `agy acp` (advertised via `agentCapabilities._meta.antigravity.autoReview` in `initialize` and attached to `tool_call` notifications and `session/request_permission` requests in `auto` and `accept-edits` modes) so ACP clients can distinguish auto-approved tool calls from escalated ones and inspect the escalation trigger.
- Improved `agy plugin validate` to check plugin MCP server tool-name prefixes (`mcp_<plugin>_<server>_`) against the 64-character and character-set limits, reporting errors when a prefix prevents tools from loading and warnings when little room remains for tool names.
- Improved the organization prepaid AI credits exhausted banner in the Remote Control browser view with updated copy (`"Organization prepaid AI credits are empty"`) and a `"Learn more"` link to prepaid credits documentation.
- Fixed Remote Control sending repeated or spurious `"Agent finished"` push notifications when a conversation ends in an error (such as quota exhaustion), is interrupted, or transitions idle without new progress.
- Fixed rolling 5-hour usage limit errors being retried as transient errors in the CLI and showing an upgrade prompt instead of `"5-hour usage limit reached"` with a `"Select another model"` action in the Remote Control browser view.
- Fixed `GEMINI_API_KEY` sessions printing raw API error payloads instead of the server's user-facing message above the appeal link on HTTP 403 terms-of-service responses.
- Fixed an in-flight background permissions fetch overwriting newly saved global permission rules in `--remote-agent` sessions.

### [1.5.24](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.24) (2026-12-04)

- Added voice dictation support (`/voice`, `/record`, and dictation shortcuts) in `--remote-agent` sessions.
- Improved `--remote-agent` sessions to route all slash commands and skills through the remote agent instead of falling back to local ones, surfacing remote built-in commands and grouping `/skills` into remote workspace, personal, cloud plugin, remote, and built-in sections.
- Improved prompt-budget truncation for customizations (rules, skills, workflows, agents, and MCP tools) to evict lower-precedence global (`~/.gemini`) entries before workspace entries and isolate same-named customizations across scopes.
- Fixed mid-turn HTTP 403 errors (such as account suspension or billing action notices) hiding appeal links or displaying raw streaming error payloads instead of the actionable error message and link.
- Fixed concurrent permission rule edits or project switches dropping changes or mixing rules across projects, and fixed adding a permission rule under `--settings` clearing empty session permission lists.
- Fixed enterprise admin MCP allowlists (`mcp_allowlist`) ignoring remote servers configured with `serverUrl` or `server_url` and failing open instead of failing closed when allowlist JSON is malformed.
- Fixed `agy plugin import` overwriting an already-imported local plugin's files on disk before checking whether it was already imported when `--force` is omitted.
- Fixed a crash in `/mcp` when opening or reloading the panel after the MCP server list shrinks while scrolled down.

### [1.5.23](https://github.com/google-antigravity/antigravity-cli/releases/tag/1.5.23) (2026-12-03)

- Added support for the standard ACP `session/fork` method in `agy acp` (advertised via `sessionCapabilities.fork` in `initialize`), letting clients branch an existing conversation into a new active session that is immediately ready for prompts without replaying inherited history.
- Added `!` bash mode support in `--remote-agent` sessions, running commands in a fresh remote sandbox terminal with streamed output and cancellation.
- Improved `agy plugin validate` to support Agent Plugins 1.1.0 manifests, validating `mcp.json` against the declared specification version and checking 1.1.0 portable `hooks.json` files (including `UserPromptSubmit` and missing local script paths).
- Improved standalone `AGENTS.md` and `GEMINI.md` workspace rule files to read optional YAML frontmatter `description` (or `summary`) fields so the agent sees rule summaries when large rule sets exceed the rules budget and are listed as pointers.
- Fixed `agy acp` returning error code `-32602` (invalid params) instead of `-32002` (resource not found) when `session/prompt`, `session/set_model`, `session/set_mode`, or `session/set_config_option` is called with an unknown `sessionId`, and validated the session before checking option IDs in `session/set_config_option`.
- Fixed interactive input prompts (elicitations) from stateless HTTP MCP servers failing or being dropped when the server omits or changes its progress token by binding elicitation requests directly to the active tool call.
