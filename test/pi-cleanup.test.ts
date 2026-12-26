import * as ai from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as agy from "../src/agy-process.js";
import { createProvider, discoverModels } from "../src/pi/runtime.js";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, rmSync: vi.fn(fs.rmSync) };
});

const stop = agy.signalAgyProcess;
const remove = vi.mocked(rmSync).getMockImplementation()!;
const shutdown =
  "Could not confirm Antigravity shutdown. Inspect running processes before retrying.";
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
    vi.unstubAllEnvs();
    remove(home, { recursive: true, force: true });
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
    },
  );
});
