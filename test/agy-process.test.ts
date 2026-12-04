import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { agyProcessOptions, signalAgyProcess } from "../src/agy-process.js";

const PARENT_SCRIPT = `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true });
console.log(child.pid);
setInterval(() => {}, 1000);
`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntilGone(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!isRunning(pid)) return true;
    await delay(100);
  }
  return false;
}

describe("signalAgyProcess", () => {
  it("stops a process together with the helper it started", async () => {
    const parent = spawn(process.execPath, ["--input-type=module", "-e", PARENT_SCRIPT], {
      ...agyProcessOptions,
    });
    const parentExited = once(parent, "exit");
    const [chunk] = await once(parent.stdout!, "data");
    const helperPid = Number(String(chunk).trim());
    expect(isRunning(helperPid)).toBe(true);

    signalAgyProcess(parent, "SIGTERM");
    await parentExited;

    expect(await waitUntilGone(helperPid)).toBe(true);
  }, 15_000);

  it("does nothing for a process that never started", () => {
    const missing = spawn("antigravity-mcp-command-that-does-not-exist", [], {
      ...agyProcessOptions,
    });
    missing.on("error", () => {});
    expect(() => signalAgyProcess(missing, "SIGKILL")).not.toThrow();
  });
});
