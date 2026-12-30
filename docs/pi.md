# Antigravity in Pi CLI and Pi Roam

Choose the integration that matches the task. Both can coexist on a personal machine.

| Task                                                                 | Integration      | How to start                                                                                                            |
| -------------------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Work on a project, review files, run tests or keep a long job        | MCP delegation   | Keep your usual Pi agent. [Configure MCP](#project-work-over-mcp) and ask it to call `delegate` with an explicit `cwd`. |
| Ask the Antigravity agent a question about the supplied conversation | ACP consultation | Select Antigravity in the [CLI](#pi-cli-model-picker) or [Roam](../roam/README.md) model picker.                        |

The picker opens an isolated Antigravity agent for a complete text turn. It has no project access through Pi.
It cannot execute Pi tools, continue a pending tool call, or use a tool request as an answer.
For work that needs tools, select your regular Pi agent and delegate to Antigravity over MCP.
MCP run IDs, quota routing, follow-ups and write controls apply to those delegated tasks.

Use your own account. Review [Google’s terms](https://antigravity.google/terms/) and
[the FAQ](https://antigravity.google/docs/faq/) first. Google describes supported ACP clients and
delegated tasks. It prohibits pooling individual accounts and using the harness as a raw model proxy for another agent loop.
This independent integration uses the unmodified CLI. Google has not certified it.

## Project work over MCP

Use your regular tool-capable model. Install the bridge globally on the machine that runs the agent.
Run one command below from a trusted shell with `agy` on `PATH` or set `AGY_PATH` to its executable.

```bash
npm install -g @pymodel/antigravity-mcp
antigravity-mcp pi-mcp-config cli    # Pi CLI
antigravity-mcp pi-mcp-config roam   # Pi Roam
```

The command prints JSON. Review the paths and merge the `antigravity` entry into the file's `mcpServers` object.
Keep your other entries. The command uses absolute paths to Node, the installed bridge and `agy`.
This avoids an npm lookup on startup and works when the desktop app skips your shell profile.
Regenerate the entry if you move any of these executables. The request timeout is 3,660 seconds.

- **Pi CLI** reads `~/.pi/agent/mcp.json`. Run `pi mcp list` and use `/reload` in an open session.
  The [CLI settings](https://github.com/earendil-works/pi/blob/v1.12.0/packages/coding-agent/docs/mcp.md#control-tool-exposure)
  declare only `delegate` and `get_run` up front. Use `tool_search` for the rest, including `cancel_run`.
  For a model without tool search, set `exposure` to `direct` to declare the full set.
- **Pi Roam** reads `~/.config/pi/mcp.json` on the worker machine. Use the
  [MCP plugin](https://github.com/earendil-works/pi/blob/v1.12.0/apps/roam/plugins/mcp/README.md)
  in code mode. Inspect `api("mcp__antigravity")` for available tools. The worker can use the machine's
  ordinary `agy` account. Limit access to its owner. The model picker's access checks apply only to that provider.

In Roam code mode, call `tools.mcp__antigravity__delegate` and `tools.mcp__antigravity__get_run`.
Read the MCP reply from `structuredOutput` and check the outer `isError` flag.

Pass the project's absolute `cwd` to `delegate`. For a long task, set `background: true` and save
`structuredContent.run_id`. Call `get_run` with that ID and `wait_sec: 30` to wait up to 30 seconds for completion.
Repeat while `structuredContent.state` is `queued` or `running`. Check `isError` before using the answer.
Use `include_output: false` to skip the answer while polling. Fetch the answer with the same ID.
If a call disconnects before you get an ID, check `list_runs` before submitting more work.

## Pi CLI model picker

Use Pi 1.12.0 with Node.js 22.19 or later. The provider requires the `agy acp` command and
its model configuration options. If `agy` is outside `PATH`, export `AGY_PATH` with its absolute executable
path before login. If `AGY_PATH` is a wrapper script, it must start `agy` with `exec`, so that Pi can
stop it. Check `"${AGY_PATH:-agy}" acp --help` first.

1. Install the package and start Pi.

   ```sh
   pi install npm:@pymodel/antigravity-mcp
   pi
   ```

   To try the package without installing it, use `pi -e npm:@pymodel/antigravity-mcp`. For a local
   build with Node.js 24 or later, run `npm ci` and `npm run build` in the repository root, then
   `pi install "$PWD"`.

2. Run `/login antigravity` and choose **Sign in with Google**. Pi opens the browser.
   After you sign in, paste the authorization code in Pi. This needs version 2.15.1 or later.
   You can also run `npx -y @pymodel/antigravity-mcp pi-login` in a terminal. After that command,
   run `/reload` in an open Pi.

3. Select a model with `/model`. From a shell, list the models or start with one.

   ```sh
   pi --list-models antigravity
   pi --model "antigravity/<id>"
   ```

   If you did not install the package, load it in each command.

   ```sh
   pi -e npm:@pymodel/antigravity-mcp --list-models antigravity
   pi -e npm:@pymodel/antigravity-mcp --model "antigravity/<id>"
   ```

   Offline startup skips discovery.
   Missing models never cause this adapter to substitute another model or effort.

### Where the login lives

Both hosts use the private directory `~/.local/share/antigravity-mcp/pi`. The sign-in creates it.
For a different directory, set the same absolute `AGY_PI_HOME` in each host and for `pi-login`.
Do not point it at your normal Gemini profile. The adapter creates `antigravity-cli/settings.json`
with `"toolPermission": "strict"` when absent. If the dedicated file exists, check that it contains
this setting. The adapter rejects invalid settings and leaves existing files unchanged.

The sign-in and each session run `agy` with their own temporary home directory. They share only the
private directory above. On macOS, `agy` then cannot reach your Keychain and keeps the token there. Your normal `agy` login
stays unchanged. On Linux and Windows, `agy` can use the system credential store of your user, so
both logins can be the same one.

Do not run `agy acp --login --gemini-dir` yourself, as the 2.15.0 guide told you to. On macOS that
command replaces your normal `agy` login, and the picker cannot read the result. If you ran it, check
your normal account with `agy login --status`. If the account is wrong, run `agy login` to restore it.
Then use step 2 for the separate Pi sign-in.

Pi's `/logout` removes only Pi's own record of the sign-in. To sign out on macOS, close all Pi clients
and delete `antigravity-cli/antigravity-oauth-token` in the private directory.

## Pi Roam

Follow the [Roam plugin guide](../roam/README.md) for the experimental Pi Roam 1.12.0 plugin API.
Use a single-user Pi. Only the owner can create the provider. Granting another person access anywhere
on that Pi blocks new provider requests. The server and worker need the same dedicated local account.

For MCP delegation, use the [Roam machine configuration](#project-work-over-mcp).

## Privacy and failure handling

- Each consultation starts a fresh `agy acp` process with a private temporary workspace. Discovery
  opens a session without a model prompt. Before sending a question the adapter verifies the model
  and reasoning level against that session. The adapter never reads or forwards a login token.
- Treat Pi's current system instructions and the conversation supplied for the turn as data sent
  to Google. The adapter gives `agy` the system instructions in a temporary `agent.md` file.
  It sends the conversation as JSON in the ACP prompt.
- The transcript includes message roles and visible text. Previous `toolCall` blocks include
  `id`, `name` and `arguments`. Each `toolResult` includes `toolCallId`, `toolName`, `isError`
  and the result text in `content`. The adapter omits hidden `thinking` blocks and the tool
  result's internal `details` field.
- Review the conversation and tool data before sending. The credential filter cannot recognize
  every secret. The provider deletes the temporary workspace on exit. Antigravity can retain
  state in its dedicated profile.
- `AGY_READ_ONLY_ENFORCEMENT` applies to MCP runs only. A consultation does not use the macOS write
  confinement, even when that variable is `require` or `strict`. It relies on an agent without tools,
  a hook that denies every tool call, the strict permission setting and the `agy` sandbox.
- Images, deferred requests and inputs over 180,000 UTF-8 bytes fail before dispatch. Use `/compact`
  or start a new conversation. The catalog uses conservative planning values of 32,768 context tokens
  and 8,192 output tokens. Zero prices mean unknown subscription cost.
- Discovery has 15 seconds. A prompt has up to ten minutes or a shorter host deadline.
  Output is bounded to 8 MiB of ACP traffic. The adapter checks the full reply before displaying text
  so it can redact credentials split across messages. Cancellation stops the local process tree.
  An interrupted request may have consumed quota. The adapter never resubmits it automatically.

## Recover from an unconfirmed shutdown

Each session reserves a private `pi-shutdown-<uuid>` file in `AGY_PI_HOME`. It records the supervising
Pi process ID, the marker's file descriptor and, when available, a hash of the process start time.
It contains no credentials or prompts. The adapter removes the file after a confirmed shutdown.
Never remove a live session's file.

On Linux and macOS, concurrent clients check the supervising process and its open file descriptor
through `/proc` or `/usr/sbin/lsof`. This detects a stopped worker even if its host stays open.
Use one Pi process at a time on other platforms, or if the host restricts these checks.
Wait for the active client to finish and remove its own marker before starting another client.

These markers block discovery, turns and new sign-ins for every Pi client using this directory.

- An **empty** marker means the adapter could not confirm that `agy acp` stopped. A `.directory` suffix
  also indicates a temporary directory cleanup failure.
- A **nonempty** marker blocks use if the supervising process exited or its identity cannot be
  verified. This includes older one-byte markers. A Pi process can exit before its children stop.

On Windows, the adapter can confirm a shutdown only while `agy` still runs. If `agy` ends by itself,
the adapter cannot find the processes that it started, so it leaves an empty marker.

Refreshing the model list or restarting Roam cannot clear either condition.

1. Stop using the login in all clients. On the host, inspect the running processes for every
   `agy acp` instance and its children that use this dedicated login. If you cannot confirm that all
   of them stopped, keep the files in place and leave the login idle.
2. For a nonempty marker, stop all clients using the login and verify that their processes exited.
   After confirming exit, remove only the empty or abandoned `pi-shutdown-` markers you inspected in `AGY_PI_HOME`.
   Do not use wildcards. Check any new marker separately. If you saw a directory warning, inspect
   the host's temporary directories for leftover private session data.
3. If the adapter could not save a marker, only the affected process can block this login.
   Check all clients, fix the directory permissions and restart them only after you confirm exit.
4. Choose **Refresh models** in Roam or run `/reload` in Pi CLI. A directory warning on its own
   does not require shutdown confirmation.

## Verification

Run `npm run build`, `npm test` and `npm run test:pi-hosts`. The last command requires Node.js 26.15.1+
and installs the pinned CLI and Roam test versions into a temporary directory. It checks CLI discovery, Roam file parsing, background delegation, retrieval and replay through the hosts’ MCP client. It uses simulated `agy` and ACP processes. It does not sign in or spend model quota.
See the [Pi provider contract](https://docs.earendil.com/pi/latest/custom-provider) and
[Antigravity ACP guide](https://antigravity.google/docs/acp/).
