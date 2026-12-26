---
name: verify
description: Install, start and drive the Antigravity MCP server as an MCP host does, with a fake agy and no paid model call. Use to see a change work in the real product, after scripts/check.sh passes.
---

# Verify the server as a host uses it

An MCP host starts `node dist/index.js` and talks to it over stdio. The server then starts `agy`.
Here `AGY_PATH` points at `test/fixtures/fake-agy.mjs`, which answers `echo: <end of the prompt>`,
so nothing contacts Google, costs quota or needs a login. Run every command from the repository
root, in one shell.

## 1. Install and build

```bash
npm ci --ignore-scripts
npm run build
node dist/index.js --version   # prints the version from package.json
WORK="$(mktemp -d)" && WORK="$(cd "$WORK" && pwd -P)" && export WORK &&
  mkdir -p "$WORK/project" "$WORK/home"
```

## 2. Drive it over stdio

The client passes only the variables below, so your own `AGY_*` settings, `~/.gemini` and saved
model choice stay out of the run.

```bash
node --input-type=module <<'EOF'
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const { WORK } = process.env;
if (!WORK) throw new Error("WORK is not set. Run step 1 in this shell first.");
const project = WORK + "/project";
const client = new Client({ name: "verify", version: "1.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["dist/index.js"],
    env: {
      HOME: WORK + "/home",
      XDG_CONFIG_HOME: WORK + "/config",
      XDG_CACHE_HOME: WORK + "/cache",
      AGY_PATH: process.cwd() + "/test/fixtures/fake-agy.mjs",
      AGY_ALLOWED_ROOTS: project,
      AGY_ASK_MODEL: "false",
      AGY_UPDATE_CHECK: "off",
      AGY_DAEMON: "off",
      AGY_WARM_SESSIONS: "false",
    },
  }),
);
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args });
  console.log("\n### " + name + " isError=" + Boolean(result.isError));
  console.log(result.content.map((part) => part.text).join("\n"));
};

console.log((await client.listTools()).tools.map((tool) => tool.name).join(" "));
await call("delegate", { prompt: "say hello", cwd: project });
await call("follow_up", { session_id: "conv-e2e-1", question: "and again", cwd: project });
// Must fail: this folder is outside AGY_ALLOWED_ROOTS.
await call("delegate", { prompt: "say hello", cwd: WORK });
await call("list_runs", {});
await client.close();
EOF
```

Expected output, in this order:

- The tool names, `delegate` among them.
- `delegate isError=false`, with `session: conv-e2e-1` in the header line and `echo: say hello`
  between the output fences.
- `follow_up isError=false` on the same session, with `echo: and again`.
- `delegate isError=true` with this error:

  ```text
  Path "<WORK>" is outside the allowed roots.
  Allowed: <WORK>/project
  Set AGY_ALLOWED_ROOTS to change this.
  ```

- `list_runs isError=false` with two runs `[completed]`: the refused call started no run.

To exercise your own change, add a `call(...)` for the tool that you changed. `fake-agy.mjs` picks
its behavior from markers in the prompt, for example `@@CWD`; read that file for the full list.

## 3. Clean up

Nothing to do: `client.close()` ends the server, and the few files in `$WORK` stay in the system's
temporary directory. Do not add `rm -rf` of the variable. Claude Code holds a removal whose target it
cannot resolve for a person, and then refuses the whole command, the checks above included.

## Other entry points

- **Claude Code plugin and `/agy` monitor:** `npm run test:mod` runs them in the real `claude` CLI
  without a model call. It fails when `claude` is not on `PATH`.
- **Plugin start after a git install:** `npm run test:plugin-launch -- --skip-unpublished`.
- **Installed npm package:** `npm run test:package`.
- **The real `agy` CLI, without a model call:** `npm run test:agy-contract`. It needs an
  authenticated `agy` on `PATH`. A real `delegate` spends quota, so do that only when the task asks
  for it.
