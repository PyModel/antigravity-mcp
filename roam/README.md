# Antigravity

Use Antigravity in the model picker on a personal, single-user Pi Roam installation. The plugin targets Pi Roam 1.12.0 and Node.js 26.15.1 or later.
The local Antigravity CLI (`agy acp`) completes the full turn. It cannot use Pi's tools. The provider needs no MCP bridge process.

## Owner setup

1. Install an ACP-capable `agy` on the Pi host. Sign in as the operating system user that runs Pi Roam.
   If `agy` is outside `PATH`, export `AGY_PATH` with its absolute executable path before login.
   Use the [dedicated Pi login](../docs/pi.md). The default directory is
   `$HOME/.local/share/antigravity-mcp/pi`. Keep it private (0700) with strict tool permissions.

   ```sh
   export AGY_PI_HOME="$HOME/.local/share/antigravity-mcp/pi"
   mkdir -p -m 700 "$AGY_PI_HOME"
   "${AGY_PATH:-agy}" acp --login --gemini-dir "$AGY_PI_HOME" --app-data-dir antigravity-cli
   ```

2. Make `agy` available on the server and worker `PATH`, or set `AGY_PATH` to its absolute executable path.
   The server and worker must use the same private login directory and be able to verify each
   other's process identity on the host.
   If you changed the directory, set `AGY_PI_HOME` to that absolute path for both processes.
   Configure these on the host. A browser session does not supply them. Keep secrets out of plugin settings.
3. With Pi Roam running, install the package.

   ```sh
   pi-roam plugin install npm:@pymodel/antigravity-mcp
   ```

   Pi Roam uses the `npm` of its own Node.js, not the one on `PATH`. If it answers
   `npm isn't available to this Pi`, install the folder instead.

   ```sh
   npm install -g @pymodel/antigravity-mcp
   pi-roam plugin install "$(npm root -g)/@pymodel/antigravity-mcp"
   ```

   For a local build, run `npm ci` and `npm run build` in the repository root. Then run
   `pi-roam plugin install "$PWD"` there. Install the **whole package**: the plugin needs both `roam/`
   and `dist/pi-runtime.js`. Review pending changes before choosing **Apply** on the Plugins page.

4. As the only person with access to this Pi, open its **Settings → + New → Model provider → Antigravity**.
   Review the single-user notice and choose **Make**. Select an offered model and thinking level in the composer.

## Access and troubleshooting

Use only your own CLI login. Never share this account or its quota. Pi sends the turn's conversation to
Antigravity under that login. The worker receives no login credentials from Roam.

Only the Pi owner can add the provider. Roam reports everyone with a role anywhere on this Pi, including group
members and other owners. If a second person gains access, the plugin hides its models and refuses new requests,
refreshes and provider creation. It checks access before each request. This cannot recall a turn already submitted.
Keep the host and owner login private. Do not let anyone else use the same Pi identity.

If discovery fails, the picker drops the unavailable models. Stop using the login in every client if
Roam cannot confirm shutdown or verify that the previous Pi session still has a supervisor.
An abandoned marker can remain after Pi exits unexpectedly. Older one-byte markers also block use.
Follow the [owner recovery steps](../docs/pi.md#recover-from-an-unconfirmed-shutdown) on the host
before retrying. Never remove a live session's file. **Refresh models** cannot clear a marker.
If the marker could not be saved, check every client and restart them only after verifying process exit.

For other discovery failures, check the installation, dedicated login and strict settings on the host.
Then choose **Refresh models** in the provider's settings. Sign in locally when needed.

## Verification

Run `npm run build` and `npm run test:pi-hosts` with Node.js 26.15.1 or later.
The test command installs the test hosts in a temporary directory. The Roam tests use
`test/fixtures/fake-acp.mjs` and a private temporary home. They make no live Antigravity requests.

The tests cover owner access, membership changes, model discovery, shutdown recovery across providers,
text replies and refusal of Pi tool calls.
