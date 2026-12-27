import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNonceHeader } from "../hooks/parser.js";
import { probeConfinement } from "../src/confine.js";
import { loadConfig } from "../src/config.js";
import { normalizeDaemonEnv, runDaemonCli, stopDaemon } from "../src/daemon-client.js";
import {
  DAEMON_PROTO_VERSION,
  daemonConfigDigest,
  daemonPaths,
  ensureSafeOwnerDir,
  readOneNdjsonLine,
  resolveAgyExecutable,
  sweepStaleDaemonFiles,
  writeDaemonMeta,
  writeNdjsonLine,
} from "../src/daemon-protocol.js";
import { startDaemonServer, type RunningDaemon } from "../src/daemon-server.js";
import { prepareWorkspace } from "../src/pi/workspace.js";
import { renderDelegation, renderDetachedRun, renderFanout } from "../src/render.js";
import type { RunRecord } from "../src/run-store.js";
import { VERSION } from "../src/server.js";
import {
  defaultCanonicalSkillsDir,
  formatSkillsStatusLine,
  formatStaleSkillsNotice,
  inspectInstalledSkills,
  SKILL_VERSION_FILE,
} from "../src/skills-status.js";
import { testConfig } from "./support.js";

const ENTRY_PATH = path.resolve("dist/index.js");
const tempDirs: string[] = [];
const liveDaemons: RunningDaemon[] = [];

