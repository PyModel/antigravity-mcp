#!/usr/bin/env node
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { createServerRuntime } from "./server.js";
import { SERVER_NAME } from "./identity.js";

try {
  const runtime = createServerRuntime();
  const transport = new StdioServerTransport();
  const handle = serveStdio(() => runtime.createMcpServer(), {
    transport,
    onerror: (err) => {
      console.error(`${SERVER_NAME} transport error:`, err);
    },
  });
  // `serveStdio` closes the pinned server instance when stdin ends. Reap any
  // detached agy children immediately once the pipe closes so background work
  // never outlives its client.
  const onPipeClose = () => {
    void handle.close().finally(() => {
      runtime.shutdown();
    });
  };
  process.stdin.once("end", onPipeClose);
  process.stdin.once("close", onPipeClose);
} catch (err) {
  console.error(`${SERVER_NAME} failed to start:`, err);
  process.exit(1);
}
