#!/usr/bin/env node
/**
 * Smoke-tests the built Docker image: verifies non-root user metadata and a
 * clean MCP 2026-07-28 `server/discover` handshake over stdio.
 */
import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function isNonRootDockerUser(configuredUser) {
  const user = String(configuredUser ?? "")
    .trim()
    .split(":")[0]
    ?.trim();
  return Boolean(user) && user !== "0" && user.toLowerCase() !== "root";
}

function isSameEntry(argvPath, moduleUrl) {
  const modulePath = fileURLToPath(moduleUrl);
  try {
    return realpathSync(argvPath) === realpathSync(modulePath);
  } catch {
    return path.resolve(argvPath) === path.resolve(modulePath);
  }
}

if (process.argv[1] && isSameEntry(process.argv[1], import.meta.url)) {
  const image = process.argv[2] || "antigravity-mcp-smoke";

  const configuredUser = execFileSync(
    "docker",
    ["inspect", "--format", "{{.Config.User}}", image],
    {
      encoding: "utf8",
      timeout: 10_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  if (!isNonRootDockerUser(configuredUser)) {
    console.error(
      `Docker image "${image}" must configure a non-root USER (got "${configuredUser}")`,
    );
    process.exit(1);
  }

  const containerName = `antigravity-mcp-smoke-${process.pid}-${Date.now()}`;
  const child = spawn("docker", ["run", "--rm", "-i", "--name", containerName, image], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});

  const timer = setTimeout(() => {
    try {
      execFileSync("docker", ["rm", "-f", containerName], {
        timeout: 5_000,
        stdio: "ignore",
      });
    } catch {
      // Container may already have exited.
    }
    child.kill("SIGKILL");
    console.error(`Docker MCP discovery timed out after 15s for image "${image}"`);
    process.exit(1);
  }, 15_000);

  let out = "";
  let err = "";
  child.stdout.on("data", (chunk) => {
    out += chunk.toString("utf8");
    if (out.includes("\n")) child.stdin.end();
  });
  child.stderr.on("data", (chunk) => {
    err += chunk.toString("utf8");
  });

  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "ci-smoke", version: "1.0.0" },
        },
      },
    })}\n`,
  );

  child.on("error", (spawnErr) => {
    clearTimeout(timer);
    console.error(`Failed to launch docker container for "${image}": ${spawnErr.message}`);
    process.exit(1);
  });

  child.on("close", (code) => {
    clearTimeout(timer);
    let msg;
    try {
      msg = JSON.parse(out.trim());
    } catch {
      console.error(`Invalid JSON from "${image}" (exit ${code}):\nstdout: ${out}\nstderr: ${err}`);
      process.exit(1);
    }
    if (code !== 0 || !msg?.result?.supportedVersions?.includes("2026-07-28")) {
      console.error(`Docker MCP discovery failed (exit ${code}):\nstdout: ${out}\nstderr: ${err}`);
      process.exit(1);
    }
    console.log(`Docker MCP discovery OK (user=${configuredUser}): ${out.trim()}`);
  });
}
