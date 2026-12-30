import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveAgyExecutable } from "../daemon-protocol.js";

/** Print a fragment for the operator to merge. Never read or replace a host's private config. */
export function piMcpConfig(host: "cli" | "roam", entry: string, workspace?: string) {
  const agy = resolveAgyExecutable(process.env.AGY_PATH || "agy");
  if (!isAbsolute(agy) || !statSync(agy).isFile()) throw new Error("Missing agy executable");
  accessSync(agy, constants.X_OK);
  // CLI can expand variable references and Roam refuses them. Require literal paths.
  if ([process.execPath, entry, agy, workspace ?? ""].some((path) => /\$\{[^}]*\}/.test(path)))
    throw new Error("Unsupported variable reference in path");
  return {
    mcpServers: {
      antigravity: {
        command: process.execPath,
        args: workspace ? [entry, "workspace", workspace] : [entry],
        env: { AGY_PATH: agy },
        timeout: 3660,
        description: "Delegate project tasks to Antigravity and track background runs.",
        ...(host === "cli"
          ? { exposure: "deferred", toolExposure: { delegate: "direct", get_run: "direct" } }
          : {}),
      },
    },
  };
}
