#!/usr/bin/env node
/**
 * Smoke-tests the built Docker image: verifies non-root user metadata and a
 * clean MCP 2026-07-28 `server/discover` handshake over stdio.
 */
import { execFileSync, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { constants } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

const MAX_CAPTURE_BYTES = 1024 * 1024;

export function isNonRootDockerUser(configuredUser) {
  const user = String(configuredUser ?? "")
    .trim()
    .split(":")[0]
    ?.trim();
  return Boolean(user) && user !== "0" && user.toLowerCase() !== "root";
}

/** Bounded UTF-8 chunk decoder that preserves split multi-byte characters and enforces a byte cap. */
export function createBoundedDecoder(maxBytes = MAX_CAPTURE_BYTES) {
  const decoder = new StringDecoder("utf8");
  let used = 0;
  let buf = "";
  let ended = false;
  return {
    write(chunk) {
      if (ended || used >= maxBytes) return "";
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      const room = maxBytes - used;
      const slice = b.length <= room ? b : b.subarray(0, room);
      used += slice.length;
      const piece = decoder.write(slice);
      buf += piece;
      if (b.length > room) {
        ended = true;
        buf += decoder.end();
      }
      return piece;
    },
    end() {
      if (!ended) {
        ended = true;
        const rest = decoder.end();
        buf += rest;
        return rest;
      }
      return "";
    },
    text() {
      return buf;
    },
  };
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
      windowsHide: true,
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
    windowsHide: true,
  });
  child.stdin.on("error", () => {});

  let containerRemoved = false;
  const removeContainer = () => {
    if (containerRemoved) return;
    containerRemoved = true;
    try {
      execFileSync("docker", ["rm", "-f", containerName], {
        timeout: 5_000,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // Container may already have exited.
    }
  };

  const signals =
    process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
  const sigHandlers = [];
  const detachSignals = () => {
    for (const [sig, fn] of sigHandlers) process.off(sig, fn);
    sigHandlers.length = 0;
  };
  for (const sig of signals) {
    const fn = () => {
      clearTimeout(timer);
      detachSignals();
      removeContainer();
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
      process.exit(128 + (constants.signals[sig] || 15));
    };
    sigHandlers.push([sig, fn]);
    process.on(sig, fn);
  }

  const timer = setTimeout(() => {
    detachSignals();
    removeContainer();
    try {
      child.kill("SIGKILL");
    } catch {
      // Already exited.
    }
    console.error(`Docker MCP discovery timed out after 15s for image "${image}"`);
    process.exit(1);
  }, 15_000);

  const outDec = createBoundedDecoder(MAX_CAPTURE_BYTES);
  const errDec = createBoundedDecoder(MAX_CAPTURE_BYTES);
  child.stdout.on("data", (chunk) => {
    outDec.write(chunk);
    if (outDec.text().includes("\n")) child.stdin.end();
  });
  child.stderr.on("data", (chunk) => {
    errDec.write(chunk);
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
    detachSignals();
    console.error(`Failed to launch docker container for "${image}": ${spawnErr.message}`);
    process.exit(1);
  });

  child.on("close", (code) => {
    clearTimeout(timer);
    detachSignals();
    outDec.end();
    errDec.end();
    const out = outDec.text();
    const err = errDec.text();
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
