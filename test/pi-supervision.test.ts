import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discoverModels, shutdownWarning } from "../src/pi/runtime.js";
import { shutdownGuard } from "../src/pi/shutdown.js";
import { readProcessStartToken } from "../src/process-identity.js";

let home: string;
const abandoned = "Cannot confirm the previous Pi session is still supervised.";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy-pi-owner-"));
  vi.stubEnv("AGY_PI_HOME", home);
  vi.stubEnv("AGY_PATH", resolve("test/fixtures/fake-acp.mjs"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
  "Pi session supervision",
  () => {
    it.each(["host", "worker"])(
      "recognizes a live peer, then blocks after the %s dies without cleanup",
      async (target) => {
        const entry = join(home, "owner.mjs");
        await build({
          entryPoints: [resolve("src/pi/shutdown.ts")],
          outfile: entry,
          bundle: true,
          platform: "node",
          format: "esm",
          logLevel: "silent",
        });
        // The throwaway process owns only a reservation. No real agent is left behind.
        const worker = `
      import { parentPort } from "node:worker_threads";
      import { shutdownGuard } from ${JSON.stringify(pathToFileURL(entry).href)};
      shutdownGuard(process.env.AGY_PI_HOME);
      parentPort.on("message", () => {});
      parentPort.postMessage("ready");
    `;
        const code = `
      import { Worker } from "node:worker_threads";
      const worker = new Worker(new URL("data:text/javascript," + encodeURIComponent(${JSON.stringify(worker)})));
      worker.once("message", () => process.stdout.write("ready"));
      process.stdin.on("data", async (command) => {
        if (String(command) === "stop") process.kill(process.pid, "SIGKILL");
        await worker.terminate();
        process.stdout.write("closed");
      });
    `;
        const host = spawn(process.execPath, ["--input-type=module", "-e", code], {
          stdio: ["pipe", "pipe", "inherit"],
          timeout: 10_000,
        });
        const exit = once(host, "exit");
        try {
          const [ready] = await Promise.race([once(host.stdout, "data"), exit]);
          expect(String(ready)).toBe("ready");
          expect(shutdownWarning()).toBeUndefined();
          await expect(discoverModels()).resolves.toHaveLength(2);
          // Keep the live PID and descriptor but simulate a different kernel start time.
          const name = readdirSync(home).find((file) => file.startsWith("pi-shutdown-"))!;
          const file = join(home, name);
          const owner = readFileSync(file, "utf8");
          expect(owner).toMatch(/^v1:\d+:\d+:[a-f0-9]{64}$/);
          writeFileSync(file, owner.replace(/[a-f0-9]{64}$/, "0".repeat(64)));
          expect(shutdownWarning()?.issues).toEqual(["abandoned"]);
          writeFileSync(file, owner);
          expect(shutdownWarning()).toBeUndefined();
          if (target === "worker") {
            const closed = once(host.stdout, "data");
            host.stdin.write("stop worker");
            expect(String((await Promise.race([closed, exit]))[0])).toBe("closed");
            expect(host.exitCode).toBeNull();
            expect(shutdownWarning()?.issues).toEqual(["abandoned"]);
          }
        } finally {
          host.stdin.end("stop");
          expect(await exit).toEqual([null, "SIGKILL"]);
        }
        await expect(discoverModels()).rejects.toThrow(abandoned);
        const markers = readdirSync(home).filter((name) => name.startsWith("pi-shutdown-"));
        expect(markers).toHaveLength(1);
        unlinkSync(join(home, markers[0]));
        await expect(discoverModels()).resolves.toHaveLength(2);
      },
      15_000,
    );

    it("refuses an ownerless reservation, even if a different client exits cleanly", async () => {
      const active = shutdownGuard(home);
      const file = join(home, "pi-shutdown-f6116ecb-f888-47f9-898e-fb1129814c20");
      writeFileSync(file, "1", { flag: "wx", mode: 0o600 });
      try {
        await expect(discoverModels()).rejects.toThrow(abandoned);
      } finally {
        active.release(false);
      }
      expect(shutdownWarning()?.message).toContain(abandoned);
    });
  },
);

it("treats a zombie as a lost supervisor without changing ordinary process lookups", () => {
  const proc = () => "731 (owner (Pi)) Z 1 731 731 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 123456 0 0";
  const linux = { platform: "linux" as const, readProcStat: proc };
  expect(readProcessStartToken(731, linux)).toBe("linux:123456");
  expect(readProcessStartToken(731, { ...linux, requireRunning: true })).toBe("gone");
  const status = (state: string) =>
    readProcessStartToken(731, {
      platform: "darwin",
      requireRunning: true,
      execPs: () => ({ status: 0, stdout: state + "   Wed Dec  9 18:00:00 2026\n", stderr: "" }),
    });
  expect(status("Z+")).toBe("gone");
  expect(status("S+")).toBe("posix:Wed Dec 9 18:00:00 2026");
});

it.each(["v1:0:1:unknown", "v1:4294967296:2:unknown", "bad", "x".repeat(200)])(
  "rejects malformed owners without starting a lookup or printing file data (%#)",
  (data) => {
    const file = join(home, "pi-shutdown-f6116ecb-f888-47f9-898e-fb1129814c20");
    writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    expect(shutdownWarning()?.issues).toEqual(["inspection"]);
    expect(shutdownWarning()?.message).not.toContain(data);
  },
);
