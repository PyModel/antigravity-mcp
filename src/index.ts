#!/usr/bin/env node
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { formatCliHelp, runUpdateCli } from "./cli-update.js";
import { SERVER_NAME } from "./identity.js";
import { createServerRuntime, VERSION } from "./server.js";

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
    if (cmd === "update") {
      process.exitCode = await runUpdateCli(rest, { currentVersion: VERSION });
      return;
    }
    console.error(`${SERVER_NAME}: unknown argument "${cmd}". Run \`${SERVER_NAME} --help\`.`);
    process.exitCode = 2;
    return;
  }

  const runtime = createServerRuntime();
  const transport = new StdioServerTransport();
  // `serveStdio` speaks MCP 2026-07-28 (`server/discover`, stateless core,
  // MRTR `input_required`) and backward-compatible 2025-11-25 (`initialize`)
  // from one factory, and tears down cleanly when stdin reaches EOF.
  const handle = serveStdio(({ era }) => runtime.createMcpServer(era), {
    transport,
    onerror: (err) => {
      console.error(`${SERVER_NAME} transport error:`, err);
    },
  });
  // Reap any detached agy children and abort any in-flight background update
  // fetch immediately once stdin closes so nothing outlives its client.
  const onPipeClose = () => {
    void handle.close().finally(() => {
      runtime.shutdown();
    });
  };
  process.stdin.once("end", onPipeClose);
  process.stdin.once("close", onPipeClose);
}

main().catch((err) => {
  console.error(`${SERVER_NAME} failed to start:`, err);
  process.exit(1);
});