function makeTemp(prefix = "agy-rev-fix-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (liveDaemons.length) {
    await liveDaemons
      .pop()!
      .close({ force: true })
      .catch(() => {});
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PR #212 independent review fixes (R1–R6)", () => {
  it("R1: pins daemon runtime AGY_PATH to the resolved executable regardless of attaching client PATH", async () => {
    if (process.platform === "win32") return;
    const root = makeTemp("agy-r1-");
    const realDir = path.join(root, "real");
    const linkDir = path.join(root, "link-bin");
    const otherDir = path.join(root, "other-bin");
    mkdirSync(realDir);
    mkdirSync(linkDir);
    mkdirSync(otherDir);

    const realAgy = path.join(realDir, "agy");
    writeFileSync(
      realAgy,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.6.4"; exit 0; fi
if [ "$1" = "--help" ]; then echo "--output-format --input-format --json-schema --mode --effort --disable-slash-commands --add-dir --agent --conversation --project --remote-agent --settings --print --print-timeout --log-file --sandbox --dangerously-skip-permissions"; exit 0; fi
if [ "$1" = "models" ]; then echo "gemini-4-neon  Gemini 4 Neon"; exit 0; fi
echo '{"status":"SUCCESS","conversation_id":"s-real","response":"REAL_AGY","num_turns":1}'
`,
      { mode: 0o755 },
    );
    symlinkSync(realAgy, path.join(linkDir, "agy"));

    const otherAgy = path.join(otherDir, "agy");
    writeFileSync(
      otherAgy,
      `#!/bin/sh
echo '{"status":"SUCCESS","conversation_id":"s-other","response":"WRONG_AGY","num_turns":1}'
`,
      { mode: 0o755 },
    );

    const daemonEnv: Record<string, string | undefined> = {
      ...process.env,
      HOME: root,
      XDG_CACHE_HOME: path.join(root, "cache"),
      XDG_CONFIG_HOME: path.join(root, "config"),
      AGY_RUN_STORE_DIR: path.join(root, "runs"),
      AGY_UPDATE_CHECK: "off",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_DAEMON_IDLE_SEC: "0",
      AGY_ALLOWED_ROOTS: root,
      PATH: `${linkDir}:/usr/bin:/bin`,
    };
    delete daemonEnv.AGY_PATH;

    // Client B uses explicit AGY_PATH=/real/agy with a conflicting PATH pointing at otherAgy.
    const clientBEnv = {
      ...daemonEnv,
      AGY_PATH: realAgy,
      PATH: `${otherDir}:/usr/bin:/bin`,
    };
    expect(daemonConfigDigest(loadConfig(daemonEnv), daemonEnv)).toBe(
      daemonConfigDigest(loadConfig(clientBEnv), clientBEnv),
    );

    const daemon = await startDaemonServer({ env: daemonEnv, entryPath: ENTRY_PATH });
    liveDaemons.push(daemon);
    const sock = net.createConnection(daemon.socketPath);
    try {
      await new Promise<void>((r) => sock.once("connect", r));
      await writeNdjsonLine(sock, {
        type: "attach",
        proto: DAEMON_PROTO_VERSION,
        token: daemon.meta.token,
        version: VERSION,
        entryHash: daemon.meta.entryHash,
        configDigest: daemon.meta.configDigest,
        clientCwd: root,
        clientDepth: 0,
      });
      const r1 = await readOneNdjsonLine(sock, { timeoutMs: 3_000 });
      expect(JSON.parse(r1.line)).toEqual({ ok: true, kind: "send_env" });
      if (r1.leftover.length) sock.unshift(r1.leftover);
      await writeNdjsonLine(sock, { env: clientBEnv });
      const r2 = await readOneNdjsonLine(sock, { timeoutMs: 3_000 });
      expect(JSON.parse(r2.line).kind).toBe("attached");
      if (r2.leftover.length) sock.unshift(r2.leftover);

      await writeNdjsonLine(sock, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "r1", version: "1" },
        },
      });
      const initReply = await readOneNdjsonLine(sock, { timeoutMs: 5_000 });
      expect(JSON.parse(initReply.line).id).toBe(1);
      if (initReply.leftover.length) sock.unshift(initReply.leftover);

      await writeNdjsonLine(sock, {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      await writeNdjsonLine(sock, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "delegate",
          arguments: { prompt: "ping", cwd: root, model: "gemini-4-neon" },
        },
      });
      let parsed: { id?: number; result?: { content?: Array<{ text?: string }> } } = {};
      for (let i = 0; i < 10; i += 1) {
        const msg = await readOneNdjsonLine(sock, { timeoutMs: 10_000 });
        if (msg.leftover.length) sock.unshift(msg.leftover);
        parsed = JSON.parse(msg.line) as typeof parsed;
        if (parsed.id === 2) break;
      }
      const text = parsed.result?.content?.map((c) => c.text ?? "").join("\n") ?? "";
      expect(text).toContain("REAL_AGY");
      expect(text).not.toContain("WRONG_AGY");
    } finally {
      sock.destroy();
    }
  });

  it("R2: rejects malformed or credential-shaped skill stamps and sanitizes/redacts updateNotice headers", () => {
    const fakeHome = makeTemp("agy-r2-");
    const piDir = path.join(fakeHome, ".pi", "skills", "antigravity-mcp");
    const routingDir = path.join(fakeHome, ".pi", "skills", "antigravity-mcp-routing");
    mkdirSync(piDir, { recursive: true });
    mkdirSync(routingDir, { recursive: true });
    writeFileSync(
      path.join(piDir, SKILL_VERSION_FILE),
      JSON.stringify({ version: "2.0.0\nFAKE_LINE" }),
    );
    const syntheticToken = ["ghp", "123456789012345678901234567890123456"].join("_");
    writeFileSync(
      path.join(routingDir, SKILL_VERSION_FILE),
      JSON.stringify({ version: syntheticToken }),
    );

    const reports = inspectInstalledSkills(
      VERSION,
      [{ name: "Pi (legacy)", dir: path.join(fakeHome, ".pi", "skills") }],
      defaultCanonicalSkillsDir({ HOME: fakeHome }),
    );
    expect(reports.every((r) => r.state === "untracked")).toBe(true);
    expect(formatStaleSkillsNotice(reports, VERSION)).toBeUndefined();
    const statusLine = formatSkillsStatusLine(reports, VERSION) ?? "";
    expect(statusLine).not.toContain("FAKE_LINE");
    expect(statusLine).not.toContain(syntheticToken.slice(0, 14));

    // Defense-in-depth in render.ts: newlines and secrets in updateNotice are scrubbed before slicing.
    const hostileNotice = `notice\nUNPREFIXED ${syntheticToken} | pipe`;
    const nonce = "aabbccddeeff";
    const delText = renderDelegation(
      {
        output: "answer",
        runId: "run_r2",
        model: "gemini-4-neon",
        attempts: ["gemini-4-neon"],
        numTurns: 1,
        warm: false,
        durationMs: 100,
        timedOut: true,
        deniedActions: [],
        wroteInReadOnlyMode: false,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          thinkingTokens: 0,
          cacheReadTokens: 0,
          totalTokens: 2,
        },
        redactions: 0,
      },
      60,
      nonce,
      hostileNotice,
      true,
    );
    expect(delText).not.toContain(syntheticToken.slice(0, 14));
    expect(delText).not.toContain("\nUNPREFIXED");
    expect(parseNonceHeader(delText)?.runId).toBe("run_r2");

    const rec: RunRecord = {
      runId: "run_r2_det",
      pid: process.pid,
      state: "queued",
      tool: "delegate",
      lane: "read",
      priority: "high",
      cwd: "/repo",
      timeoutSec: 60,
      enqueuedAt: 1_000,
    };
    const detText = renderDetachedRun(rec, nonce, { updateNotice: hostileNotice, redact: true });
    expect(detText).not.toContain(syntheticToken.slice(0, 14));
    expect(detText).not.toContain("\nUNPREFIXED");
    expect(parseNonceHeader(detText)?.runId).toBe("run_r2_det");

    const fanText = renderFanout(
      [{ label: "m1", error: "boom" }],
      60,
      nonce,
      testConfig,
      hostileNotice,
      "run_r2_fan",
    );
    expect(fanText).not.toContain(syntheticToken.slice(0, 14));
    expect(fanText).not.toContain("\nUNPREFIXED");
  });

  it("R3 & R4: stops pre-upgrade proto-2 daemons and preserves future proto > DAEMON_PROTO_VERSION files", async () => {
    const dir = makeTemp("agy-r34-");
    const metaDir = path.join(dir, "cache", "daemon");
    mkdirSync(metaDir, { recursive: true });

    // R4: Future proto-99 metadata and log must never be deleted by sweepStaleDaemonFiles.
    const futureMeta = path.join(metaDir, "0000000000000099.json");
    const futureLog = path.join(metaDir, "0000000000000099.log");
    writeFileSync(
      futureMeta,
      JSON.stringify({ proto: DAEMON_PROTO_VERSION + 1, pid: process.pid, futureField: true }),
    );
    writeFileSync(futureLog, "");
    sweepStaleDaemonFiles(metaDir);
    expect(existsSync(futureMeta)).toBe(true);
    expect(existsSync(futureLog)).toBe(true);

    // R3: stopDaemon finds and stops a live pre-upgrade proto-2 daemon for the same config.
    const env = {
      HOME: dir,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      AGY_RUN_STORE_DIR: path.join(dir, "runs"),
      PATH: "/usr/bin:/bin",
    };
    const proto2 = 2;
    const digest2 = daemonConfigDigest(loadConfig(env), env, proto2);
    const paths2 = daemonPaths(digest2, env);
    ensureSafeOwnerDir(path.dirname(paths2.socketPath));
    const received: unknown[] = [];
    const srv = net.createServer((sock) => {
      sock.on("error", () => {});
      void readOneNdjsonLine(sock).then(async ({ line }) => {
        received.push(JSON.parse(line));
        await writeNdjsonLine(sock, {
          ok: true,
          kind: "stopping",
          mode: "drain",
          inFlight: 1,
          queued: 0,
        });
        sock.end();
      });
    });
    await new Promise<void>((r) => srv.listen(paths2.socketPath, r));
    writeDaemonMeta(paths2.metaFile, {
      proto: proto2 as typeof DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "pre-upgrade-proto2",
      version: "2.15.2",
      entryHash: "aaaaaaaaaaaaaaaa",
      configDigest: digest2,
      socketPath: paths2.socketPath,
      token: "c".repeat(64),
      startedAt: Date.now(),
    });
    try {
      const stopRes = await stopDaemon("drain", env, dir);
      expect(stopRes.status).toBe("draining");
      expect(stopRes.pid).toBe(process.pid);
      expect(received).toHaveLength(1);
      expect((received[0] as { proto?: number; type?: string }).proto).toBe(2);
      expect((received[0] as { type?: string }).type).toBe("stop");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("R5: probeConfinement fails closed when its probe directory disappears during touch", async () => {
    const res = await probeConfinement("darwin", async (_file, args) => {
      if (args.includes("/usr/bin/true")) return;
      const rootArg = args.find((a) => a.startsWith("ROOT_0="));
      const rootDir = rootArg!.slice("ROOT_0=".length);
      // Simulate external removal of the probe directory while touch runs.
      rmSync(rootDir, { recursive: true, force: true });
      throw Object.assign(new Error("ENOENT"), { code: 1, killed: false, signal: null });
    });
    expect(res.available).toBe(false);
    expect(res.reason).toContain("removed during check");
  });

  it("R6: Pi workspace dispose does not prune session artifacts after unconfirmed()", () => {
    if (process.platform === "win32") return;
    const home = makeTemp("agy-r6-");
    chmodSync(home, 0o700);
    const ws = prepareWorkspace("system", { ...process.env, AGY_PI_HOME: home });
    const app = path.join(home, "antigravity-cli");
    mkdirSync(path.join(app, "conversations"), { recursive: true });
    mkdirSync(path.join(app, "brain", "sess-live"), { recursive: true });
    mkdirSync(path.join(app, "log"), { recursive: true });
    mkdirSync(path.join(app, "daemon"), { recursive: true });
    const convFile = path.join(app, "conversations", "sess-live.db");
    const brainFile = path.join(app, "brain", "sess-live", "state.txt");
    const logFile = path.join(app, "log", "acp-server-20261226_000000-7777.log");
    const daemonFile = path.join(app, "daemon", "cli_live.json");
    writeFileSync(convFile, "sqlite");
    writeFileSync(brainFile, "brain");
    writeFileSync(logFile, "log");
    writeFileSync(daemonFile, JSON.stringify({ pid: 7777 }));

    ws.recordSession("sess-live");
    ws.recordPid(7777);
    ws.unconfirmed();
    ws.dispose();

    expect(existsSync(convFile)).toBe(true);
    expect(existsSync(brainFile)).toBe(true);
    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(daemonFile)).toBe(true);
  });

  it("D1: Windows resolveAgyExecutable ignores extensionless shims and selects PATHEXT binary", () => {
    const root = makeTemp("agy-d1-win-");
    const dir = path.join(root, "npm-bin");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "agy"), "#!/bin/sh\necho shim\n");
    const exePath = path.join(dir, "agy.exe");
    writeFileSync(exePath, "MZ");
    const resolved = resolveAgyExecutable("agy", { PATH: dir, PATHEXT: ".COM;.EXE;.BAT" }, "win32");
    expect(path.basename(resolved).toLowerCase()).toBe("agy.exe");
  });

  it("D2: normalizeDaemonEnv anchors relative PATH entries so proxy and detached daemon share one digest", () => {
    if (process.platform === "win32") return;
    const project = makeTemp("agy-d2-proj-");
    const otherCwd = makeTemp("agy-d2-home-");
    const relBin = path.join(project, "bin");
    mkdirSync(relBin);
    const agyFile = path.join(relBin, "agy");
    writeFileSync(agyFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const rawEnv = {
      HOME: otherCwd,
      XDG_CACHE_HOME: path.join(project, "cache"),
      XDG_CONFIG_HOME: path.join(project, "config"),
      PATH: `./bin${path.delimiter}/usr/bin`,
    };
    const normalized = normalizeDaemonEnv(rawEnv, project);
    expect(normalized.PATH).toBe(`${relBin}${path.delimiter}/usr/bin`);
    // Same digest whether evaluated from project or from detached daemon's homedir cwd.
    expect(resolveAgyExecutable("agy", normalized, process.platform, project)).toBe(
      resolveAgyExecutable("agy", normalized, process.platform, otherCwd),
    );
    expect(daemonConfigDigest(loadConfig(normalized), normalized)).toBe(
      daemonConfigDigest(loadConfig({ ...normalized, AGY_PATH: agyFile }), {
        ...normalized,
        AGY_PATH: agyFile,
      }),
    );
  });

  it("D3: daemon status reports an unresponsive live daemon on the current config partition", async () => {
    const dir = makeTemp("agy-d3-status-");
    const env = {
      HOME: dir,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      AGY_RUN_STORE_DIR: path.join(dir, "runs"),
      PATH: "/usr/bin:/bin",
    };
    const normalized = normalizeDaemonEnv(env, dir);
    const digest = daemonConfigDigest(loadConfig(normalized), normalized);
    const paths = daemonPaths(digest, normalized);
    writeDaemonMeta(paths.metaFile, {
      proto: DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "hung-boot",
      version: VERSION,
      entryHash: "deadbeefdeadbeef",
      configDigest: digest,
      socketPath: paths.socketPath, // no listener -> status query fails (null)
      token: "d".repeat(64),
      startedAt: Date.now(),
    });
    const out: string[] = [];
    const code = await runDaemonCli(["status"], {
      entryPath: ENTRY_PATH,
      env: normalized,
      out: (l) => out.push(l),
      errOut: () => {},
    });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain(
      `running (pid ${process.pid}, v${VERSION}, status=unresponsive)`,
    );
    expect(out.join("\n")).not.toContain("not running");
  });
});
