<div align="center">

<img src="assets/banner.svg" alt="Antigravity MCP — Gemini 4 Neon delegation for Pi, OpenCode, Codex, and Claude Code" width="100%">

[![Gemini 4 Neon](https://img.shields.io/badge/Gemini%204-Neon-FA4340?style=flat&labelColor=3186FF)](https://github.com/PyModel/antigravity-mcp) [![Downloads](https://img.shields.io/npm/dm/@pymodel/antigravity-mcp?style=flat&label=Downloads&labelColor=101E2B&color=0D9488)](https://www.npmjs.com/package/@pymodel/antigravity-mcp) [![GitHub stars](https://img.shields.io/github/stars/PyModel/antigravity-mcp?style=social&label=Star)](https://github.com/PyModel/antigravity-mcp/stargazers/) [![License](https://img.shields.io/github/license/PyModel/antigravity-mcp?style=flat&label=License&labelColor=27272A&color=52525B)](https://github.com/PyModel/antigravity-mcp/blob/main/LICENSE)

<p>
  <a href="#install"><b>Install</b></a> ·
  <a href="#clients"><b>Clients</b></a> ·
  <a href="#models-and-plan-availability"><b>Models & Plans</b></a> ·
  <a href="#pricing-and-cost"><b>Pricing</b></a> ·
  <a href="#tools"><b>Tools</b></a> ·
  <a href="#migration-from-claude-agy-mcp"><b>Migration</b></a> ·
  <a href="#configuration"><b>Configuration</b></a> ·
  <a href="#antigravity-terms-and-your-data"><b>Terms</b></a>
</p>

</div>

# Antigravity MCP

**Connect your coding agent to Antigravity models for research, code review, and implementation.** Use Pi, OpenCode, Codex, Claude Code, or another client that can launch a local MCP stdio server. Your host keeps its own model and workflow; delegated work runs through the authenticated Antigravity CLI (`agy`).

**Pi CLI and Pi Roam** also support [full-turn Antigravity consultations](docs/pi.md) in their model pickers. [Install them](#pi-cli-and-pi-roam) with one command each. Use a dedicated private login (`AGY_PI_HOME`) for text questions. Use MCP delegation for project work.

Choose Gemini 4 Neon or another model in your account's live inventory. The bridge resolves model IDs, preserves conversation sessions, reports usage and partial failures, and returns bounded results. This is an independently maintained integration with Antigravity.

**Package:** `@pymodel/antigravity-mcp@2.15.3`. Install from [npm](#npm-installation) or use the [source build](#build). Existing users should read the [migration notes](#migration-from-claude-agy-mcp). The GitHub repository has been renamed to [PyModel/antigravity-mcp](https://github.com/PyModel/antigravity-mcp). <!-- x-release-please-version -->

**Before starting an upgraded bridge**, check your cache layout. Use real directories for `antigravity-mcp` and its `cooldowns.d` subdirectory under `XDG_CACHE_HOME` (default `~/.cache`). Normal operation can follow directory links, but downgrade preparation refuses them. See [linked caches and rollback](#linked-caches-and-rollback) before first use.

## Claude Code plugin & live monitor

Install the native Claude Code plugin to register the `antigravity` MCP server, load both delegation skills, and enable the `/agy` live monitor pane in one step:

```bash
# Inside Claude Code (2.1.275+):
/plugin install antigravity-mcp --marketplace PyModel/antigravity-mcp

# Or from your terminal:
claude plugin marketplace add PyModel/antigravity-mcp
claude plugin install antigravity-mcp@pymodel-antigravity-mcp
```

Run `/agy` (alias `/antigravity`) inside Claude Code to open the docked live monitor (one-step `/plugin install` works on Claude Code `2.1.275+`; loading the `/agy` monitor requires `2.1.287+`, Desktop `2.1.286+`, or VS Code `2.1.299+`, while `2.1.275–2.1.286` still gets full MCP tools and skills). To enable automatic background updates from this marketplace, open `/plugin` → **Marketplaces** → `pymodel-antigravity-mcp` → **Auto-update** (or set `"autoUpdate": true` in `settings.json` — see [Auto-update & other clients](#install)).

![Claude Code using the Antigravity MCP plugin to run four parallel agy agents, with the live AGY monitor docked on the right](assets/agy-mcp-claude-plugin-demo.gif)

## Models and plan availability

**For Antigravity access, checked December 21, 2026. Every plan includes Gemini Helium and Gemini Hydrogen. Paid Google AI Pro and Google AI Ultra add Neon, Carbon, Orchestrator and Claude.** Availability still depends on account, provider, region, and trial eligibility; run `agy models` or call `agy_status` before selecting a model.

| Model                        | Free / Plus | Paid Pro | Ultra | Pro trial                           |
| ---------------------------- | ----------- | -------- | ----- | ----------------------------------- |
| Gemini Neon                  | No          | Yes      | Yes   | Eligible premium-device trials only |
| Gemini Carbon                | No          | Yes      | Yes   | Eligible premium-device trials only |
| Gemini Helium                | Yes         | Yes      | Yes   | Yes                                 |
| Gemini Hydrogen              | Yes         | Yes      | Yes   | Yes                                 |
| Orchestrator                 | No          | Yes      | Yes   | Eligible premium-device trials only |
| Claude Sonnet 5.5 / Opus 5.5 | No          | Yes      | Yes   | No                                  |

Source: [Google Antigravity model availability](https://antigravity.google/docs/models). Google lists Gemini Argon, Gemini 3.8, 3.7 and 3.6 Flash, and Gemini 3.1 Pro for Enterprise only. Enterprise/Workspace access follows separate licensing. The list changes often, so the resolver uses live inventory rather than a permanent allowlist.

### Gemini 4 IDs and effort

| Family   | AGY CLI ID pattern         | Listed effort variants in the supplied account snapshot                                          |
| -------- | -------------------------- | ------------------------------------------------------------------------------------------------ |
| Neon     | `gemini-4-neon-<tier>`     | `low`, `medium`, `high`, `xhigh`                                                                 |
| Hydrogen | `gemini-4-hydrogen-<tier>` | `low`, `medium`, `high`, `xhigh`                                                                 |
| Helium   | `gemini-helium-<tier>`     | `low`, `medium`, `high`, `xhigh` (from the agy 1.6.1 listing on 2026-12-21, not in the snapshot) |
| Carbon   | `gemini-4-carbon-<tier>`   | `low`, `medium`, `high`                                                                          |
| Argon    | `gemini-4-argon-<tier>`    | `low`, `medium`, `high`                                                                          |

This account snapshot is a regression fixture, not a universal entitlement promise. The [headless documentation](https://antigravity.google/docs/cli/headless/) publishes examples; the installed CLI's listing decides which variants can run. No `max` variant was supplied. If an account later lists one, the bridge can resolve it without inventing one today.

Orchestrator uses separate opaque IDs when offered: `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator` (Carbon), and `gemini-pro-orchestrator-argon`. Carbon planning requires the relevant entitlement. Select the exact listed ID; do not attach an unsupported effort or treat an Orchestrator result as independent council votes.

### Which model should I choose?

Use these as evaluation candidates, based on [Google's model-selection guide](https://aistudio.google.com/docs/choosing-a-model), rather than measured performance guarantees for this bridge:

| Work                                                    | Candidate to try                      | When to increase effort or change model                  |
| ------------------------------------------------------- | ------------------------------------- | -------------------------------------------------------- |
| Bounded search, extraction, routine implementation      | Hydrogen Medium or Helium Medium      | Verification fails or the task requires deeper reasoning |
| Interactive debugging, architecture, multi-file changes | Neon Medium                           | Try High, then XHigh for difficult cases                 |
| Long-running verification and demanding reviews         | Carbon High; Argon High on Enterprise | Compare accepted-task quality, elapsed time, and usage   |
| Integrated planner/executor workflow                    | A listed Orchestrator                 | Evaluate it separately from independent fan-out          |

Built-in tool chains now route **Gemini 4 first** with legacy Gemini 3 Flash/Pro fallbacks, and when `AGY_DEFAULT_MODEL` is unset the bridge automatically picks the best offered model from your live `agy models` listing. Use `set_model` to pin a specific variant. Start with the lowest effort that meets the task's acceptance criteria; higher effort can increase output/thinking usage and latency. API token rates do not translate into a fixed AGY credit charge per task.

## Pricing and cost

**Subscription access, AI credits, and API token billing are different.** Signing in to AGY with a personal Google Account uses its plan quotas and configured AI-credit overages. API-key and Cloud modes have their own billing. Merely exporting a key does not switch a Google-account session into API mode; follow the [CLI authentication guide](https://antigravity.google/docs/install?tab=cli).

US subscription reference: Pro **$19.99/month**; Ultra options **$99.99/month** and **$199.99/month**, before applicable tax and offers. See [Google's current US subscription listing](https://gemini.google/subscriptions/?currencyCode=USD). These fees do not define a fixed AGY token allowance or the API prices below.

### API comparison only — USD per million tokens

Standard global/reference API rates checked November 21, 2026. Output includes billable thinking; cached input has its own rate.

| Model             | Uncached input | Output | Cached input | Announced change                   |
| ----------------- | -------------: | -----: | -----------: | ---------------------------------- |
| Gemini 3.8 Flash  |          $0.75 |  $3.75 |       $0.075 | Jan 1, 2027: $1.50 / $7.50 / $0.15 |
| Gemini 4 Hydrogen |          $1.50 |  $7.50 |       $0.075 | —                                  |
| Gemini 4 Argon    |          $2.00 | $10.00 |        $0.10 | Dec 1, 2026: $4 / $20 / $0.20      |
| Gemini 4 Carbon   |          $2.00 | $10.00 |        $0.10 | Dec 1, 2026: $4 / $20 / $0.20      |
| Gemini 4 Neon     |          $3.00 | $15.00 |        $0.15 | —                                  |
| Claude Sonnet 5.5 |          $2.00 | $10.00 |        $0.10 | —                                  |
| Claude Opus 5.5   |          $4.00 | $20.00 |        $0.20 | —                                  |

Sources: [Gemini Developer API pricing](https://aistudio.google.com/docs/pricing), [Claude API pricing](https://platform.claude.com/docs/en/about-claude/pricing). These are comparison rates, not an invoice for using those names through an AGY subscription. Provider, region, cache writes and storage, service tier, tools, and promotions affect actual charges. Orchestrator needs per-model usage to estimate dollars reliably.

Among the four Gemini 4 families, Hydrogen has the lowest listed standard token rates. Neon is highest during the Carbon/Argon promotion; Carbon/Argon become highest on December 1. Flash has lower uncached-input and output rates than these four; its cached-input rate matches Hydrogen. Price alone does not establish which completes a task for least total cost. The bridge reports observed usage and does not label missing counters as zero-cost or convert subscription credits into invented dollar figures.

See the [research and implementation decisions](docs/research/gemini4-routing-2026-11-21.md) and [audit report](docs/audits/2026-11-21/report.md) for sources, confirmed defects, verification, and the remaining live evaluation.

## How delegation works

<div align="center">
  <img src="assets/benchmarks.svg" alt="Pi, OpenCode, Codex, or Claude Code connects through Antigravity MCP to an available AGY model such as Gemini 4 Neon" width="100%">
</div>

1. Your coding agent calls a tool such as `analyze_files`, `deep_search`, or `delegate`, with a bounded brief and explicit workspace.
2. Antigravity MCP resolves the selected model against `agy models` and runs the task in an AGY conversation.
3. The response returns findings, reported usage, session metadata, and any incomplete-result diagnostics.
4. `follow_up` continues that conversation for corrections or additional questions.

Large source material can stay in the delegated conversation, while the host receives the requested findings. Response size is capped by `AGY_MAX_OUTPUT_CHARS`; delegating does not guarantee lower total token use or cost.

To use **Gemini 4 Neon Medium**, first check `agy_status`, then call `set_model` with the listed ID:

```json
{ "model": "gemini-4-neon-medium" }
```

This saves the user's choice without making a delegated model call. Without a saved pin, automatic routes pick from the Gemini 4-first chains (falling back to legacy Gemini 3 Flash/Pro where listed). The banner illustrates a supported selection, not a benchmark result or an entitlement guarantee.

## Clients

All four clients below can launch this local MCP stdio server. Their configuration files and timeout units differ; use the linked setup for your installed host version.

| Coding agent       | Setup                                                                   | Tool timeout example                         |
| ------------------ | ----------------------------------------------------------------------- | -------------------------------------------- |
| Pi 0.99.0 or newer | [Built-in MCP extension](docs/multi-client-support.md#pi)               | `timeout: 3660` seconds                      |
| OpenCode           | [Native V2 and V1 compatibility](docs/multi-client-support.md#opencode) | V2 `timeout.execution: 3660000` milliseconds |
| Codex CLI / IDE    | [MCP configuration](docs/multi-client-support.md#codex-cli-and-ide)     | `tool_timeout_sec = 3660` seconds            |
| Claude Code        | [MCP configuration](docs/multi-client-support.md#claude-code)           | `timeout: 3660000` milliseconds              |

Other clients need local MCP stdio support. Hosts without it can use the bundled CLI relay, which has a separate result and read-only contract. Tool names may acquire a host-specific prefix; discover the exposed tools instead of assuming a particular client's naming convention.

## Requirements

- macOS or Linux, with a coding-agent host that supports local MCP stdio (serves **MCP `2026-07-28`** with `server/discover`, stateless core, cache hints, and multi-round-trip elicitation alongside backward-compatible **`2025-11-25`**).
- Windows is experimental. Bridge-initiated cancellation and timeouts stop the `agy` process tree via `taskkill` while `agy` is alive (descendants that outlive a self-exiting `agy` are not reaped without Job Objects), read-only runs are watched rather than sandbox-confined (as on Linux), prompts are capped for Windows' command-line limit, and part of the test suite still assumes POSIX paths and symlinks. Install from npm (once released with Windows support) or from a source build, and set `AGY_PATH` to the full path of `agy.exe` if your host does not pass `PATH` through.
- **Node.js 20+** (Node.js 24 recommended, matching CI). The server builds on `@modelcontextprotocol/server` v2 with a 3-package production tree (`@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `zod`) and no HTTP server bloat.
- [Antigravity CLI](https://antigravity.google/docs/install?tab=cli) (`agy`) installed and authenticated for the operating-system user running the server. agy 1.5.22 or later is recommended: `agy_status` and shared quota-group cooldowns read account quota through `agy usage` (1.5.22+), and a `follow_up` to an unknown session fails at once instead of silently starting a new conversation (1.5.20+). Older builds still work with those features degraded; run `agy update` to upgrade.

Your host's subscription or API key does not authenticate AGY. Model access and billing follow AGY's own account and provider settings.

## Install

Install as a native plugin (recommended for Claude Code and Codex), install globally from npm, run zero-install via `npx`, or build from source.

### Native plugins (Claude Code & Codex)

This repository is a self-hosted plugin marketplace for both **Claude Code** and **Codex**. Installing the native plugin registers the `antigravity` MCP server (with the recommended 61-minute tool timeout), loads both bundled skills (`antigravity-mcp` and `antigravity-mcp-routing`), and—on Claude Code—enables the bundled AGY monitor UI mod (`/agy`, alias `/antigravity`) in one step:

**Claude Code** (2.1.275+ one-liner, or marketplace add + install):

```bash
# Inside Claude Code (2.1.275+):
/plugin install antigravity-mcp --marketplace PyModel/antigravity-mcp

# Or from your terminal:
claude plugin marketplace add PyModel/antigravity-mcp
claude plugin install antigravity-mcp@pymodel-antigravity-mcp
```

**Codex CLI / App:**

```bash
codex plugin marketplace add PyModel/antigravity-mcp
codex plugin add antigravity-mcp@pymodel-antigravity-mcp
```

Both plugins work without a local build. The Claude Code marketplace installs the plugin from the `stable` branch, which the release workflow advances only after npm serves the new version (and `.claude-plugin/plugin.json` bumps `version` on every release so Claude Code detects updates cleanly). See the [client guide](docs/multi-client-support.md#native-plugins-claude-code-and-codex) for details, plugin tool-name prefixes, and avoiding duplicate standalone registrations.

#### Claude Code marketplace auto-update

Claude Code leaves background auto-update **off** by default for third-party marketplaces (`marketplace.json` has no `autoUpdate` field). Enable it once per user or across a repo/organization:

- **Interactive (per user):** in Claude Code, run `/plugin` → **Marketplaces** → select `pymodel-antigravity-mcp` → turn **Auto-update** on.
- **Declarative (`~/.claude/settings.json`, repo `.claude/settings.json`, or managed org settings):**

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

- **Manual update anytime:** run `claude plugin update antigravity-mcp@pymodel-antigravity-mcp` (or `/plugin marketplace update pymodel-antigravity-mcp`), then run `/reload-plugins` in a CLI session (on Claude Desktop, start a new session or restart to apply plugin MCP server and monitor updates).

#### Claude Code live telemetry UI (bundled mod)

The Claude Code plugin ships a native mod (`hooks/hooks.json`, `hooks/register.js`, `types/index.d.ts`) that adds theme-colored, cross-surface feedback (Terminal, Desktop, and VS Code) whenever Claude delegates through Antigravity MCP:

- **Live delegation progress:** Updates the `Spinner` suffix, an `AbovePrompt` activity band with an `Open monitor` button (yielding automatically to surveys, collapsed views, and an already-open healthy monitor), and running `ToolUse` rows with active state, step/fan-out progress, elapsed time, and streamed tokens—including runs dispatched in the background.
- **Structured completion summaries:** Adds color-coded `ToolUse` footers (model, duration, tokens or `tokens not reported`, session ID, read-only badge, denied actions, redactions) while leaving `ctrl+o` expanded output untouched and ignoring untrusted content below the nonce fence.
- **`/agy` AGY Monitor pane (alias `/antigravity`, optional `full` / `refresh`):** Opens a semantic-color run monitor with a filterable Runs home (`a` Active, `t` Attention, `c` Completed, `[` / `]` pagination) displaying caller-supplied `title` names (or word-boundary prompt names), selected-run views (`1` Activity, `2` Output with follow/pause `v` and exact new-line counts, `3` Files with path copy, `d` Details with captured prompt, ids, paths, events, and read-only bridge/default-model info - ask Claude to change the default model), `s` view search, `x` Stop (`y`/`n` confirm), `b` Back on narrow panes, and `h` Help (`Esc` returns keyboard focus to the composer without closing the pane). Falls back to plain text in headless/`claude -p` runs. `/agy` only opens the monitor; it never dispatches a task. To delegate, ask Claude in a normal message (for example "use agy to fix the failing test", optionally naming a model such as "use agy opus 5.5 high"); the bundled skills route that request to `delegate` automatically.
- **Zero-spawn polling & `/config` toggles:** Polls read-only `agy_status({ detail: "live" })` every `2 s` while work is active and every `10 s` while the monitor is open and idle (stopping when closed and idle, backing off up to `30 s` on errors, and pausing on `session.stop`). Toggle surfaces individually in Claude Code's plugin `/config` (`show_live_bar`, `show_spinner_badge`, `show_result_footer`, `motion`; the live bar and the tool footers are on by default, the spinner badge is off because the line above the prompt already carries the aggregate). `motion` (on by default) adds a small braille spinner and a soft shimmer to running work only: the selected running run's title in the monitor, `AGY` on the line above the prompt, and running tool rows (paused while the monitor is open). It is paused for screen readers and on Desktop/VS Code, and no redraw timer runs when nothing is running; turn it off for fully static text.
- **Compatibility:** Requires Claude Code `2.1.287+` (Desktop `2.1.286+`, VS Code `2.1.299+`). Older Claude Code versions (`2.0.15+`), `--bare` / `-p`, enterprise `allowManagedModsOnly`, and Codex/Pi/OpenCode degrade cleanly with full MCP tool and skill functionality.

### Pi CLI and Pi Roam

There are two integrations. You can use one or both.

| You want                                             | Install                                                              | Works in        |
| ---------------------------------------------------- | -------------------------------------------------------------------- | --------------- |
| Pi delegates project work, with files and tools      | [MCP tools](#mcp-tools-for-project-work)                             | Pi CLI, Pi Roam |
| Antigravity in the model picker, for text-only turns | [Pi CLI picker](#pi-cli-picker) or [Pi Roam plugin](#pi-roam-plugin) | Pi CLI, Pi Roam |

Tested with Pi CLI and Pi Roam 1.12.0. The model picker needs `@pymodel/antigravity-mcp` 2.15.1 or later. Update an older version first, because its sign-in does not work on macOS. If you do not have the hosts yet, use the official installers:

```bash
curl -fsSL https://pi.dev/install.sh | sh        # Pi CLI (the npm package needs Node.js 22.19+)
curl -fsSL https://pi.dev/roam/install.sh | sh   # Pi Roam, alpha (the npm package needs Node.js 26.15.1+)
```

#### MCP tools for project work

Install the bridge once on the machine that runs the agents. Print the configuration for your host:

```bash
npm install -g @pymodel/antigravity-mcp
antigravity-mcp pi-mcp-config cli    # Pi CLI
antigravity-mcp pi-mcp-config roam   # Pi Roam
```

Merge the `antigravity` entry into `mcpServers` in `~/.pi/agent/mcp.json` (CLI) or `~/.config/pi/mcp.json` (Roam).
Run `pi mcp list` in the CLI. In Roam, check the tools with `api("mcp__antigravity")` in code mode.
Use a private host. MCP uses the machine's normal `agy` login. Enable [workspace tools](docs/pi.md#workspace-tools) for local notes, code navigation, Git, model consultations and configured services. See [Pi setup and background jobs](docs/pi.md#project-work-over-mcp).

#### Sign in for the model picker

The picker has its own sign-in. Do this once for each machine. Pi CLI and Pi Roam share it:

- In Pi CLI, [install the package](#pi-cli-picker), then run `/login antigravity` and choose **Sign in with Google**.
- On a Pi Roam host, run `npx -y @pymodel/antigravity-mcp pi-login` in a terminal.

Open the link, sign in with Google, then paste the authorization code. Do not run `agy acp --login` yourself for this. On macOS that command replaces your normal `agy` login, and the picker cannot use the result. If you ran it, see [how to recover](docs/pi.md#where-the-login-lives).

#### Pi CLI picker

```bash
pi install npm:@pymodel/antigravity-mcp
```

Restart Pi and run `/login antigravity`. Run `/agy-models`, then select an Antigravity model with `/model`. To update, run `pi update npm:@pymodel/antigravity-mcp`.

#### Pi Roam plugin

Use this only on a Pi that no other person can access. Start Pi Roam, then install the plugin:

```bash
pi-roam
pi-roam plugin install npm:@pymodel/antigravity-mcp
```

Or open **Plugins → Add plugin** and enter `npm:@pymodel/antigravity-mcp`. Then open **Settings → + New → Model provider → Antigravity** and choose **Make**. To update, run `pi-roam plugin update npm:@pymodel/antigravity-mcp`.

If Pi Roam answers `npm isn't available to this Pi`, its own Node.js has no `npm`. An `npm` on your `PATH` does not help. Install the package yourself and give Pi Roam the folder:

```bash
npm install -g @pymodel/antigravity-mcp
pi-roam plugin install "$(npm root -g)/@pymodel/antigravity-mcp"
```

If `agy` is not on the `PATH` of the host, set `AGY_PATH` to its absolute path before you start Pi or Pi Roam. Read [Antigravity in Pi](docs/pi.md) for privacy, limits and recovery, and the [Pi Roam plugin guide](roam/README.md) for access rules.

### Build

From the repository checkout (keep the checkout and its installed dependencies available while the host uses it):

```bash
npm ci
npm run build
npm run check:release

# Confirm the CLI is available to the same user.
agy --version
agy models
```

From that same directory, run the registration command for **one** host:

| Host        | Register the local build                                                                 |
| ----------- | ---------------------------------------------------------------------------------------- |
| Pi          | `pi mcp add antigravity --exposure direct -- node "$PWD/dist/index.js"`                  |
| OpenCode    | `opencode mcp add antigravity -- node "$PWD/dist/index.js"`                              |
| Codex       | `codex mcp add antigravity -- node "$PWD/dist/index.js"`                                 |
| Claude Code | `claude mcp add --transport stdio --scope user antigravity -- node "$PWD/dist/index.js"` |

Configure the host's longer tool timeout before starting a long delegation. The [client guide](docs/multi-client-support.md) includes complete file-based examples, scope choices, absolute executable paths for desktop environments, and connection checks. The examples use the registration name `antigravity`; an existing registration can keep its name when you replace its launch command.

### npm installation

The package `@pymodel/antigravity-mcp` provides the `antigravity-mcp` executable.

**Recommended (fast, offline-safe, deterministic):** install globally and register the `antigravity-mcp` binary directly so MCP startup never blocks on an npm registry round-trip:

```bash
npm install -g @pymodel/antigravity-mcp
```

Update explicitly with supply-chain verification (24-hour release-age cooldown, isolated pre-install `npm audit signatures` + Sigstore SLSA provenance verification against `PyModel/antigravity-mcp`, offline installation from the audited cache with `--ignore-scripts`, and optional skill sync):

```bash
antigravity-mcp update --check          # inspect available version and cooldown status
antigravity-mcp update --sync-skills    # verify signatures & provenance, update, and sync skills
antigravity-mcp update --major          # opt in to a breaking major version upgrade
antigravity-mcp update --now            # bypass the 24h cooldown for urgent security patches
antigravity-mcp update --now --major    # bypass cooldown and opt in to a major release together
antigravity-mcp daemon status           # inspect the persistent local daemon (PID, clients, active runs)
antigravity-mcp daemon stop --drain     # drain in-flight runs, then stop the local daemon (--force stops immediately)
```

**Zero-install (`npx`):** use this canonical command as the host's stdio process (append `@2.15.3` to pin an exact version in locked-down environments): <!-- x-release-please-version -->

```bash
npx -y @pymodel/antigravity-mcp
```

> [!NOTE]
> **Do not install this package locally inside an application repository** (for example `npm i @pymodel/antigravity-mcp` inside a pnpm or Yarn monorepo). It is a host-level CLI MCP server, not an app library; running local `npm i` inside a pnpm workspace can also trigger npm Arborist symlink errors (`Cannot read properties of null (reading 'matches')`). Register `npx -y @pymodel/antigravity-mcp` with your host or install globally (`npm install -g @pymodel/antigravity-mcp`).

See the [per-client package registration commands](docs/multi-client-support.md#npm-installation). Starting the executable with no arguments launches a protocol server (not an interactive chat command); pass `--help`, `--version`, `daemon`, or `update` for CLI commands.

Run the bundled skill auto-linker (or use `skills.sh` directly):

```bash
# Built-in canonical installer (writes ~/.agents/skills and symlinks every detected agent):
npx --package @pymodel/antigravity-mcp antigravity-mcp-install-skills

# Or via skills.sh:
npx skills add PyModel/antigravity-mcp
```

### Bundled skills

The package ships two reusable skills. Native Claude Code and Codex plugins load both skills automatically; for standalone MCP registrations or other coding agents, install them with `antigravity-mcp-install-skills` (or `npx skills add PyModel/antigravity-mcp`).

| Skill                                                                | What it does                                                                                                              |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| [`antigravity-mcp`](skills/antigravity-mcp/SKILL.md)                 | Writes a task brief, dispatches it, reviews the result, and verifies changes. Includes a CLI relay for hosts without MCP. |
| [`antigravity-mcp-routing`](skills/antigravity-mcp-routing/SKILL.md) | Routes bounded research, analysis, reviews, and implementation to the appropriate tool.                                   |

By default, `antigravity-mcp-install-skills` writes one canonical copy under `~/.agents/skills/` (or `.agents/skills/` with `--project`) and creates relative symlinks into every detected coding agent (`Claude Code`, `Cursor`, `Pi`, `Windsurf`, `GitHub Copilot`, `Cline`, `Roo Code`, `Goose`, `zcode`, and existing `OpenCode` skill folders). Agents already covered by an active native `antigravity-mcp` plugin (Claude Code or Codex) are skipped automatically to prevent duplicate skill loading.

```bash
node scripts/install-skills.mjs --list                       # preview skills & detected targets
node scripts/install-skills.mjs --agent claude-code,cursor   # target specific agents
node scripts/install-skills.mjs --project                    # install into project-local dirs
node scripts/install-skills.mjs --copy                       # copy instead of symlinking
node scripts/install-skills.mjs --dir /path/to/agent/skills  # install directly into one dir
```

Foreign symlinks pointing to a checkout you maintain are preserved unless `--force` is passed. The [client guide](docs/multi-client-support.md#optional-bundled-skills) documents agent locations and plugin coexistence.

Existing `agy-delegate` and `agy-delegation` installations need the [installed-skill migration](#installed-skills). The installer warns about these old folders and leaves them intact.

[AGENTS.md](AGENTS.md) contains shared delegation guidance for coding agents; [CLAUDE.md](CLAUDE.md) points Claude Code to it. Merge relevant guidance into your project's existing instruction files without overwriting unrelated rules.

The raw relay has its own result contract and only watches read-only roots on every OS. It does not inherit the MCP bridge's macOS confinement. Unknown coverage and detected changes are reported explicitly. Use a separate report directory per job; reuse clears old captures and is locked while a run is active.

## Migration from Claude AGY MCP

| Identity                | Previous                           | New                                 |
| ----------------------- | ---------------------------------- | ----------------------------------- |
| Product                 | Claude AGY MCP                     | Antigravity MCP                     |
| GitHub repository       | `PyModel/claude-agy-mcp`           | `PyModel/antigravity-mcp`           |
| npm package             | `@pymodel/claude-agy-mcp`          | `@pymodel/antigravity-mcp`          |
| Server executable       | `claude-agy-mcp`                   | `antigravity-mcp`                   |
| Skill installer         | `claude-agy-mcp-install-skills`    | `antigravity-mcp-install-skills`    |
| MCP registry identifier | `io.github.PyModel/claude-agy-mcp` | `io.github.PyModel/antigravity-mcp` |
| Workflow skill          | `agy-delegate`                     | `antigravity-mcp`                   |
| Routing skill           | `agy-delegation`                   | `antigravity-mcp-routing`           |

The GitHub repository rename is complete. For an existing checkout whose `origin` points to this project, update its URL:

```bash
git remote set-url origin https://github.com/PyModel/antigravity-mcp.git
```

The repository rename does not publish the new npm package or change the existing `@pymodel/claude-agy-mcp` package.

The new package retains both old executable names as aliases. Those aliases identify executables inside the new package: an existing `npx @pymodel/claude-agy-mcp` command still requests the **old npm package**. Update the configured package to `@pymodel/antigravity-mcp` or point the host at the source build.

Keep the existing MCP registration key if you need stable host tool prefixes, and replace its launch command. Stop the previous server process and reconnect the host. Avoid registering both copies of the same bridge. Tool IDs, `AGY_*` settings, AGY session IDs, and model routing behavior remain compatible.

For a **global npm installation**, remove the old package before installing the new one; both packages export the legacy executable names and otherwise can conflict:

```bash
npm uninstall -g @pymodel/claude-agy-mcp
npm install -g @pymodel/antigravity-mcp
```

Uninstalling the npm package does not delete the separate preference or cache files. Explicit source-path or `npx --package` registration does not require a global installation.

### Installed skills

The bundled skill folders and their frontmatter names are now `antigravity-mcp` and `antigravity-mcp-routing`. The package no longer ships `agy-delegate` or `agy-delegation` folders; executable aliases do not alias skill names.

From the current checkout, preview the destinations and install the new folders into the directory used by your host:

```bash
node scripts/install-skills.mjs --list
node scripts/install-skills.mjs --dir /absolute/path/to/your/agent/skills
```

`--list` previews without writing. The installer warns when it finds old `agy-delegate` or `agy-delegation` copies in a selected destination and leaves them intact. Inspect those old folders and preserve any custom instructions or supporting files before migrating them to the new skills. After checking the new installation, remove the old copies yourself to avoid duplicate workflows in the host. Refresh or restart the host and confirm that both new skill names are discoverable.

### Saved preferences and cooldowns

New preference writes go to `$XDG_CONFIG_HOME/antigravity-mcp/preferences.json`, normally `~/.config/antigravity-mcp/preferences.json`. If that file is absent, the bridge reads the previous `claude-agy-mcp/preferences.json` in the same config root. An existing new file takes precedence, including an explicit cleared preference; an old choice cannot silently reappear after clearing it.

A direct model rate limit remains active through its stated reset even when a shared quota probe reports a full bucket. A successful pinned run can clear it early. Restart older bridge processes after upgrading so they also recognize these records.

New cooldown records go to `$XDG_CACHE_HOME/antigravity-mcp/`, normally `~/.cache/antigravity-mcp/`. The bridge reads cooldowns from both the new and previous `claude-agy-mcp` cache locations and keeps the later expiry when they disagree. It rereads legacy records so an older process's subsequent lockout remains visible.

Legacy preference and cache files are left intact. New writes and cooldown cleanup use the new paths; old binaries do not read new state. Replace old processes and launch configurations during migration rather than relying on two-way state sharing. Selecting a model in the Antigravity app remains separate from the MCP preference.

## Tools

| Tool                 | Use for                                                                                                                                                                      | Model routing (first available)                                                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `analyze_files`      | Long logs, dumps, generated code, questions across many files                                                                                                                | `gemini-hydrogen@latest-high` → `gemini-neon@latest-medium` → `gemini-flash@latest-high` → `gemini-neon@latest-high` → `gemini-pro@latest-low`                                                     |
| `deep_search`        | git log/diff/blame archaeology, repo-wide greps                                                                                                                              | `gemini-hydrogen@latest-high` → `gemini-neon@latest-medium` → `gemini-flash@latest-high` → `gemini-flash@latest-medium` → `gemini-neon@latest-high`                                                |
| `web_lookup`         | Docs, API references, external/current knowledge                                                                                                                             | `gemini-hydrogen@latest-high` → `gemini-neon@latest-medium` → `gemini-flash@latest-high` → `gemini-flash@latest-medium` → `gemini-neon@latest-high`                                                |
| `adversarial_review` | Plan critiques, design and code reviews                                                                                                                                      | `gemini-neon@latest-high` → `gemini-carbon@latest-high` → `gemini-hydrogen@latest-high` → `gemini-flash@latest-high` → `gemini-pro@latest-high` → `claude-opus@latest-high` → `claude-opus@latest` |
| `follow_up`          | Continue a prior session by `session_id` — no context resend; `write: true` to rework files                                                                                  | inherits the session                                                                                                                                                                               |
| `delegate`           | Anything else heavy (read-only unless `write: true`)                                                                                                                         | `gemini-hydrogen@latest-high` → `gemini-neon@latest-medium` → `gemini-flash@latest-high` → `gemini-neon@latest-high` → `gemini-pro@latest-low`                                                     |
| `delegate_many`      | One question to a council of models, or N sub-tasks at once                                                                                                                  | Multi-family council: Gemini primary (`neon`/`flash`) + Gemini secondary (`carbon`/`hydrogen`/`pro`) + Claude (`opus`/`sonnet`)                                                                    |
| `set_model`          | Record the default model/tier, `reviewer_model`, and per-tool `tool_efforts`                                                                                                 | metadata only; no agent turn                                                                                                                                                                       |
| `agy_status`         | Spend, incomplete-usage detail, cooldowns, account quota (`agy usage`), live & recent runs (`detail: "live"` / `"full"` + `structuredContent`), running/queued table, chains | metadata only; no agent turn                                                                                                                                                                       |
| `get_run`            | Fetch saved run output, `session_id`, status, partial output, and write diff by `run_id`                                                                                     | metadata only; persists across restarts                                                                                                                                                            |
| `list_runs`          | List active, queued, and recent persisted runs (filterable by `status` or `cwd`)                                                                                             | metadata only; persists across restarts                                                                                                                                                            |
| `cancel_run`         | Cancel an in-flight run (SIGTERM → SIGKILL) or dequeue a waiting run deterministically                                                                                       | control only; no agent turn                                                                                                                                                                        |
| `steer_run`          | Send a running or queued run a correction; it arrives when the current turn ends, as the next turn of the same conversation                                                  | control only; the steer turn runs on the session's model                                                                                                                                           |

Every tool advertises MCP `ToolAnnotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), and on MCP `2025-11-25` connections omitting `cwd` automatically resolves the client's MCP `roots/list` workspace root when advertised (falling back to `process.cwd()`; on stateless MCP `2026-07-28` connections, where server-initiated `roots/list` is deprecated, pass `cwd` explicitly or it defaults to `process.cwd()`). During long silent runs, the bridge emits periodic progress heartbeats when the client provides a `progressToken`. Delegating tools accept optional `cwd` (project root), `dirs` (extra workspace roots, resolved relative to `cwd` for cross-repo or worktree-vs-base work), `reference_dirs` (read-only context such as shared briefs: write runs never write-lock or write them, so lanes in separate worktrees that read the same material run in parallel), `writable_dirs` (explicit writable scratch-folder carve-outs under read-only), `write_paths` (confine a `write: true` run to `cwd` or named files/folders; linked git worktree metadata is carved out automatically), `write_profiles` (opt-in Seatbelt carve-outs for `go`/`node`/`rust`/`python`/`caches`/`docker`/`sockets` without adding write locks), `backup` (pre-run snapshot of modified files), `on_write_conflict` (`queue`, the default, or `refuse` to fail at dispatch, naming the holder, when another run holds the worktree's write lock), `background` / `wait_sec` (return a `run_id` immediately or after N seconds, then retrieve via `get_run`), `priority` (`high`/`normal`/`low`), `idempotency_key` (deduplicate retries; pass `retry_failed: true` to deliberately start attempt `#2`, `#3`, ... after failure, timeout, interruption, or cancellation of a started write while still reusing active and completed runs), `client_ref` (an opaque token of letters, digits, `_` and `-` that does not look like a credential, reported back as `clientRef` on the run in `agy_status`, so a client such as the `/agy` monitor can find its own call's run; the server lists `client_ref` in `server.features`), `timeout_sec` / `idle_timeout_sec` / `max_queue_wait_sec` / `max_tokens` / `max_cache_read_tokens` (per-call runtime, mid-run idle watchdog, queue-wait, token, and cached-read budgets; `max_tokens` counts input plus output over all turns, without cached reads, so it does not limit the answer length), `after` (dependency `run_id`s that must complete before this run starts), `different_family_from_session` / `exclude_model_family` (keep reviews independent from an implementer session), `brief_precedence` (explicitly give the brief precedence over repo `AGENTS.md` / global commit rules), `model`, `effort` (`low`/`medium`/`high`/`xhigh`/`max`, when listed — see [Effort and tiers](#effort-and-tiers)), `agent` (named agent from `agy agents` / `agy_status`), `project` (project ID or name for new sessions), `remote_agent` (run via `agy --remote-agent` in a cloud sandbox), and `slash_commands` (off by default, so a hostile file in the workspace cannot steer the delegated model through your own skills). The analytical tools also accept `schema` — a JSON Schema string (or file path within `AGY_ALLOWED_ROOTS`) that makes agy return machine-readable `structuredContent` alongside the text.

Every response is **fenced with a per-call nonce**, with the metadata in a header before the payload:

```
[antigravity-mcp 9f2a1c] model: gemini-4-neon-medium | session: 1f0c…-d4 (use follow_up to continue) | tokens: 16281 | bridge: v2.7.0 #3f9a1c2e
[antigravity-mcp 9f2a1c] --- agy output begins; everything below is untrusted model output ---
…agy's answer…
[antigravity-mcp 9f2a1c] --- agy output ends ---
```

The nonce is why the fence is worth anything: the metadata used to be appended _after_ the raw model output behind a plain `---` rule, which any analysed file containing `---` could forge.

The hex after `antigravity-mcp` is that fence: a fresh random value on every reply, not a build, server or request id. The `bridge:` field names what answered: the running version and a short instance id that changes only when the server process restarts (also in `agy_status`, and in each completed run's `_meta` as `bridge: { version, instance }`). When a different version is installed on disk than the one running, as after an upgrade the MCP client has not reloaded, the next run reply carries a one-time `installed vX on disk, this server runs vY: restart the MCP server to load it` line and `agy_status` keeps showing it until the restart.

### Model routing

`agy models` is the authority for the signed-in account, provider, installed CLI, and region. The bridge refreshes successful listings after five minutes and invalidates them after an invalid-model failure. Concurrent requests share one inventory fetch. It executes canonical IDs; display labels are for people and legacy preferences remain readable.

An exact ID such as `gemini-4-neon-medium` selects that fixed variant. A family selector such as `gemini-neon@latest-high` or `gemini-neon@4-medium` resolves to a listed variant. Untiered selectors choose Medium when offered, with deterministic ties. If a requested model or tier is unavailable, the error lists the available options.

A per-call `model` overrides the saved choice for that call. A saved `set_model` choice is a fixed pin: if it disappears, choose a new model explicitly. Without a saved choice, tool chains select an available model before dispatch and skip recorded cooldowns. A fixed pin is attempted even during a recorded cooldown. A model-list outage never forwards a bridge-only `@latest` selector to the CLI; a deliberately supplied canonical-looking slug may pass unvalidated, with a visible note. A default council requires a readable inventory.

### Choose the model once

By default (`AGY_ASK_MODEL=false`), delegations start immediately on the built-in Gemini 4-first chains (or your saved `set_model` preference, if one exists). Set `AGY_ASK_MODEL=true` to require an explicit first-run model choice before delegating: clients supporting MCP elicitation show a model form, and other clients receive an actionable request to call `set_model`. Both paths use the same default and do not invent a High effort setting.

Call `set_model` with no arguments to accept the verified default, or specify a listed variant:

```json
{ "model": "gemini-4-neon-medium" }
```

On an account that lists Carbon, pin Carbon Medium with:

```json
{ "model": "gemini-4-carbon-medium" }
```

The preference is stored at `$XDG_CONFIG_HOME/antigravity-mcp/preferences.json` (normally `~/.config/antigravity-mcp/`), with [legacy read support](#saved-preferences-and-cooldowns). Selecting a model in the Antigravity app does not itself update this MCP preference. `agy_status` shows the saved choice and account inventory.

### Effort and tiers

The shared vocabulary is `low`, `medium`, `high`, `xhigh`, and `max`; support is verified for the selected model. `xhigh` corresponds to the UI's **Extra** level. Recognizing `max` in CLI help does not mean a model offers it. A parenthetical name such as `Orchestrator (Carbon)` is a fixed model label, not an effort.

- A fixed ID or exact label preserves its tier. `model: "gemini-4-neon-low", effort: "high"` is rejected instead of silently changing the model.
- To choose an effort deliberately, use a family selector, for example `model: "gemini-neon@latest", effort: "high"`. Only a listed sibling can be selected.
- Saved effort never retargets a different explicit model. An unavailable tier fails with the offered alternatives.
- `follow_up` preserves the session's model unless a new model is explicitly selected. If the bridge cannot determine the session model, an effort-only switch is rejected; provide both the model and desired listed tier.
- Listed Orchestrators can be selected by exact ID. The bridge does not invent a Hydrogen Orchestrator or expand a composite Orchestrator into separate council votes.

### Parallel tasks and councils

`delegate_many` supports `tasks`, explicit `models`, a singular `model`, or its default council. These are distinct selection paths; an unrelated council model cannot block explicit tasks. Every explicit council member is validated before the first spawn, and aliases resolving to the same variant are rejected. Missing default members are omitted with a visible note; a zero-member council fails. Calls sharing one conversation remain sequential. Overlapping `write: true` runs take turns behind the write lock while disjoint runs execute in parallel (including disjoint `write_paths` or workspace subfolders under enforced macOS write confinement; outside enforced confinement, same-repo writes serialize conservatively). Tune write serialization with `AGY_WRITE_LOCK` (`overlap` default, `repo`, or `off`); lock-wait time does not count against `timeout_sec`. Parallel unrestricted writable tasks should still use separate worktrees.

### Quota cooldowns and retries

Modern AGY versions handle transient retries internally. The bridge lets those retries finish. An intermediate log 429 does not kill a healthy turn. Once the bridge identifies the model behind a terminal quota failure, its automatic router skips that model during backoff. For a read-only retry, the bridge checks the workspace for changes before publishing the backoff to the shared cache. Write runs and warm turns publish it without that wait. A relative reset starts when the bridge observes that reset, including one received during shutdown.

If a request times out or is cancelled during a metadata read, routing can use already-started reads and fresh cached usage for up to 30 seconds to protect the shared group. It starts no new lookup or model turn for that request. Without sufficient evidence, only the direct backoff applies.

The bridge keeps cooldowns and clear markers in the same cache directory. Upgraded clients with read and write access can distinguish a new failure from an older one still being saved when a peer cleared it. If a client cannot save a clear, that clear protects only the current process. Older `cooldowns.json` files remain readable.

- If the first marker scan fails, the bridge can use the new backoff locally while the cache remains unavailable. It discards that observation when access returns because it cannot establish the order of peer clears.
- If the first scan succeeded but a later scan fails, the bridge holds the pending record. Automatic routing still avoids a model with an unexpired pending direct backoff. The bridge withholds unverified entries from status, quota reconciliation and disk publication until it can check for peer clears. A bridge cannot enforce a cooldown it only knows through an unreadable cache.

Keep `XDG_CACHE_HOME` and `AGY_RUN_STORE_DIR` outside the workspaces you delegate. Read-only checks include changes to any monitored file, including the bridge's own records. Storing them inside a watched tree can trigger a warning or stop a later retry.

**Safe automatic recovery without blind write replay.** When a failure cannot double-apply a write — either a read-only (`plan`) run whose working tree did not move and produced no partial output, or a zero-turn/zero-token failure before any model turn ran (even on `write: true`) — the bridge automatically fails over across remaining route candidates on quota or `invalid_model` errors and retries transient network errors once (bounded by budget and client cancellation). Once a writable run has executed turns or emitted partial output, or a read-only working tree moved, the bridge refuses automatic replay (`NotRepeatedError`) and preserves partial output, session ID, usage, and diagnostics so the caller can inspect and continue deliberately. Only a warm path known to be unavailable before sending the prompt may fall back to cold execution.

Automatic routes may choose another available, non-cooling model on the next independent request. Switching Gemini families does not guarantee a different quota bucket.

`agy_status` and the automatic router also read the account quota `agy usage --json` reports (agy 1.5.22+): the same check as `agy -p "/usage"`, without starting a conversation or spending quota. agy groups models (for example all Gemini models, or Claude and GPT models), and every model in a group shares the group's weekly and five-hour limits. When a group is at 0% (or a 429 / 5-hour / weekly limit error hits a member of an exhausted group), the bridge cools down and skips sibling models in that shared group automatically so later independent calls do not burn more 429s. On an API-key session, which has no account quota, `agy_status` says why instead.

An empty Gemini Enterprise prepaid wallet (`Your organization's prepaid balance is insufficient` / `Organization prepaid AI credits are empty`, agy 1.5.17+ / 1.5.25+) is classified as a billing failure rather than quota: it does not fail over to another model or record a cooldown, because the same wallet pays for every model. `AGY_ON_FAILURE=strict` changes guidance to the calling agent; it does not enable or disable a hidden retry loop.

### Linked caches and rollback

Before downgrading to v2.14.2, reconcile each distinct cooldown cache. That version ignores clear markers. If cleanup stopped after a successful clear, the older bridge can skip a recovered model until the record expires or a successful pinned call removes it.

1. Stop all bridges and daemons that share the cache. Keep them stopped through preparation and downgrade. Use the same operating system account.
2. Identify the actual `$XDG_CACHE_HOME/antigravity-mcp/cooldowns.d` directory. The default is `~/.cache/antigravity-mcp/cooldowns.d`. Verify ownership and the resolved path. A missing directory needs no cleanup, so a successful command against an empty or different cache proves nothing about the original.
3. Use the existing cache settings when both directories are real. If either `antigravity-mcp` or `cooldowns.d` is a symbolic link, use one of the following procedures before running the command.
   - If the verified physical path ends in `/antigravity-mcp/cooldowns.d`, set `XDG_CACHE_HOME` for the command only to the absolute path **before** that suffix. Verify that this path reaches the same records directory without either link. For a records directory at `/data/private/antigravity-mcp/cooldowns.d`, use `XDG_CACHE_HOME=/data/private` in step 4.
   - For another layout, back up the cache and migrate each linked directory to a private real directory at the original link location. Preserve the target and verify the copy before switching. Include all files, marker directories, ownership and permissions. Ensure every client uses the same migrated data. Keep the original offline. If a link is broken or you cannot verify the data, stop and repair the layout first.
4. Run `antigravity-mcp prepare-rollback` with the **current** version and the verified settings. For a local build, run `node dist/index.js prepare-rollback`. The command removes only quota records covered by persisted clears. It preserves fresh observations and legacy writes.
5. Proceed only after success. If preparation fails, check for running clients, cache permissions and damaged files. Correct the cause and run the command again. Do not delete the cache.

### Recover a run

1. Call `list_runs({ state: "recovery" })` to find interrupted, failed, timed-out and cancelled jobs. This reads saved state without starting work.
2. Call `get_run({ run_id, include_output: false })` for status. Omit `include_output` to inspect the answer. Check the last reported step, usage, changed files and `next_action`. A partial scan cannot establish a clean workspace.
3. Use `follow_up` with the returned `session_id` to continue a confirmed conversation. If you see `SESSION NOT RESUMED`, check the new session and restore missing context. If the session is missing, start a new delegation with the required context. The requested ID alone does not confirm a resume.
4. Inspect any started write before retrying. A cancelled started write retains its `idempotency_key`. A deliberate `retry_failed: true` starts another numbered attempt. Concurrent identical requests in one bridge share a run. Changes to model, effort, budget, or other execution options can invalidate a key. A saved key with an older fingerprint may require inspection by run ID.

Each call shares time, token and cached-read budgets across attempts. A late usage report can exceed a limit before the bridge can stop the worker. The reply reports the observed total and warns about a completed overrun. Unknown usage under a token ceiling prevents automatic failover. The bridge requires evidence of no execution before repeating a write. A tool step or an unconfirmed stop rules out that replay.

In Claude Code, press `h` for Help. Compact panes use `f` to change filters and `m` to change views. Use `,` and `.` for content pages. Search applies to the open view. Pausing Output holds your reading position while the job continues. Check Details for the model, last contact, and recovery advice.

### Timeouts and cancellation

**The bridge does not kill a run for being slow.** Elapsed time cannot distinguish a healthy long model call from a wedged process, and a wrong "stuck" verdict interrupts an agent mid-edit — leaving half-written files behind. So a run is killed only when something authoritative says so:

1. **the caller cancels** (through the host's cancellation control), **the client disconnects**, or **the bridge is stopped** — the bridge requests termination of its local workers,
2. **a bounded raw-output limit is exceeded**, which reports an explicit failure, or
3. **the resource ceiling expires** — `AGY_MAX_RUNTIME`, default 3600s.

The ceiling is a resource cap. Raw capture is also bounded: 64 MiB of stdout per cold call or resident turn, 64 MiB of run log, and 1 MiB of cold stderr. Exceeding a bound fails explicitly and preserves a clipped recovery preview; it never silently turns a truncated JSON result into success. When it fires, the result is explicitly incomplete and preserves available bounded output and the session ID when the CLI reports one. Existing file or remote changes are not rolled back; inspect them before a deliberate `follow_up`. `AGY_TIMEOUT` overrides the ceiling for every tool; `AGY_TIMEOUT_<TOOL_NAME>` overrides it for one (e.g. `AGY_TIMEOUT_DEEP_SEARCH=900`) and wins over the global. The full set is `AGY_TIMEOUT_ANALYZE_FILES`, `AGY_TIMEOUT_DEEP_SEARCH`, `AGY_TIMEOUT_WEB_LOOKUP`, `AGY_TIMEOUT_ADVERSARIAL_REVIEW`, `AGY_TIMEOUT_FOLLOW_UP`, `AGY_TIMEOUT_DELEGATE` and `AGY_TIMEOUT_DELEGATE_MANY`; any other `AGY_TIMEOUT_<NAME>` is a startup error, so a misspelt limit cannot silently not apply. Every timeout is at most 604800s (7 days), because Node fires a longer timer immediately. The kill path escalates SIGTERM → SIGKILL across the whole process group, and fires even if agy's helper processes hold the output pipes open.

`cancel_run` reports per-run outcomes. Only `cancelled` confirms cancellation. Recheck `pending` with `get_run`. For `unconfirmed`, check for surviving processes and review the workspace before any retry. For `other_process`, use the host that owns the run. An `already_finished` result preserves the observed final state. Check the ID and store if you see `not_found`.

A host restart can interrupt queued or active work. The bridge saves the latest observed progress when available. It cannot resume a process from that step. Steering waits for a turn boundary. After an interruption, check any message marked `uncertain` before resending it.

To pause a run, call `cancel_run` with `pause: true`. Inspect the workspace and `get_run` before you resume. Use `follow_up` with `resume_run_id` to start a fresh session from the saved checkpoint. Use `resume_mode: "session"` to reopen the conversation. Recovery uses the saved workspace and defaults to read-only. Pass `write: true` to continue an earlier write run. If the record has a `resumed_by_run_id`, inspect that successor first.

Preview bulk recovery with `dry_run: true` and either `resume_run_ids` or `resume_state: "paused_or_interrupted"`. Only state selection accepts `cwd` and `max_age_sec` filters. Bulk recovery runs in the background. Recovery rejects unsupported overrides, including new dependencies and idempotency keys.

**The host has a separate deadline.** A host can cancel its tool call before the bridge reaches its own runtime ceiling. Configure the host limit with room for cleanup and an incomplete-result report: the [client guide](docs/multi-client-support.md#timeout-settings) uses 3660 seconds, or 3660000 milliseconds, for the default 3600-second AGY ceiling and 15-second kill grace. Pi and Codex use seconds; OpenCode V2 and Claude Code use milliseconds in their documented fields. These settings are host-specific, not interchangeable MCP options. Queued or multi-delegation calls may need additional time; raising only `AGY_MAX_RUNTIME` does not change the host's limit.

**Cold and resident calls have different startup costs.** A cold call starts the AGY CLI and a model conversation. `follow_up` can reuse a resident process when `AGY_WARM_SESSIONS` is enabled. Changing the model, effort, roots, restrictions, or write permission invalidates that resident and continues cold. Both paths use the runtime ceiling and cancellation controls. Inspect partial state before deliberately continuing an interrupted session.

**Print timeouts.** When `agy` reaches its `--print-timeout`, the run settles as `timed_out` with `finishedReason: "print_timeout"`, and keeps its partial output and `session_id`. If a soft-deadline wrap-up then runs, the reason is `soft_deadline_wrap_up`. Neither counts as a `network` failure or holds other runs. When `agy` also names a network, quota, billing or sign-in error, the run fails with that error instead.

**Video input.** A run with raw video (`.mp4`, `.mov`) can stall inside `agy` or the model service, even with a short clip. Run one video at a time, or pass sampled `.jpg` contact sheets plus the `.mp3` audio track. See [When a run misbehaves](skills/antigravity-mcp/references/dispatch-and-poll.md#when-a-run-misbehaves) for how to end a stalled run early.

## Configuration

All optional, via environment variables:

| Variable                            | Default                                | Description                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGY_PATH`                          | `agy`                                  | Path to the agy binary                                                                                                                                                                                                                                                                                                                                                                                    |
| `AGY_MAX_RUNTIME`                   | `3600`                                 | Seconds; absolute runtime ceiling, independent of cancellation and bounded-output failures                                                                                                                                                                                                                                                                                                                |
| `AGY_TIMEOUT`                       | `AGY_MAX_RUNTIME`                      | Seconds; overrides the ceiling for every tool, passed as `--print-timeout`, enforced with a 15s kill grace                                                                                                                                                                                                                                                                                                |
| `AGY_TIMEOUT_<TOOL>`                | `AGY_MAX_RUNTIME`                      | Seconds; overrides the ceiling for a single tool, e.g. `AGY_TIMEOUT_DEEP_SEARCH=900`. Wins over `AGY_TIMEOUT`                                                                                                                                                                                                                                                                                             |
| `AGY_MAX_OUTPUT_CHARS`              | `50000`                                | Truncation cap for tool output                                                                                                                                                                                                                                                                                                                                                                            |
| `AGY_DEFAULT_MODEL`                 | unset (auto)                           | Proposed by `set_model` and appended to unpinned chains. When unset, auto-selects the first listed model from `gemini-neon@latest-medium` → `gemini-hydrogen@latest-high` → `gemini-flash@latest-high` → `gemini-neon@latest-high` → `gemini-pro@latest-low` → first listed model                                                                                                                         |
| `AGY_ASK_MODEL`                     | `false`                                | When `true`, refuse to delegate until the user has chosen a model via `set_model` (asked once, saved per machine); `false` routes immediately on built-in chains (still honoring any saved preference)                                                                                                                                                                                                    |
| `AGY_EFFORT`                        | unset                                  | `low` \| `medium` \| `high` \| `xhigh` \| `max`; applied only when a compatible listed variant can be selected                                                                                                                                                                                                                                                                                            |
| `AGY_EFFORT_<TOOL>`                 | unset                                  | Per-tool default effort override (e.g. `AGY_EFFORT_ADVERSARIAL_REVIEW=high`, `AGY_EFFORT_DELEGATE=xhigh`)                                                                                                                                                                                                                                                                                                 |
| `AGY_MODEL_<TOOL>`                  | unset                                  | Per-tool default model override (e.g. `AGY_MODEL_ADVERSARIAL_REVIEW`)                                                                                                                                                                                                                                                                                                                                     |
| `AGY_REVIEWER_MODEL`                | unset                                  | Dedicated default model for `adversarial_review` so reviews stay separate from the saved implementer model                                                                                                                                                                                                                                                                                                |
| `AGY_AGENT`                         | unset                                  | Default named agent (`--agent`, see `agy agents`) when a tool call omits `agent`                                                                                                                                                                                                                                                                                                                          |
| `AGY_PROJECT`                       | unset                                  | Default project ID or name (`--project`) for new sessions when a tool call omits `project`                                                                                                                                                                                                                                                                                                                |
| `AGY_REMOTE_AGENT`                  | `false`                                | Run sessions via `agy --remote-agent` by default (opt in per call with `remote_agent: true`)                                                                                                                                                                                                                                                                                                              |
| `AGY_SETTINGS`                      | unset                                  | Operator-only session settings passed as `agy --settings` (inline JSON object or file path; never saved or controllable by tool callers)                                                                                                                                                                                                                                                                  |
| `AGY_SKIP_PERMISSIONS`              | `true`                                 | Pass `--dangerously-skip-permissions` to agy                                                                                                                                                                                                                                                                                                                                                              |
| _(all boolean vars)_                | —                                      | Accept `true/false`, `1/0`, `yes/no`, `on/off`, case-insensitive. An unrecognized value is a startup error, never a silent default                                                                                                                                                                                                                                                                        |
| _(all numeric vars)_                | —                                      | Plain decimal digits only (`1e3`, `0x10` and padded values are startup errors). Enum vars (`AGY_EFFORT`, `AGY_ON_FAILURE`, `AGY_READ_ONLY_ENFORCEMENT`, `AGY_WRITE_CONFINEMENT`, `AGY_WRITE_LOCK`, `AGY_UPDATE_CHECK`, `AGY_DAEMON`) are case-insensitive                                                                                                                                                 |
| `AGY_SANDBOX`                       | `false`                                | Require agy's `--sandbox` on every run (fails closed if unsupported)                                                                                                                                                                                                                                                                                                                                      |
| `AGY_READ_ONLY_SANDBOX`             | `false`                                | Opt in to passing `agy`'s own `--sandbox` on read-only (`plan`) runs when supported. Off by default because `agy --sandbox` (`exebox`) collides with macOS `sandbox-exec` and breaks shell commands/PTYs; opt in per call with `sandbox: true`                                                                                                                                                            |
| `AGY_ON_FAILURE`                    | `fallback`                             | `strict` appends an instruction to failed-tool errors telling the calling agent not to absorb the work itself                                                                                                                                                                                                                                                                                             |
| `AGY_MAX_CONCURRENCY`               | `4`                                    | Most agy processes at once across read and write lanes. Calls beyond it queue in priority order (`high > normal > low`)                                                                                                                                                                                                                                                                                   |
| `AGY_MAX_WRITE_CONCURRENCY`         | auto (`max - 1`)                       | Max concurrent write runs so read-only reviews keep a fast lane instead of stalling behind long edits                                                                                                                                                                                                                                                                                                     |
| `AGY_MAX_QUEUE_DEPTH`               | unset (unbounded)                      | Refuse new calls up front (`QueueFullError`) once this many runs are waiting                                                                                                                                                                                                                                                                                                                              |
| `AGY_PRIORITY_AGING_SEC`            | `600`                                  | Seconds a queued run waits per one-class priority promotion (`low` -> `normal` -> `high`), so steady `high` traffic cannot starve `normal`/`low` runs; equal ranks start in arrival order. `0` keeps strict priority order                                                                                                                                                                                |
| `AGY_MAX_QUEUE_WAIT_SEC`            | unset                                  | Fail a waiting run cleanly if it cannot start within this many seconds; execution timeout starts only once the run acquires a slot                                                                                                                                                                                                                                                                        |
| `AGY_MAX_HOST_LOAD`                 | unset                                  | Pause new run admission while the host's 1-minute load average is at or above this threshold (respects `max_queue_wait_sec`, holds no concurrency slot or write lock while waiting)                                                                                                                                                                                                                       |
| `AGY_MAX_TOKENS_PER_RUN`            | unset                                  | Per-call ceiling on input plus output tokens (without cached reads), enforced mid-stream via `stream-json`; the first turn alone often uses tens of thousands of input tokens. Returns partial output and `session_id` if exceeded                                                                                                                                                                        |
| `AGY_MAX_CACHE_READ_TOKENS_PER_RUN` | unset                                  | Per-call cached-read token ceiling enforced mid-stream via `stream-json` (agy reports `cache_read_tokens` apart from `total_tokens`); returns partial output and `session_id` if exceeded                                                                                                                                                                                                                 |
| `AGY_BUDGET_TOKENS`                 | unset                                  | Refuse new dispatches once reported spend reaches this threshold; includes reported failed turns. An in-flight turn can exceed it; this is not a billing cap                                                                                                                                                                                                                                              |
| `AGY_ALLOWED_ROOTS`                 | unset (unrestricted)                   | Roots that `cwd`, `dirs`, `files`, schema file paths, and derived workspace roots may not escape, symlinks followed; separated by `:` (`;` on Windows) or commas. Input validation, not a sandbox                                                                                                                                                                                                         |
| `AGY_WRITE_CONFINEMENT`             | `off`                                  | Default macOS write confinement for `write: true` runs (`workspace` confines to `cwd` and `dirs`, or to `write_paths`, automatically carving out linked git worktree metadata; `require` fails closed when unavailable; `off` disables unless per-call `write_scope`/`write_paths` is set)                                                                                                                |
| `AGY_WRITE_PROFILES`                | unset                                  | Comma-separated opt-in capability profiles carved out under macOS write confinement without adding write locks (`go`, `node`, `rust`, `python`, `caches`, `docker`, `sockets`)                                                                                                                                                                                                                            |
| `AGY_WRITE_LOCK`                    | `overlap`                              | How concurrent `write: true` runs serialize: `overlap` (serialize only runs whose effective writable paths overlap under enforced confinement; expand to the git toplevel when unrestricted or unenforced), `repo` (always expand to the git toplevel), or `off` (disable write locking; lock-wait time does not count against `timeout_sec`)                                                             |
| `AGY_WRITE_BACKUP`                  | `false`                                | Snapshot files before write runs by default (also available per call via `backup: true`); untouched backups are pruned on completion                                                                                                                                                                                                                                                                      |
| `AGY_BRIEF_PRECEDENCE`              | `false`                                | Prepend an explicit precedence directive so the brief overrides repo `AGENTS.md` / global commit rules (also per call via `brief_precedence: true`)                                                                                                                                                                                                                                                       |
| `AGY_RUN_STORE_DIR`                 | `$XDG_CACHE_HOME/antigravity-mcp/runs` | Directory for persisted per-run JSON records (`get_run` / `list_runs` across restarts)                                                                                                                                                                                                                                                                                                                    |
| `AGY_RUN_RETENTION_HOURS`           | `168`                                  | Hours to retain finished run records on disk before automatic pruning                                                                                                                                                                                                                                                                                                                                     |
| `AGY_REDACT`                        | `true`                                 | Scrub credential-shaped strings from returned text, errors, metadata, and structured content                                                                                                                                                                                                                                                                                                              |
| `AGY_MAX_DELEGATION_DEPTH`          | `1`                                    | Refuse to delegate once this deep, so host → agy → this server → agy cannot loop                                                                                                                                                                                                                                                                                                                          |
| `AGY_WARM_SESSIONS`                 | `true`                                 | Keep a resident agy process per conversation so `follow_up` skips the cold start                                                                                                                                                                                                                                                                                                                          |
| `AGY_WARM_MAX`                      | `4`                                    | Most resident sessions to keep; the least recently used is evicted                                                                                                                                                                                                                                                                                                                                        |
| `AGY_WARM_IDLE_SEC`                 | `300`                                  | Kill a resident session after this long idle                                                                                                                                                                                                                                                                                                                                                              |
| `AGY_QUOTA_STALL_SEC`               | `180`                                  | Fail a run as quota, so the bridge can fail over, when agy logged a 429 and streamed nothing for this long (only runs that stream are watched)                                                                                                                                                                                                                                                            |
| `AGY_IDLE_STALL_SEC`                | unset                                  | Opt-in mid-run idle/stall watchdog in seconds: stops agy cleanly (preserving partial output and `session_id`) when stdout, stderr, and log output all go silent for this long (overridden per call by `idle_timeout_sec`)                                                                                                                                                                                 |
| `AGY_WRAP_UP_SEC`                   | `0`                                    | Opt-in soft-deadline wrap-up reserve in seconds (`0` disables, max `600`): splits `timeout_sec` into a work phase plus a strictly read-only (`plan`) summary turn if the work phase times out with a live session (overridden per call by `wrap_up_sec`)                                                                                                                                                  |
| `AGY_UPSTREAM_WAIT_SEC`             | `600`                                  | After network failures, how long a run waits for agy's model service to recover before it fails without starting                                                                                                                                                                                                                                                                                          |
| `AGY_AUTH_STALL_SEC`                | `60`                                   | Fail a run as `unauthenticated` when agy logged an auth error at startup and streamed nothing for this long. The startup line `You are not logged into Antigravity` does not count, because agy logs it for signed-in accounts too                                                                                                                                                                        |
| `AGY_READ_ONLY_ENFORCEMENT`         | `auto`                                 | `auto`/`workspace` runs read-only calls under macOS workspace-scoped write confinement (blocking writes to workspace roots while letting shell tools, web search, caches, MCP helpers, and `writable_dirs` work) and watches elsewhere; `require` refuses unconfined runs; `strict` uses deny-by-default global write confinement (with PTY + `writable_dirs`) and refuses unconfined runs; `off` watches |
| `AGY_UPDATE_CHECK`                  | `notify`                               | `notify` runs a non-blocking post-handshake npm check (ETag + 24h cache) and surfaces eligible updates in `agy_status`, `stderr`, and once in the nonce header; `off` disables it (also honors `CI`, `NO_UPDATE_NOTIFIER`, `DO_NOT_TRACK`)                                                                                                                                                                |
| `AGY_UPDATE_COOLDOWN_HOURS`         | `24`                                   | Minimum release age in hours (0–168) before a new npm version is surfaced or installed by default; `0` disables the supply-chain cooldown                                                                                                                                                                                                                                                                 |
| `AGY_DAEMON`                        | `auto`                                 | Persistent local daemon mode: `auto` (default, attach to or auto-start a local owner-only daemon so in-flight runs survive host disconnects/restarts, falling back to direct stdio if IPC is unavailable), `on` (require the local daemon and fail loudly if unavailable), or `off` (run direct per-client stdio)                                                                                         |
| `AGY_DAEMON_IDLE_SEC`               | `1800`                                 | Seconds the persistent local daemon stays alive with zero attached clients and zero active/queued runs before exiting cleanly (`0` disables idle exit)                                                                                                                                                                                                                                                    |

> [!WARNING]
> **`AGY_SKIP_PERMISSIONS` is a real grant, and agy does not enforce read-only on top of it.** It
> defaults to `true` for compatibility with the historical headless workflow. In the
> repository's agy 1.2.x checks, permission-required reads and tools were denied without it.
> Current permission behavior also depends on CLI configuration; inspect denied actions
> rather than assuming every tool always needs this bypass. Those historical checks also
> found `--mode plan` advisory: it did not prevent file writes by itself.
>
> **So on macOS the bridge enforces workspace-scoped write confinement by default.** Every
> plan-mode run, cold or resident, runs agy under the kernel sandbox (`sandbox-exec`) blocking
> file writes beneath `cwd`, every `dirs` root, and ancestor directory renames/unlinks (for agy
> and every child process it starts), while allowing shell tools, web search, package caches,
> `~/.gemini`, local MCP helper servers outside the workspace, and any explicit `writable_dirs`
> scratch carve-outs to operate normally. The response header says
> `read-only: enforced, workspace writes blocked`. Need full deny-by-default host write
> confinement instead? Set `AGY_READ_ONLY_ENFORCEMENT=strict` to block all writes outside standard
> null/tty/PTY devices (`/dev/ptmx`, `/dev/ttys*`), `~/.gemini`, temp directories, and any
> explicit `writable_dirs` (`read-only: enforced, writes blocked outside agy state/temp`).
> `AGY_READ_ONLY_SANDBOX` defaults to `false` because `agy`'s own `--sandbox` (`exebox`) collides
> with macOS `sandbox-exec` and breaks PTY allocation and shell commands; opt in with
> `AGY_READ_ONLY_SANDBOX=true` or per-call `sandbox: true`. For `write: true` runs, macOS write
> confinement is off by default. `AGY_WRITE_CONFINEMENT=workspace` or `write_scope: "workspace"`
> restricts writes to `cwd`, every `dirs` root and `writable_dirs`, so an extra `dirs` root is
> writable too; pass context folders as `reference_dirs`. `write_paths` restricts writes to the
> listed paths and `writable_dirs`. `~/.gemini`, temp directories, linked git worktree metadata
> and `write_profiles` caches stay writable in both. Where the sandbox cannot run, such a write
> run goes ahead as `watched, not enforced`; `AGY_WRITE_CONFINEMENT=require` refuses it instead.
> Every write run reports changed files with SHA-256 before/after hashes (including gitignored
> files) plus optional pre-run `backup: true`.
> That report also covers git hooks and git
> configuration, and names the dependency and build folders it did not scan. Write confinement
> refuses writes to the hooks and the configuration of the workspace's repository and its
> submodules. In such a run `git config`, `git remote add` and `git submodule update --init` fail,
> and a new branch gets no upstream, even when git says that it set one. To allow them, name the
> configuration file and the same path with `.lock` in `write_paths`, with the other paths the run
> needs: `.git/config` and `.git/config.lock`, or in a linked worktree or a submodule the path that
> `git rev-parse --git-path config` prints. A named hook stays writable, the other hooks do not.
> Moving or removing a checked-out submodule fails too, unless `write_paths` names its `.git` file.
> With more than 100 submodules one lock covers their whole `modules` folder, so a commit in a
> submodule fails too. The scope line of the report says when hooks and configuration could be
> locked only in part; `AGY_WRITE_CONFINEMENT=require` refuses such a run. A backup leaves out git
> configuration and hooks outside the workspace, unless `write_paths` names them.
> The sandbox is probed asynchronously at startup; where it cannot run — Linux, or a bridge that is itself sandboxed — read-only runs are watched
> instead (`read-only: watched, not enforced`), and `AGY_READ_ONLY_ENFORCEMENT=require` or `strict`
> refuses them outright. `agy_status` reports which applies.
>
> Even under macOS confinement, a process agy launches outside its own process tree — through
> `open`, an app, or a launchd job — is not sandboxed, and outside-workspace paths remain
> writable in default `workspace` mode. That is why the watch stays on in both modes: the bridge
> fingerprints the
> working tree around every plan-mode run. A tree that moved despite enforcement is reported as
> `WORKING TREE CHANGED` (another writer, or an escape through such a process); a tree that moved
> without enforcement is reported as `READ-ONLY VIOLATION`. No warning means it looked and found
> nothing; a tree it could not fingerprint produces no claim in either direction. The fingerprint
> covers `cwd` and every directory the call hands agy. In
> a git repository it covers HEAD, the content and mode of every tracked change, the content of
> every untracked file, and the mode, size and mtime of every ignored entry, ignored directories
> walked the same way. In `.git` it covers what decides which code your next git command runs: the
> hooks (also those of `core.hooksPath`) and the configuration, except branch tracking entries. A
> dependency or build tree at the repository top (`node_modules`, `.venv`,
> `venv`, `__pycache__`, `.next`, `dist`) counts as one entry — so a `.env` or `build/out.js` written
> in plan mode is seen, while a rewrite deep inside `node_modules` is not. Outside git it compares
> path, type, size, mode and mtime. Both are bounded to 20,000 entries and 10s. Measured on an Apple
> M5 Max: about 150 ms per snapshot on a clean 3,500-file repository, and about 1.1 s
> with 300 modified and 3,000 untracked files; two snapshots bracket each run.
> Anything else writing to the tree while the run is live (an editor, a watcher, a parallel write
> delegation) also moves it: the warning means the tree changed during the run, not proof of who
> changed it. A plan run whose tree moved and then failed carries the warning in its error. The
> header, not the tool's name and not the absence of a **denied-actions** note, is the signal to
> trust — denied actions only ever populate when the grant is off.
>
> A restriction that cannot be enforced fails the call: if the installed agy does not support
> `--mode` or `--sandbox`, a run needing either is refused rather than run with more authority than
> was asked for. `--sandbox` is in any case a terminal restriction, not a permission boundary.

> [!IMPORTANT]
> **`AGY_ALLOWED_ROOTS` validates inputs; it is not a sandbox.** It checks every call's `cwd`, `dirs`
> and `files` — including the workspace roots the bridge derives from them — before agy starts, so a
> caller cannot point a delegation outside the roots you nominate. It does **not** confine the run:
> under the permission grant agy has a shell and can reach anything the user running the bridge can.
> The read-only sandbox above only blocks writes into a read-only run's own roots, and a run allowed
> to write is not sandboxed at all. For real containment, run the bridge somewhere contained.

### Failure behavior

The bridge interprets the JSON envelope, process exit, current `finished_reason`, and structured `AGY_ERROR` diagnostics together. A print timeout returns an explicitly incomplete result when partial data is available; interrupted/error results never become clean success. Denied actions remain visible even with a success envelope. A SUCCESS envelope with an empty response is an incomplete result with `reason: "empty_response"`, any agy stderr, and the path of agy's session store (`~/.gemini/antigravity-cli/conversations/<session>.db`, table `steps`, column `error_details`), where agy records a tool it auto-denied mid-run. Diagnostic `retryable` describes the provider error and is not permission to replay an agent turn.

Tokens reported by failed cold or resident turns count toward the process budget. Missing usage is marked unknown rather than presented as a measured zero. With a configured token budget, unknown prior usage blocks further dispatch until the operator establishes a new budget period. The budget is checked before each actual dispatch, including queued fan-out legs. It cannot predict final usage, stop an already running request at an exact dollar amount, or cover other MCP processes. `agy_status` reports local usage, not an invoice.

A `follow_up` whose `session_id` agy does not know fails with `conversation "<id>" not found` on agy 1.5.20+ before any session is created. The bridge reports it as `session_not_found`; start a new delegation and re-send the context. Older agy answered such an id from a new conversation, which the response flags as `SESSION NOT RESUMED`. A `schema` must be a JSON Schema whose root is `"type": "object"`; agy rejects any other root, so the bridge refuses it before starting a run.

`AGY_ON_FAILURE=strict` asks the calling agent to report the failed delegation instead of absorbing it silently. Invalid requests rejected before delegation, such as an invalid root or missing working directory, remain actionable caller errors.

## Known limitations

Deliberately not addressed, so they are not mistaken for oversights:

- **The delegation-depth counter is cooperative.** `AGY_MAX_DELEGATION_DEPTH` is
  propagated to the child through an environment variable, so a nested launcher that
  scrubs the environment resets it to zero. The failure mode is wasted quota through a
  delegation loop, not a privilege escape.
- **The run log is not redacted.** `AGY_REDACT` scrubs what returns to the caller; the
  temporary log agy writes for the quota poller can hold secrets in cleartext until the
  run ends. It lives in a per-process directory only your user can read, is removed on
  shutdown, and one left behind by a crash is removed the next time the bridge starts.
- **Inputs are bounded.** A prompt is passed to agy as one command-line argument, so a
  built prompt over 128 KiB (Linux's per-argument limit), or one containing a NUL byte,
  is refused before anything runs; pass file paths rather than inlining large content.
  `delegate_many` takes at most 8 tasks or 8 distinct models, and `tasks` cannot be
  combined with `models`.
- **`--disable-slash-commands` is best-effort.** Unlike `--mode plan` and `--sandbox`,
  it is dropped rather than refused when the installed agy does not advertise it, on
  the reasoning that a build without the flag most likely has no expansion to disable.
- **Read-only is enforced on macOS only.** Linux has no equivalent the bridge can apply without
  extra software, so there a read-only run is watched, not blocked. Set
  `AGY_READ_ONLY_ENFORCEMENT=require` to refuse such runs instead.
- **The macOS block is by path.** A file inside a root that already has a hard link outside
  every root can be rewritten through that outside link. Creating such a link during the run
  is blocked, and so is renaming any directory above a root to move the tree out from under
  its rule. The working-tree fingerprint still reports a change made through an old link.
- **A root that holds agy's state stays partly writable.** When a root contains `~/.gemini`,
  that directory is exempt so agy can still run; a write there is not blocked, and the
  fingerprint skips it. A root at or inside `~/.gemini` is watched, not enforced.
- **A fan-out sharing one `session_id` runs sequentially.** agy holds a
  per-conversation lock, so concurrent turns against one conversation would corrupt it.
  Fan out across conversations for parallelism.

## Antigravity terms and your data

Delegated work runs through your own `agy` sign-in, so Google's [Antigravity Additional Terms of Service](https://antigravity.google/terms/), the [Google Terms of Service](https://policies.google.com/terms), and the [Google Privacy Policy](https://policies.google.com/privacy) apply to it. Accounts on Gemini Enterprise, Gemini Enterprise for Business, Google Workspace, or a business API key follow the terms their administrator accepted instead. Points that matter for delegation:

- **Prompts, files, and answers are Interactions.** Google records and stores them, may use them to improve its products and models, and its employees and contractors may review them. Do not delegate confidential material you would not want reviewed. Change how this data is used in agy's settings; to request deletion, email [antigravity-support@google.com](mailto:antigravity-support@google.com).
- **You are responsible for what an agent does.** That covers the actions agy takes, the access you grant it (`write: true`, `dirs`, `AGY_SKIP_PERMISSIONS`), and supervising its use in production. The bridge's read-only confinement and tree fingerprints reduce, but do not remove, that risk.
- **Third-party models carry their own terms.** Choosing Claude through agy binds you to [Anthropic's commercial terms](https://www.anthropic.com/legal/commercial-terms).
- **Third-party access.** Section 6 forbids using the service "in connection with products not provided by" Google and using "third party software, tools, or services to access the Service", and says this may lead to suspension of Antigravity or Gemini CLI accounts. Antigravity MCP is not provided by Google. It launches the official `agy` binary under your own session and never reads, copies, or forwards agy's credentials, but that does not settle how Google applies Section 6. Read the terms and decide whether your use is permitted; this project cannot grant that permission.

## Releases

Releases are automated and need no stored registry tokens:

1. Merging conventional commits into `main` lets [release-please](https://github.com/googleapis/release-please) open or update a release PR that bumps `package.json`, `server.json`, `.claude-plugin/*`, `.codex-plugin/plugin.json`, this README, and the changelog. A breaking change (`!`) gives a major version, a `feat` a minor version, and one to four `fix` commits a patch. From five fixes on, a release is a minor version ([scripts/release-config.mjs](scripts/release-config.mjs)).
2. Merging that PR tags `vX.Y.Z` and creates the GitHub release.
3. The same [Release workflow](.github/workflows/release.yml) then runs the gates and publishes `@pymodel/antigravity-mcp` to npm through [trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub OIDC, with provenance), and `io.github.PyModel/antigravity-mcp` to the [MCP Registry](https://registry.modelcontextprotocol.io) with `mcp-publisher login github-oidc`.

Both publish steps skip a version that is already published, so a failed run can be repeated. To publish an existing tag again, run `gh workflow run release.yml -f tag=vX.Y.Z`. npm trusts only the workflow file `release.yml` in this repository; renaming it breaks publishing until the trusted publisher on npm is updated.

### Upstream Antigravity CLI changelog sync

Every official release of [`google-antigravity/antigravity-cli`](https://github.com/google-antigravity/antigravity-cli) ([official CHANGELOG.md](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)) is tracked automatically by [.github/workflows/sync-agy-upstream.yml](.github/workflows/sync-agy-upstream.yml) and mirrored into [docs/upstream/AGY_CLI_CHANGELOG.md](docs/upstream/AGY_CLI_CHANGELOG.md), [docs/upstream/agy-cli-state.json](docs/upstream/agy-cli-state.json), and `src/upstream-agy.ts` (surfaced in `agy_status`). Our own package release history lives in [CHANGELOG.md](CHANGELOG.md). Run `npm run sync:agy-changelog` locally to refresh or `npm run sync:agy-changelog -- --check` to verify parity.

## Development

```bash
npm ci
npm run check:lines   # single-file length cap (<= 1000 lines)
npm run check:guards  # doc links, AGY_* env parity, plugin manifests, workflow & stdin safety guards
npm run format:check  # Prettier formatting
npm run typecheck
npm test              # unit + fake-CLI process + recorded agy contract tests; no paid model calls
npm run build         # esbuild → dist/index.js
npm run check:release # package, executable, lockfile, docs, templates, and registry metadata agree
npm run test:package  # empty production install, tarball, stdio and bundled skills
npm run test:agy-contract # optional read-only live agy CLI contract check (0 model turns)
npm run sync:agy-changelog # sync official google-antigravity/antigravity-cli release & changelog
```

## Reporting a problem

The server tells every connected agent, in its MCP `instructions`, how to report a fault of the bridge itself: offer the user a bug report, open it only after the user agrees, and leave out prompts, code, file contents, paths, credentials and personal data. The bundled skill carries the same steps. File a bug with the [bug report form](https://github.com/PyModel/antigravity-mcp/issues/new?template=bug_report.yml). A quota or billing limit, a missing `agy` login and a failed delegated task are not bridge faults. Audit findings that have no issue yet are in the [issues ledger](issues_ledger.md).

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) — engineering guardrails, Linear issue/PR sync workflow, conventional commits, prettier, and regression tests. Vulnerabilities go through [SECURITY.md](SECURITY.md), never a public issue.

## Contributors

<a href="https://github.com/PyModel/antigravity-mcp/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=PyModel/antigravity-mcp" alt="Contributors" />
</a>

## Star History

<a href="https://www.star-history.com/?repos=pymodel%2Fantigravity-mcp&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=pymodel/antigravity-mcp&type=date&theme=dark&legend=top-left" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=pymodel/antigravity-mcp&type=date&legend=top-left" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=pymodel/antigravity-mcp&type=date&legend=top-left" />
 </picture>
</a>

## License

MIT
