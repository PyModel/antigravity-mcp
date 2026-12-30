#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { formatCliHelp, runUpdateCli } from "./cli-update.js";
import { prepareCooldownRollback } from "./cooldown-store.js";
import { loadConfig } from "./config.js";
import { bridgeStdioToSocket, connectOrStartDaemon, runDaemonCli } from "./daemon-client.js";
import { isBenignDisconnectError } from "./daemon-protocol.js";
import { FileFaultLog, faultsFile } from "./fault-log.js";
import { SERVER_NAME } from "./identity.js";
import { workspaceTools, trustedWorkspace } from "./pi/mcp-tools.js";
import { piMcpConfig } from "./pi/mcp-config.js";
import { terminalSignIn } from "./pi/login.js";
import { createServerRuntime, VERSION } from "./server.js";

const ENTRY_PATH = fileURLToPath(import.meta.url);

function startDirectStdio(workspace?: string): void {
  const register = workspace ? workspaceTools(workspace) : undefined;
  const runtime = createServerRuntime(process.env, { workspace: Boolean(register) });
  const transport = new StdioServerTransport();
  let closing = false;
  let handle: ReturnType<typeof serveStdio> | undefined;
  // Reap any detached agy children and abort any in-flight background update
  // fetch immediately once stdin closes so nothing outlives its client.
  const onPipeClose = () => {
    if (closing) return;
    closing = true;
    void handle?.close().finally(() => {
      runtime.shutdown();
    });
  };
  // `serveStdio` speaks MCP 2026-07-28 (`server/discover`, stateless core,
  // MRTR `input_required`) and backward-compatible 2025-11-25 (`initialize`)
  // from one factory, and tears down cleanly when stdin reaches EOF.
  handle = serveStdio(
    ({ era }) => {
      const server = runtime.createMcpServer(era);
      register?.(server, era);
      return server;
    },
    {
      transport,
      onerror: (err) => {
        if (closing || process.stdout.destroyed || isBenignDisconnectError(err)) {
          onPipeClose();
          return;
        }
        const detail = err instanceof Error ? err.message : String(err);
        console.error(`${SERVER_NAME} transport error: ${detail}`);
      },
    },
  );
  process.stdin.once("end", onPipeClose);
  process.stdin.once("close", onPipeClose);
  process.stdout.on("error", (err) => {
    if (isBenignDisconnectError(err)) onPipeClose();
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length > 0) {
    const [cmd, ...rest] = args;
    if (cmd === "--version" || cmd === "-v") {
      console.log(VERSION);
      return;
    }
    if (cmd === "--help" || cmd === "-h") {
      console.log(formatCliHelp(VERSION));
      return;
    }
    if (cmd === "prepare-rollback" && rest.length === 0) {
      try {
        const removed = prepareCooldownRollback();
        console.log(`Quota cache prepared for rollback. Cleared records removed: ${removed}.`);
      } catch {
        console.error(
          "Cannot verify the quota cache. Stop all bridges, check cache access and integrity, and retry before downgrading.",
        );
        process.exitCode = 1;
      }
      return;
    }
    if (cmd === "update") {
      process.exitCode = await runUpdateCli(rest, { currentVersion: VERSION });
      return;
    }
    if (cmd === "workspace" && rest.length === 1) {
      try {
        startDirectStdio(trustedWorkspace(rest[0], loadConfig().allowedRoots));
      } catch {
        console.error("Specify an absolute, accessible workspace within the configured roots.");
        process.exitCode = 2;
      }
      return;
    }
    if (cmd === "pi-mcp-config") {
      const [host, option, directory] = rest;
      if (
        (rest.length !== 1 && !(rest.length === 3 && option === "--workspace")) ||
        (host !== "cli" && host !== "roam")
      ) {
        console.error(`Usage: ${SERVER_NAME} pi-mcp-config <cli|roam> [--workspace absolute-dir]`);
        process.exitCode = 2;
        return;
      }
      try {
        console.log(
          JSON.stringify(
            piMcpConfig(
              host,
              ENTRY_PATH,
              directory === undefined
                ? undefined
                : trustedWorkspace(directory, loadConfig().allowedRoots),
            ),
            null,
            2,
          ),
        );
      } catch {
        console.error(
          "Check agy on PATH or AGY_PATH, the absolute workspace and allowed roots. Use paths without variable references.",
        );
        process.exitCode = 1;
      }
      return;
    }
    if (cmd === "pi-login" && rest.length === 0) {
      process.exitCode = await terminalSignIn();
      return;
    }
    if (cmd === "daemon") {
      process.exitCode = await runDaemonCli(rest, { entryPath: ENTRY_PATH });
      return;
    }
    console.error(`${SERVER_NAME}: unknown argument "${cmd}". Run \`${SERVER_NAME} --help\`.`);
    process.exitCode = 2;
    return;
  }

  const cfg = loadConfig();
  if (cfg.daemon === "off") {
    startDirectStdio();
    return;
  }

  try {
    const attached = await connectOrStartDaemon({
      entryPath: ENTRY_PATH,
      cfg,
    });
    await bridgeStdioToSocket(attached);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cfg.daemon === "on") {
      console.error(`${SERVER_NAME}: AGY_DAEMON=on requires the local daemon (${msg}).`);
      process.exitCode = 1;
      return;
    }
    const faultLog = new FileFaultLog(faultsFile());
    faultLog.record({
      category: "daemon_fallback",
      component: "daemon",
      version: VERSION,
      summary: `local daemon unavailable; fell back to direct stdio (${msg})`,
    });
    console.error(
      `${SERVER_NAME}: local daemon unavailable (${msg}); falling back to direct stdio.`,
    );
    startDirectStdio();
  }
}

main().catch((err) => {
  console.error(`${SERVER_NAME} failed to start:`, err);
  process.exit(1);
});
