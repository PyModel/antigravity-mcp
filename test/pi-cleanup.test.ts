import * as ai from "@earendil-works/pi-ai";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
  statSync,
  renameSync,
  ftruncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shutdownGuard } from "../src/pi/shutdown.js";
import * as agy from "../src/agy-process.js";
import { createProvider, discoverModels, shutdownWarning } from "../src/pi/runtime.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    rmSync: vi.fn(fs.rmSync),
    readSync: vi.fn(fs.readSync),
    ftruncateSync: vi.fn(fs.ftruncateSync),
    writeFileSync: vi.fn(fs.writeFileSync),
    readdirSync: vi.fn(fs.readdirSync),
  };
});

const stop = agy.signalAgyProcess;
const remove = vi.mocked(rmSync).getMockImplementation()!;
const shutdown =
  "Could not confirm Antigravity shutdown. Inspect running processes. After confirming exit, remove the matching empty pi-shutdown- file in AGY_PI_HOME before retrying.";
const disposal = "Cannot remove the private agy session directory.";

describe.skipIf(process.platform === "win32")("Pi session cleanup", () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "pi-cleanup-"));
    vi.stubEnv("AGY_PI_HOME", home);
    vi.stubEnv("AGY_PATH", resolve("test/fixtures/fake-acp.mjs"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.mocked(rmSync).mockReset();
    vi.mocked(readSync).mockReset();
    vi.mocked(ftruncateSync).mockReset();
    vi.mocked(writeFileSync).mockReset();
    vi.mocked(readdirSync).mockReset();
    vi.unstubAllEnvs();
    remove(home, { recursive: true, force: true });
  });

  it("persists shutdown failure when no new file can be written at settlement", async () => {
    vi.spyOn(agy, "signalAgyProcess").mockImplementationOnce((child, signal) => {
      stop(child, signal);
      vi.mocked(writeFileSync).mockImplementation(() => {
        throw Object.assign(new Error("private filesystem error"), { code: "ENOSPC" });
      });
      return false;
    });
    vi.mocked(agy.signalAgyProcess).mockReturnValue(false);
    await expect(discoverModels()).rejects.toThrow(shutdown);
    const markers = readdirSync(home).filter((name) => name.startsWith("pi-shutdown-"));
    expect(markers).toHaveLength(1);
    const file = join(home, markers[0]);
    expect(readFileSync(file)).toHaveLength(0);
    expect(statSync(file).mode & 0o077).toBe(0);
    expect(shutdownWarning()?.message).toBe(shutdown);
  });

  it("refuses to start if a peer reports an incident during workspace preparation", async () => {
    const signal = vi.spyOn(agy, "signalAgyProcess");
    const write = vi.mocked(writeFileSync).getMockImplementation()!;
    vi.mocked(writeFileSync).mockImplementation((...args) => {
      write(...args);
      if (String(args[0]).endsWith("agent.md"))
        write(join(home, "pi-shutdown-f6116ecb-f888-47f9-898e-fb1129814c20"), "");
    });
    await expect(discoverModels()).rejects.toThrow(shutdown);
    expect(signal).not.toHaveBeenCalled();
  });

  it("fails closed on a marker inspection error without leaking details", async () => {
    await discoverModels();
    vi.mocked(readdirSync).mockImplementation(() => {
      throw new Error("private filesystem error");
    });
    expect(shutdownWarning()?.issues).toEqual(["inspection"]);
    await expect(discoverModels()).rejects.toThrow("Cannot check for unresolved");
  });

  it("tracks a marker annotated with a directory failure during the scan", () => {
    const file = join(home, "pi-shutdown-f6116ecb-f888-47f9-898e-fb1129814c20");
    writeFileSync(file, "");
    const list = vi.mocked(readdirSync).getMockImplementation()!;
    vi.mocked(readdirSync).mockImplementationOnce((...args) => {
      const files = list(...args);
      renameSync(file, file + ".directory");
      return files;
    });
    expect(shutdownWarning()?.issues).toEqual(["shutdown", "directory"]);
  });

  it.each(["unlinked", "failed truncate"])(
    "keeps blocking when the reservation is %s",
    async (kind) => {
      vi.spyOn(agy, "signalAgyProcess").mockImplementationOnce((child, signal) => {
        stop(child, signal);
        if (kind === "unlinked") {
          const name = readdirSync(home).find((name) => name.startsWith("pi-shutdown-"))!;
          remove(join(home, name));
        } else {
          vi.mocked(ftruncateSync).mockImplementationOnce(() => {
            throw new Error("private failure");
          });
        }
        return false;
      });
      vi.mocked(agy.signalAgyProcess).mockReturnValue(false);
      await expect(discoverModels()).rejects.toThrow(shutdown);
      expect(shutdownWarning()?.issues).toEqual(["shutdown"]);
      expect(readdirSync(home).filter((name) => name.startsWith("pi-shutdown-"))).toHaveLength(1);
    },
  );

  it.each(["confirmed", "unconfirmed"])("handles %s stop while verifying a live owner", (when) => {
    const session = shutdownGuard(home);
    const read = vi.mocked(readSync).getMockImplementation()!;
    vi.mocked(readSync).mockImplementationOnce((...args) => {
      const bytes = read(...args);
      if (when === "confirmed") session.release(false);
      else session.unconfirmed();
      return bytes;
    });
    try {
      expect(shutdownWarning()?.issues).toEqual(when === "confirmed" ? undefined : ["shutdown"]);
    } finally {
      session.release(false);
    }
  });

  it.each([
    { unconfirmed: true, leftover: true, cancel: false },
    { unconfirmed: true, leftover: true, cancel: true },
    { unconfirmed: true, leftover: false, cancel: false },
    { unconfirmed: false, leftover: true, cancel: false },
  ])(
    "withholds the reply on cleanup failure (shutdown=$unconfirmed, disposal=$leftover, cancelled=$cancel)",
    async ({ unconfirmed, leftover, cancel }) => {
      const [model] = await discoverModels();
      const controller = new AbortController();
      // Stop the actual fixture and remove its scratch files before injecting either failure.
      vi.spyOn(agy, "signalAgyProcess").mockImplementationOnce((child, signal) => {
        const signalled = stop(child, signal);
        if (cancel) controller.abort(new Error("private cancellation details"));
        return !unconfirmed && signalled;
      });
      vi.mocked(agy.signalAgyProcess).mockReturnValue(!unconfirmed);
      if (leftover) {
        vi.mocked(rmSync).mockImplementationOnce((path, options) => {
          remove(path, options);
          throw new Error("503 timed out removing private path " + path);
        });
      }
      const events = createProvider(ai).streamSimple(
        model,
        ai.normalizeContext({ messages: [{ role: "user", content: "pi-smoke", timestamp: 1 }] }),
        { signal: controller.signal },
      );
      const types = [];
      for await (const event of events) types.push(event.type);
      expect(types).toEqual(["error"]);
      const result = await events.result();
      expect(result).toMatchObject({
        content: [],
        stopReason: cancel ? "aborted" : "error",
        errorMessage: [unconfirmed && shutdown, leftover && disposal].filter(Boolean).join(" "),
      });
      expect(ai.isRetryableAssistantError(result)).toBe(false);
      vi.mocked(agy.signalAgyProcess).mockRestore();
      if (unconfirmed) {
        await expect(discoverModels()).rejects.toThrow(result.errorMessage);
        const markers = readdirSync(home).filter((name) => name.startsWith("pi-shutdown-"));
        expect(markers).toHaveLength(1);
        remove(join(home, markers[0]));
      }
      await expect(discoverModels()).resolves.toHaveLength(2);
    },
  );
});
