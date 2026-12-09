import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import {
  agyProcessOptions,
  agyProcessOptionsFor,
  resolveWindowsSystemRoot,
  runWithTreeTimeout,
  signalAgyProcess,
} from "../src/agy-process.js";

const PARENT_SCRIPT = `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000); setTimeout(() => process.exit(1), 60_000)"], { stdio: "ignore", windowsHide: true });
console.log(child.pid);
setInterval(() => {}, 1000);
setTimeout(() => process.exit(1), 60_000);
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

function readFirstLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl !== -1) {
        cleanup();
        resolve(buffer.slice(0, nl).trim());
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(new Error(`child exited before printing pid (code=${code}, signal=${signal})`));
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function fakeChild(overrides: Partial<ChildProcess> = {}): ChildProcess & {
  killMock: ReturnType<typeof vi.fn>;
} {
  const killMock = vi.fn((_sig?: NodeJS.Signals) => {
    (child as { killed: boolean }).killed = true;
    return true;
  });
  const child = {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    killed: false,
    kill: killMock,
    ...overrides,
    killMock,
  };
  return child as unknown as ChildProcess & { killMock: ReturnType<typeof vi.fn> };
}

describe("agyProcessOptionsFor", () => {
  it("detaches on POSIX and hides console windows everywhere", () => {
    expect(agyProcessOptionsFor("darwin")).toEqual({ detached: true, windowsHide: true });
    expect(agyProcessOptionsFor("linux")).toEqual({ detached: true, windowsHide: true });
    expect(agyProcessOptionsFor("win32")).toEqual({ detached: false, windowsHide: true });
  });
});

describe("signalAgyProcess", () => {
  it("stops a process together with the helper it started", async () => {
    const parent = spawn(process.execPath, ["--input-type=module", "-e", PARENT_SCRIPT], {
      ...agyProcessOptions,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let helperPid: number | undefined;
    try {
      const parentExited = once(parent, "exit");
      const line = await readFirstLine(parent);
      helperPid = Number(line);
      expect(Number.isInteger(helperPid) && helperPid > 0).toBe(true);
      expect(isRunning(helperPid)).toBe(true);

      signalAgyProcess(parent, "SIGTERM");
      await parentExited;

      expect(await waitUntilGone(helperPid)).toBe(true);
    } finally {
      if (parent.exitCode === null && parent.signalCode === null) {
        signalAgyProcess(parent, "SIGKILL");
      }
      if (helperPid !== undefined && isRunning(helperPid)) {
        try {
          process.kill(helperPid, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }, 15_000);

  it("does nothing for a process that never started", async () => {
    const missing = spawn("antigravity-mcp-command-that-does-not-exist", [], {
      ...agyProcessOptions,
    });
    await once(missing, "error");
    expect(() => signalAgyProcess(missing, "SIGKILL")).not.toThrow();
  });

  describe("Windows platform branch", () => {
    it("invokes taskkill.exe from SystemRoot and deduplicates back-to-back shutdown signals", () => {
      const child = fakeChild({ pid: 9001 });
      const runTaskkill = vi.fn(() => 0);

      signalAgyProcess(child, "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "D:\\Windows" },
        runTaskkill,
      });
      signalAgyProcess(child, "SIGKILL", {
        platform: "win32",
        env: { SystemRoot: "D:\\Windows" },
        runTaskkill,
      });

      expect(runTaskkill).toHaveBeenCalledTimes(1);
      expect(runTaskkill).toHaveBeenCalledWith("D:\\Windows\\System32\\taskkill.exe", [
        "/PID",
        "9001",
        "/T",
        "/F",
      ]);
      expect(child.killMock).not.toHaveBeenCalled();
    });

    it("falls back to WINDIR and C:\\Windows when SystemRoot is unset or empty", () => {
      const runFromWindir = vi.fn(() => 0);
      signalAgyProcess(fakeChild({ pid: 101 }), "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "", WINDIR: "E:\\Win" },
        runTaskkill: runFromWindir,
      });
      expect(runFromWindir).toHaveBeenCalledWith("E:\\Win\\System32\\taskkill.exe", [
        "/PID",
        "101",
        "/T",
        "/F",
      ]);

      const runDefault = vi.fn(() => 0);
      signalAgyProcess(fakeChild({ pid: 102 }), "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "", WINDIR: "" },
        runTaskkill: runDefault,
      });
      expect(runDefault).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", [
        "/PID",
        "102",
        "/T",
        "/F",
      ]);
    });

    it("rejects relative, whitespace, drive-relative, and UNC SystemRoot values", () => {
      expect(resolveWindowsSystemRoot({ SystemRoot: "relative\\win", WINDIR: "E:\\Win" })).toBe(
        "E:\\Win",
      );
      expect(resolveWindowsSystemRoot({ SystemRoot: "   ", WINDIR: "\\Windows" })).toBe(
        "C:\\Windows",
      );
      expect(resolveWindowsSystemRoot({ SystemRoot: "\\\\evil\\share\\win" })).toBe("C:\\Windows");
      expect(resolveWindowsSystemRoot({ SystemRoot: "D:\\Windows\0extra" })).toBe("C:\\Windows");

      const runTaskkill = vi.fn(() => 0);
      signalAgyProcess(fakeChild({ pid: 103 }), "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "relative\\win", WINDIR: "\\\\attacker\\share" },
        runTaskkill,
      });
      expect(runTaskkill).toHaveBeenCalledWith("C:\\Windows\\System32\\taskkill.exe", [
        "/PID",
        "103",
        "/T",
        "/F",
      ]);
    });

    it("falls back to child.kill on taskkill failure and still allows SIGKILL escalation", () => {
      const child = fakeChild({ pid: 9002 });
      const runTaskkill = vi.fn(() => 128);

      signalAgyProcess(child, "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        runTaskkill,
      });
      expect(child.killed).toBe(true);
      expect(child.killMock).toHaveBeenCalledWith("SIGTERM");

      // Even though child.killed flipped true after fallback, SIGKILL escalation
      // must still run until exitCode/signalCode is set or taskkill succeeds.
      signalAgyProcess(child, "SIGKILL", {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        runTaskkill,
      });
      expect(runTaskkill).toHaveBeenCalledTimes(2);
      expect(child.killMock).toHaveBeenCalledWith("SIGKILL");
    });

    it("skips taskkill once the child has already exited", () => {
      const runTaskkill = vi.fn(() => 0);
      const exited = fakeChild({ pid: 9003, exitCode: 0 });
      const signalled = fakeChild({ pid: 9004, signalCode: "SIGTERM" });

      signalAgyProcess(exited, "SIGKILL", { platform: "win32", runTaskkill });
      signalAgyProcess(signalled, "SIGKILL", { platform: "win32", runTaskkill });

      expect(runTaskkill).not.toHaveBeenCalled();
      expect(exited.killMock).not.toHaveBeenCalled();
      expect(signalled.killMock).not.toHaveBeenCalled();
    });

    it("does not retry taskkill by PID once the leader exited, as the PID may be reused", () => {
      const child = fakeChild({ pid: 9005 });
      const runTaskkill = vi
        .fn<() => number | null>()
        .mockReturnValueOnce(128)
        .mockReturnValueOnce(0);

      // First signal: taskkill fails, fallback child.kill("SIGTERM") runs.
      signalAgyProcess(child, "SIGTERM", {
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        runTaskkill,
      });
      expect(runTaskkill).toHaveBeenCalledTimes(1);
      expect(child.killMock).toHaveBeenCalledWith("SIGTERM");

      // The leader exits: Windows may hand its PID to an unrelated process.
      (child as { exitCode: number | null }).exitCode = 1;

      // Escalation must not run taskkill /PID <pid> /T /F against that PID (PR #102 review).
      expect(
        signalAgyProcess(child, "SIGKILL", {
          platform: "win32",
          env: { SystemRoot: "C:\\Windows" },
          runTaskkill,
        }),
      ).toBe(false);
      expect(runTaskkill).toHaveBeenCalledTimes(1);
      expect(child.killMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("POSIX platform branch", () => {
    it("skips direct child.kill when the process group is already ESRCH", () => {
      const child = fakeChild({ pid: 7001 });
      const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
      const stopped = signalAgyProcess(child, "SIGTERM", {
        platform: "linux",
        killGroup: () => {
          throw esrch;
        },
        isAlive: () => false,
      });
      expect(child.killMock).not.toHaveBeenCalled();
      expect(stopped).toBe(true);
    });

    it("signals a live child that leads no group, and does not call it stopped", () => {
      const child = fakeChild({ pid: 7003 });
      const esrch = Object.assign(new Error("no such process"), { code: "ESRCH" });
      const stopped = signalAgyProcess(child, "SIGKILL", {
        platform: "linux",
        killGroup: () => {
          throw esrch;
        },
        isAlive: () => true,
      });
      expect(child.killMock).toHaveBeenCalledWith("SIGKILL");
      expect(stopped).toBe(false);
    });

    it("falls back to direct child.kill on non-ESRCH group errors", () => {
      const child = fakeChild({ pid: 7002 });
      const eperm = Object.assign(new Error("not permitted"), { code: "EPERM" });
      signalAgyProcess(child, "SIGTERM", {
        platform: "linux",
        killGroup: () => {
          throw eperm;
        },
      });
      expect(child.killMock).toHaveBeenCalledWith("SIGTERM");
    });
  });
});

describe("PR #102 review: runWithTreeTimeout reports what it really stopped", () => {
  function fakeChild(exitCode: number | null) {
    return Object.assign(new EventEmitter(), {
      pid: 4321,
      exitCode,
      signalCode: null,
      killed: false,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      kill: () => true,
    });
  }

  it("M4: a timeout after the Windows leader exited is unconfirmed, not a kill", async () => {
    const runTaskkill = vi.fn(() => 0);
    const child = fakeChild(0);
    const err = (await runWithTreeTimeout(
      "npm.cmd",
      [],
      { timeoutMs: 20 },
      {
        platform: "win32",
        runTaskkill,
        spawnFn: (() => child) as unknown as typeof spawn,
      },
    ).catch((e: unknown) => e)) as {
      code?: string;
      killed?: boolean;
      treeKillUnconfirmed?: boolean;
    };
    expect(err.code).toBe("ETIMEDOUT");
    expect(err.killed).toBe(false);
    expect(err.treeKillUnconfirmed).toBe(true);
    // M3: the exited leader's PID is never handed to taskkill.
    expect(runTaskkill).not.toHaveBeenCalled();
  });

  it("M4: a confirmed tree kill on timeout is still reported as killed", async () => {
    const runTaskkill = vi.fn(() => 0);
    const err = (await runWithTreeTimeout(
      "npm.cmd",
      [],
      { timeoutMs: 20 },
      {
        platform: "win32",
        runTaskkill,
        spawnFn: (() => fakeChild(null)) as unknown as typeof spawn,
      },
    ).catch((e: unknown) => e)) as { killed?: boolean; treeKillUnconfirmed?: boolean };
    expect(err.killed).toBe(true);
    expect(err.treeKillUnconfirmed).toBeUndefined();
    expect(runTaskkill).toHaveBeenCalledTimes(1);
  });

  it("C2: a buffer overflow reports whether the tree kill was confirmed, as a timeout does", async () => {
    for (const [exitCode, killed] of [
      [0, false],
      [null, true],
    ] as const) {
      const child = fakeChild(exitCode);
      const pending = runWithTreeTimeout(
        "npm.cmd",
        [],
        { maxBuffer: 4 },
        {
          platform: "win32",
          runTaskkill: () => 0,
          spawnFn: (() => child) as unknown as typeof spawn,
        },
      ).catch((e: unknown) => e);
      child.stdout.write("more than four bytes");
      const err = (await pending) as {
        code?: string;
        killed?: boolean;
        treeKillUnconfirmed?: boolean;
      };
      expect(err.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
      expect(err.killed).toBe(killed);
      expect(err.treeKillUnconfirmed).toBe(killed ? undefined : true);
    }
  });
});
