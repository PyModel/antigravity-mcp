# Antigravity MCP: coding-agent setup

Verified against official host docs and local installed CLIs (`agy 1.5.26`, `claude 2.1.339`, `codex-cli 0.174.0`, `opencode v2.4.5`, `pi 1.8.0`) on **2026-12-08**. OpenCode was checked again with `v2.6.7` on
**2026-12-26**.

Antigravity MCP is a third-party MCP stdio server that lets coding agents delegate
work to Google's Antigravity CLI (`agy`). This project is maintained independently;
it is not an official Google MCP server. Pi, OpenCode, Codex, and Claude Code can
launch it as a local process. Other hosts need an MCP stdio client or can use the
bundled CLI relay described in the [README](../README.md#bundled-skills).

Install `@pymodel/antigravity-mcp@2.15.2` via a [native plugin](#native-plugins-claude-code-and-codex), the [npm instructions](#npm-installation), or a local build. The GitHub repository has been renamed to <!-- x-release-please-version -->
[PyModel/antigravity-mcp](https://github.com/PyModel/antigravity-mcp). Existing
checkouts can update their remote using the
[migration instructions](../README.md#migration-from-claude-agy-mcp).

## Native plugins (Claude Code and Codex)

Both Claude Code and Codex support installing this repository directly as a native
plugin marketplace. The native plugin bundles the `antigravity` MCP server (with the
recommended 61-minute tool timeout) together with both skills (`antigravity-mcp` and
`antigravity-mcp-routing`):

- **Claude Code:**

  ```bash
  # Inside Claude Code (2.1.275+):
  /plugin install antigravity-mcp --marketplace PyModel/antigravity-mcp

  # Or from your shell:
  claude plugin marketplace add PyModel/antigravity-mcp
  claude plugin install antigravity-mcp@pymodel-antigravity-mcp
  ```

  The marketplace entry installs the plugin from this repository's `stable` branch.
  The release workflow moves `stable` only after npm serves a release and its plugin
  launch matrix passes from the tag, so Claude Code never offers a plugin whose server
  is not on npm yet. Each `stable` commit has two parents, the previous `stable` and the
  release tag, and adds the prebuilt `plugin-runtime/` bundle to the tag's tree, so
  `stable` only fast-forwards and `main` never carries generated files.
  Because `.claude-plugin/plugin.json` bumps `version` on each release, Claude Code
  detects updates cleanly whenever the marketplace refreshes.

  **Auto-update (third-party marketplaces default to off in Claude Code):**
  `marketplace.json` has no `autoUpdate` field; turn it on per user or via settings:

  - **Interactive:** inside Claude Code, open `/plugin` → **Marketplaces** → select
    `pymodel-antigravity-mcp` → enable **Auto-update**.
  - **Declarative (`~/.claude/settings.json`, repo `.claude/settings.json`, or managed settings):**

    ```json
    {
      "extraKnownMarketplaces": {
        "pymodel-antigravity-mcp": {
          "source": { "source": "github", "repo": "PyModel/antigravity-mcp" },
          "autoUpdate": true
        }
      },
      "enabledPlugins": {
        "antigravity-mcp@pymodel-antigravity-mcp": true
      }
    }
    ```

  - **Manual update:** run `claude plugin update antigravity-mcp@pymodel-antigravity-mcp`
    (or `/plugin marketplace update pymodel-antigravity-mcp`), then run `/reload-plugins`
    in a CLI session (on Claude Desktop, start a new session or restart to apply plugin
    MCP server and monitor updates; new versions also load automatically on next launch).

  The plugin's `.claude-plugin/mcp.json` launches `scripts/launch-mcp.mjs` (`timeout: 3660000` ms),
  which runs the first of these that exists for exactly the plugin's version:

  1. a local built `dist/index.js` whose dependencies resolve (a source checkout);
  2. the prebuilt `plugin-runtime/index.js` that `stable` carries: one self-contained file
     with every dependency bundled. The launcher runs it only when
     `plugin-runtime/manifest.json` names exactly this package and version and every file
     matches its recorded sha256; otherwise it prints why, records a `launcher_exit` fault
     with a `PREBUILT_*` code in `faults.jsonl`, and tries the next runtime;
  3. the launcher-managed runtime (`~/.cache/antigravity-mcp/runtime/<version>`, or under
     `$XDG_CACHE_HOME`);
  4. a global `antigravity-mcp` whose `--version` matches;
  5. an install of `@pymodel/antigravity-mcp@<version>` into that managed runtime with npm
     (`--ignore-scripts`, inherited `offline`/`prefer-offline` overridden, output on stderr).

  A plugin installed from `stable` therefore starts with no npm call and no network,
  even on its first start after an update. Other git checkouts need the registry once per
  release. The launcher never uses `npx` and keeps the three newest managed releases.
  Set `ANTIGRAVITY_MCP_LAUNCHER_TRACE=1` to print the chosen runtime on stderr.
  Claude Code namespaces plugin-provided MCP tools as
  `mcp__plugin_antigravity-mcp_antigravity__<tool>`.

  On **Claude Code `2.1.287+`** (Desktop `2.1.286+`, VS Code `2.1.299+`), the plugin also
  loads its bundled **Claude Code Mod** (`hooks/hooks.json`, `hooks/register.js`,
  `types/index.d.ts`), providing live `Spinner` / `AbovePrompt` / `ToolUse` progress,
  and the `/agy` (alias `/antigravity`, optional `full` / `refresh`) AGY Monitor pane
  with Runs filters (`a` Active, `t` Attention, `c` Completed, `[` / `]` pagination),
  selected-run views (`1` Activity, `2` Output with `v` follow/pause, `3` Files,
  `d` Details - showing the default model read-only; ask Claude to change it), `s` Search,
  `x` Stop (`y`/`n`), `b` Back, `h` Help, and `Esc` to return
  focus to the composer while keeping the pane open. `/agy` only opens the monitor; it never
  dispatches a task (ask Claude "use agy ..." in a normal message to delegate). Individual
  surfaces can be toggled under `/config` (`show_live_bar`, `show_spinner_badge`,
  `show_result_footer`, `motion`). `motion` (on by default) animates running work only, with a
  braille spinner and a soft shimmer on the selected running run, the line above the prompt
  and running tool rows; it pauses for screen readers and on Desktop/VS Code, and no timer runs
  while nothing is running. Older
  Claude Code builds, `claude -p` / `--bare`, and `allowManagedModsOnly` policies ignore
  or fall back cleanly without affecting the MCP server or skills.

- **Codex CLI / App:**

  ```bash
  codex plugin marketplace add PyModel/antigravity-mcp
  codex plugin add antigravity-mcp@pymodel-antigravity-mcp
  ```

  The plugin's `.codex-plugin/mcp.json` registers `npx -y @pymodel/antigravity-mcp`
  with `tool_timeout_sec = 3660` while keeping Codex's working directory on your
  project. OpenAI's hosted public plugin directory is curated by allowlist, so install
  from the Git marketplace above directly.

> [!NOTE]
> If you install a native plugin, do **not** also register a standalone `antigravity`
> MCP server or manually copy duplicate skills into the same host (for example, remove a
> prior manual Claude Code entry with `claude mcp remove antigravity`). In auto-detected
> global mode, `antigravity-mcp-install-skills` detects active user-wide Claude Code
> and Codex plugins automatically and skips duplicate skill links unless `--force` is
> passed. Explicit `--agent` selection (for example `--agent claude-code`), `--project`
> mode, and `--dir` bypass automatic plugin skipping and can still create duplicate
> skill installations; check for existing plugin-provided skills before using those modes.

## Start with the local build

Follow the README's [installation](../README.md#install) and
[build](../README.md#build) instructions. Keep the checkout and its installed
dependencies available: hosts will launch its built `dist/index.js`.

From that checkout, print the two absolute paths needed by the examples:

```bash
node -p 'process.execPath'
node -p 'require("node:path").resolve("dist/index.js")'
```

Replace `/absolute/path/to/node` and
`/absolute/path/to/antigravity-mcp/dist/index.js` in the configuration blocks with
those results. The checkout directory may still be named `claude-agy-mcp`; use its
actual path. Preserve other server entries when merging configuration.

Install and authenticate [Antigravity CLI](https://antigravity.google/docs/install?tab=cli)
for the same operating-system user that runs the host. Confirm its metadata is
available from that environment:

```bash
agy --version
agy models
```

Use an absolute `AGY_PATH` if the host's environment cannot find `agy`; the
[environment settings](#authentication-and-environment-settings) differ by host.
Select the project being delegated through the tools' `cwd` and, when needed,
`dirs` arguments. The bridge checkout is the server installation, not necessarily
the project to analyze.

## Pi

For Pi CLI and Pi Roam 1.12.0, see [Antigravity in Pi](pi.md) for the optional model picker,
the separate account setup, and Roam MCP configuration. This section covers Pi CLI tool delegation.

Pi added MCP support as a **built-in extension in version 0.99.0 on
September 29, 2026**. Use a current Pi release for the configuration below; older
releases require an upgrade or a separately installed adapter with its own setup.
See the [official changelog](https://pi.dev/changelog) and
[MCP guide](https://docs.earendil.com/pi/latest/mcp).

Merge this into `~/.pi/agent/mcp.json` for user scope, or `.pi/mcp.json` for a
trusted project:

```json
{
  "mcpServers": {
    "antigravity": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/antigravity-mcp/dist/index.js"],
      "exposure": "direct",
      "timeout": 3660
    }
  }
}
```

Pi's `timeout` is in **seconds**, defaults to 60, and resets on progress
notifications (this bridge sends periodic progress heartbeats every 15s when a
`progressToken` is attached). Recent Pi releases (`pi 1.8.0+`) default `pi mcp add`
to `--exposure codemode`, which hides MCP tools inside a JavaScript sandbox; pass
`--exposure direct` (or `--exposure deferred`) so Pi exposes `delegate`,
`analyze_files`, `adversarial_review`, and `agy_status` directly. Check connections
with `pi mcp list` or `/mcp`. Run `/reload` after changing the file during a session.

Current Pi does not require a third-party MCP adapter. An installed extension
that registers `/mcp`, such as `pi-mcp-adapter`, replaces the built-in integration
inside sessions. Follow that extension's documentation if using it. Pi SDK
sessions must explicitly load the built-in MCP extension; the CLI configuration
alone does not configure an SDK resource loader.

## OpenCode

The following is the current **native V2** format. Merge it into project
`opencode.jsonc` or user `~/.config/opencode/opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "antigravity": {
        "type": "local",
        "command": ["/absolute/path/to/node", "/absolute/path/to/antigravity-mcp/dist/index.js"],
        "timeout": {
          "execution": 3660000
        }
      }
    }
  }
}
```

Run `opencode mcp list` to check the connection. Just after the background server
starts, V2 can print "No MCP servers configured"; run the command again after a few
seconds. V2 groups entries under
`mcp.servers`; a configured server connects unless `disabled` is true. The
`timeout` object uses **milliseconds** and separates `startup`, `catalog`, and
`execution`. Defaults are 30 seconds, 30 seconds, and 12 hours respectively. The
example deliberately bounds execution to 61 minutes. Progress does not extend it.

- **Code Mode:** V2 gives the agent MCP tools through its `execute` tool, as
  `tools.antigravity.delegate({ ... })`. Set `"codemode": false` in the server entry to
  list them as direct tools, such as `antigravity_delegate`.
- **Structured replies:** in Code Mode a reply with structured data reaches the agent as that data
  only. For runs and bulk actions, its `record_text` field holds the full text: the answer or partial
  answer, warnings and error. A direct JSON answer has no `record_text`: the answer is in `result`, and
  other fields, such as `resumed`, report its state.
- **Working directory:** keep `pool` off, which is the default for a local server. A shared server
  runs in one fixed folder, so a call without `cwd` works in that folder and not in your project.
- **Protocol:** keep the default `protocol: "auto"`. The bridge supports `2026-07-28` and the older
  handshake.
- **Rust client:** the `opencode-native` preview includes the same OpenCode server and reads the same
  configuration, so it needs no other setup.

Supported V1 configuration remains accepted by V2 and is normalized in memory.
V1 placed entries directly under `mcp` and used `enabled` and a numeric `timeout`.
Keep each server entry in one format; do not give a V1 client the native V2 block.
See [MCP servers](https://opencode.ai/docs/mcp-servers/),
[configuration locations](https://opencode.ai/docs/config/), and the
[V1 migration guide](https://opencode.ai/docs/migrate-v1/).

## Codex CLI and IDE

Merge this table into `~/.codex/config.toml` for user scope, or
`.codex/config.toml` for a trusted project:

```toml
# Optional top-level setting: prevent tools from disappearing on turn 1 while startup completes.
mcp_optional_startup_grace_ms = 0

[mcp_servers.antigravity]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/antigravity-mcp/dist/index.js"]
startup_timeout_sec = 30
tool_timeout_sec = 3660
```

Run `codex mcp list` or use `/mcp` in the CLI. Both timeout values use **seconds**;
the documented defaults are 10 seconds for startup and 60 seconds for a tool.
Because `@pymodel/antigravity-mcp` runs its `agy` capability and sandbox probes
asynchronously without blocking MCP `initialize`, startup is immediate even under
Codex's default 10s limit; setting `startup_timeout_sec = 30` and
`mcp_optional_startup_grace_ms = 0` adds extra headroom on cold `npx` downloads.
Use the longer `tool_timeout_sec = 3660` for delegation.

Codex CLI and its IDE integration share the host's MCP configuration. A hosted
chat does not automatically read a local `config.toml` or gain access to the local
process. See the [official MCP guide](https://learn.chatgpt.com/docs/extend/mcp?surface=cli).
The documented CLI registration syntax was verified against local
`codex-cli 0.174.0`; no user config was modified during that check.

## Claude Code

For user scope, replace both absolute paths and run:

```bash
claude mcp add-json --scope user antigravity \
  '{"type":"stdio","command":"/absolute/path/to/node","args":["/absolute/path/to/antigravity-mcp/dist/index.js"],"timeout":3660000}'
```

For shared project scope, merge this into the project's `.mcp.json` instead:

```json
{
  "mcpServers": {
    "antigravity": {
      "type": "stdio",
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/antigravity-mcp/dist/index.js"],
      "timeout": 3660000
    }
  }
}
```

Check with `claude mcp get antigravity` or `/mcp`. Project servers may need approval
inside the host. `--scope user` applies across projects; the CLI's default local
scope applies only to the current project for that user.

The per-server `timeout` is a hard wall-clock tool limit in **milliseconds**;
progress does not extend it. `MCP_TOOL_TIMEOUT` configures Claude Code's
cross-server tool limit, while `MCP_TIMEOUT` configures startup. These environment
variables are Claude Code settings, not portable MCP settings. See
[Claude Code's MCP documentation](https://code.claude.com/docs/en/mcp).

## Timeout settings

The examples use 61-minute host limits. These are configuration choices, not the
hosts' default values:

| Host        | Setting in the server entry | Example   | Unit                                       |
| ----------- | --------------------------- | --------- | ------------------------------------------ |
| Pi          | `timeout`                   | `3660`    | Seconds; progress resets the request timer |
| OpenCode V2 | `timeout.execution`         | `3660000` | Milliseconds                               |
| Codex       | `tool_timeout_sec`          | `3660`    | Seconds                                    |
| Claude Code | `timeout`                   | `3660000` | Milliseconds; wall-clock limit             |

The bridge's default `AGY_MAX_RUNTIME` is 3600 seconds, with a 15-second kill
grace. The extra host minute leaves room for cleanup and an incomplete-result
report. Account for tool-specific `AGY_TIMEOUT_<TOOL>` or global `AGY_TIMEOUT`
overrides when choosing the host limit. A queued or multi-delegation call can also
need more time than one individual AGY turn. Raising only a bridge timeout does
not extend the host's deadline. See
[Timeouts and cancellation](../README.md#timeouts-and-cancellation).

Overlapping `write: true` runs take turns behind the write lock while disjoint
confined write runs execute in parallel; tune this with `AGY_WRITE_LOCK`
(`overlap` default, `repo` for repo-wide serialization, or `off` to disable write
locking). Lock-wait time does not count against a run's bridge `timeout_sec`,
though host wall-clock tool limits still apply.

An interruption does not undo work already performed. Inspect partial output,
session metadata, and changed files before deliberately continuing. Do not
automatically resend a whole delegated task after a timeout or connection error.

By default (`AGY_DAEMON=auto`), stdio launches attach to a persistent local daemon
scoped to the effective configuration over an owner-only Unix socket (or Windows
named pipe), so in-flight runs continue across host disconnects and restarts and
can be fetched later with `get_run` or `list_runs`. Use `antigravity-mcp daemon status`
or `antigravity-mcp daemon stop --drain` to inspect or shut down the daemon, or set
`AGY_DAEMON=off` to run an isolated per-client stdio process.

Every host session on the daemon sees all runs, but a bulk action stays inside the
session that asked for it: `cancel_run` with `all`, `all_queued` or `drain`, and
`steer_run` with `all_active`, leave the runs of other sessions alone and say how
many there are. To act on a run from another or an earlier session, name its `run_id`.
After a session's `drain`, `safe_to_update` stays `false` while another attached session
can still start runs. A session that attaches later can start runs too, so restart the
daemon with `antigravity-mcp daemon stop --drain`, which drains every session.

agy gets the environment variables of the session that asked for the run, not those of
the daemon. The temp directory is the exception: it is the daemon's. The model list, the
account quota and the model choice that depends on it use the daemon's own environment,
and all its sessions share them. Sessions with another `HOME`, or whose `PATH` or
`AGY_PATH` resolves to a different `agy` executable, get another daemon; sessions whose
`PATH` strings differ share one daemon only when they resolve to the same `agy` executable
and all other partition settings match, pinning its `agy` binary to that resolved executable.
An `idempotency_key` does not cover the environment: the same request with the same key
returns the saved run, also from a session with other variables.

A new version of the daemon protocol starts a new daemon, and the old one exits after its
last client and run. Until then, new sessions can read a run of the old daemon, but only a
session that is still attached to the old daemon can cancel or steer it.

## Authentication and environment settings

There are two separate agents: the host runs its own selected model, and this
server starts AGY for delegated work. Signing into Pi, OpenCode, Codex, or Claude
Code does not authenticate AGY. Configure AGY's account or provider separately;
see the README's [pricing and cost](../README.md#pricing-and-cost) discussion for
subscription versus API billing.

These examples use local stdio and do not require a remote MCP OAuth login.
AGY must be reachable and authenticated in the environment where the server
actually runs. A desktop app, container, or remote host can have a different
`PATH`, home directory, and environment from a terminal.

To set the bridge's `AGY_PATH`, use the host's documented process environment
field, with your actual executable path:

| Host        | Environment configuration                                                        |
| ----------- | -------------------------------------------------------------------------------- |
| Pi          | Add `"env": { "AGY_PATH": "/absolute/path/to/agy" }` to the server entry         |
| OpenCode V2 | Add `"environment": { "AGY_PATH": "/absolute/path/to/agy" }` to the server entry |
| Codex       | Add `[mcp_servers.antigravity.env]` with `AGY_PATH = "/absolute/path/to/agy"`    |
| Claude Code | Add `"env": { "AGY_PATH": "/absolute/path/to/agy" }` to the server entry         |

The same fields can hold documented bridge options such as `AGY_MAX_RUNTIME`.
Keep environment values as strings. Do not assume that host API credentials
select AGY's provider or grant access to the same models.

## First model choice

By default (`AGY_ASK_MODEL=false`), delegations route immediately using the
built-in Gemini 4-first chains (or an existing saved `set_model` preference).
Set `AGY_ASK_MODEL=true` to require an explicit model choice before the first
delegation: an elicitation-capable host displays the model form, and other
hosts receive an actionable request to call `set_model`.

Have the host call `agy_status` to inspect the available inventory, ask the user
whether to accept the proposed default or choose a listed variant, then call
`set_model` with that choice. An empty object accepts the proposed default after
the user agrees. An explicit choice supplies the actual listed model ID; do not
invent an effort suffix or assume the host's own model is available in AGY.
`set_model` saves a preference without running a delegated model turn. See
[Model routing](../README.md#model-routing).

## Optional bundled skills

Native Claude Code and Codex plugins load both skills automatically. For standalone
MCP registrations or other coding agents, install the bundled skills with
`antigravity-mcp-install-skills` (or `npx skills add PyModel/antigravity-mcp`):

| Skill                                                                   | Purpose                                           |
| ----------------------------------------------------------------------- | ------------------------------------------------- |
| [`antigravity-mcp`](../skills/antigravity-mcp/SKILL.md)                 | Complete delegation workflow and CLI relay        |
| [`antigravity-mcp-routing`](../skills/antigravity-mcp-routing/SKILL.md) | Companion guidance for choosing a delegation tool |

By default, `antigravity-mcp-install-skills` writes one canonical copy into
`~/.agents/skills/` (or `.agents/skills/` with `--project`) and creates relative
symlinks into every detected agent directory (`Claude Code`, `Cursor`, `Pi`,
`Windsurf`, `GitHub Copilot`, `Cline`, `Roo Code`, `Goose`, `zcode`, and pre-existing
`OpenCode` skill folders). Active native Claude Code or Codex plugins are detected
automatically so skills are not double-loaded.

```bash
# Canonical auto-link across detected coding agents:
npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills --list
npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills

# Or via skills.sh:
npx skills add PyModel/antigravity-mcp

# Target specific agents or an explicit directory:
node scripts/install-skills.mjs --agent claude-code,cursor
node scripts/install-skills.mjs --project
node scripts/install-skills.mjs --dir "$HOME/.agents/skills"
```

Codex and OpenCode natively discover `~/.agents/skills` and project `.agents/skills`,
so the installer avoids creating a redundant `~/.config/opencode/skills` folder unless
one already exists or `--agent opencode` is requested. Keep the complete skill
directory, including supporting scripts. See
[Codex skill locations](https://learn.chatgpt.com/docs/build-skills),
[OpenCode skill discovery](https://opencode.ai/docs/skills/), and the README's
[bundled skills](../README.md#bundled-skills).

If your destination still contains `agy-delegate` or `agy-delegation`, the
installer warns and leaves those copies intact. Preserve any customizations,
verify the new skills, then remove the old copies yourself. `--list` only
previews and does not write. See the
[installed-skill migration](../README.md#installed-skills) for the full sequence.

## npm installation

**Recommended (offline-safe, zero registry latency at boot, requires Node.js 20+):**
install globally with `npm install -g @pymodel/antigravity-mcp`, register
`antigravity-mcp` as the stdio command, and upgrade explicitly with
`antigravity-mcp update --sync-skills` (which verifies npm signatures and Sigstore
SLSA provenance before installing).

**Zero-install (`npx`):** these commands register the canonical npm package (requires
**Node.js 20+**; append `@<version>` to pin an exact release). For Pi, Codex, and
OpenCode, keep the timeout settings from their configuration sections; registration
alone does not add those custom values.

> [!NOTE]
> Never run local `npm i @pymodel/antigravity-mcp` inside an application repository
> (especially pnpm or Yarn monorepos, where npm Arborist can fail pruning `.pnpm`
> symlinks). Always launch via `npx -y @pymodel/antigravity-mcp` or install globally
> with `npm install -g @pymodel/antigravity-mcp`.

```bash
# Pi: user scope by default; add -l for project scope; --exposure direct exposes tools directly.
pi mcp add antigravity --exposure direct -- npx -y @pymodel/antigravity-mcp

# OpenCode: project scope by default; add --global for user scope.
opencode mcp add antigravity -- npx -y @pymodel/antigravity-mcp

# Codex: configure tool_timeout_sec in config.toml after registration.
codex mcp add antigravity -- npx -y @pymodel/antigravity-mcp

# Claude Code: user scope, including the per-server timeout.
claude mcp add-json --scope user antigravity \
  '{"type":"stdio","command":"npx","args":["-y","@pymodel/antigravity-mcp"],"timeout":3660000}'
```

For file-based configuration, replace the local launch command with `npx` and
arguments `-y`, `@pymodel/antigravity-mcp`. OpenCode keeps the executable and
arguments together in its `command` array; the other hosts have separate
`command` and `args` fields. Preserve the host-specific timeout and environment
settings. `antigravity-mcp` is the canonical executable name after installation.

## Sources and verification scope

The guide verifies documented configuration, not an end-to-end delegation run in
every host. No model requests or host registrations were made for this check.
Host versions and administrator policies can affect capability availability.

Baseline client docs were checked on **2026-11-21**; native plugin manifests,
`skills.sh` discovery, and local CLI syntax (`agy 1.5.26`, `claude 2.1.339`,
`codex-cli 0.174.0`, `opencode v2.4.5`, `pi 1.8.0`) were verified on **2026-12-08**:

- Pi: [MCP servers](https://docs.earendil.com/pi/latest/mcp),
  [CLI commands](https://docs.pi.dev/latest/cli), and
  [0.99.0 release notes, September 29, 2026](https://pi.dev/changelog).
- OpenCode (`v2.6.7` and `opencode-native 0.1.0-preview.10`, 2026-12-26, with a simulated model and
  a simulated `agy`): [MCP servers](https://opencode.ai/docs/mcp-servers/),
  [configuration](https://opencode.ai/docs/config/),
  [V1 migration](https://opencode.ai/docs/migrate-v1/), and
  [skills](https://opencode.ai/docs/skills/).
- OpenAI: [Codex MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli),
  [Codex skills](https://learn.chatgpt.com/docs/build-skills), and
  [Building Codex plugins](https://developers.openai.com/codex/plugins/build).
- Anthropic: [Claude Code MCP](https://code.claude.com/docs/en/mcp),
  [Plugins reference](https://code.claude.com/docs/en/plugins-reference), and
  [Plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces).
- Skills CLI: [`vercel-labs/skills`](https://github.com/vercel-labs/skills).
- Google: [Antigravity CLI installation](https://antigravity.google/docs/install?tab=cli).
