import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNonceHeader } from "../hooks/parser.js";
import { probeConfinement } from "../src/confine.js";
import { loadConfig } from "../src/config.js";
import {
  connectOrStartDaemon,
  inspectDaemonPartitions,
  normalizeDaemonEnv,
  runDaemonCli,
  stopDaemon,
} from "../src/daemon-client.js";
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
import type { Delegator } from "../src/delegation.js";
import { prepareWorkspace, pruneSessionArtifacts } from "../src/pi/workspace.js";
import { renderDelegation, renderDetachedRun, renderFanout } from "../src/render.js";
import type { RunRecord } from "../src/run-store.js";
import { sweepStaleLogs } from "../src/runner-args.js";
import { VERSION } from "../src/server.js";
import { createToolHandler } from "../src/server-handlers.js";
import {
  defaultCanonicalSkillsDir,
  formatSkillsStatusLine,
  formatStaleSkillsNotice,
  inspectInstalledSkills,
  SKILL_VERSION_FILE,
} from "../src/skills-status.js";
import { TOOLS } from "../src/tools.js";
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

  it("CR1 & CR7: installer retains Cursor when Claude plugin shares dir and honors USERPROFILE when HOME is unset", () => {
    const installScript = path.resolve("scripts/install-skills.mjs");
    // CR1: CLAUDE_CONFIG_DIR=$HOME/.cursor with active Claude plugin skips Claude Code but retains Cursor.
    const home1 = makeTemp("agy-cr1-");
    const cursorDir = path.join(home1, ".cursor");
    mkdirSync(path.join(cursorDir, "plugins"), { recursive: true });
    writeFileSync(
      path.join(cursorDir, "plugins", "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: { "antigravity-mcp@pymodel-antigravity-mcp": [{ scope: "user" }] },
      }),
    );
    writeFileSync(
      path.join(cursorDir, "settings.json"),
      JSON.stringify({ enabledPlugins: { "antigravity-mcp@pymodel-antigravity-mcp": true } }),
    );
    const out1 = execFileSync(process.execPath, [installScript, "--list"], {
      env: {
        ...process.env,
        HOME: home1,
        CLAUDE_CONFIG_DIR: cursorDir,
        CODEX_HOME: path.join(home1, ".no-codex"),
      },
      encoding: "utf8",
    });
    expect(out1).toContain("Skipped Claude Code");
    expect(out1).toContain(`${path.join(cursorDir, "skills")} (Cursor)`);

    // CR7: When HOME is unset, installer falls back to USERPROFILE just like skills-status inspection.
    const profileHome = makeTemp("agy-cr7-");
    mkdirSync(path.join(profileHome, ".cursor"), { recursive: true });
    const envNoHome: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: profileHome };
    delete envNoHome.HOME;
    delete envNoHome.CLAUDE_CONFIG_DIR;
    delete envNoHome.CODEX_HOME;
    delete envNoHome.XDG_CONFIG_HOME;
    const out7 = execFileSync(process.execPath, [installScript, "--list"], {
      env: envNoHome,
      encoding: "utf8",
    });
    expect(out7).toContain(path.join(profileHome, ".agents", "skills"));
    expect(out7).toContain(`${path.join(profileHome, ".cursor", "skills")} (Cursor)`);
  });

  it("CR2: stopDaemon preserves original relative PATH for pre-upgrade proto-2 digest lookups", async () => {
    const dir = makeTemp("agy-cr2-relpath-");
    const relPath = `./bin${path.delimiter}/usr/bin`;
    const env = {
      HOME: dir,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      AGY_RUN_STORE_DIR: path.join(dir, "runs"),
      PATH: relPath,
    };
    // Pre-upgrade proto-2 daemon hashed literal relative PATH.
    const digest2 = daemonConfigDigest(loadConfig(env), env, 2);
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
      proto: 2 as typeof DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "pre-upgrade-relpath",
      version: "2.15.2",
      entryHash: "bbbbbbbbbbbbbbbb",
      configDigest: digest2,
      socketPath: paths2.socketPath,
      token: "e".repeat(64),
      startedAt: Date.now(),
    });
    try {
      const res = await stopDaemon("drain", env, dir);
      expect(res.status).toBe("draining");
      expect(res.pid).toBe(process.pid);
      expect(received).toHaveLength(1);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("CR3: sweepStaleDaemonFiles serializes removals behind the partition startup lock", () => {
    const dir = makeTemp("agy-cr3-lock-");
    const metaDir = path.join(dir, "daemon");
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    const sockDir = path.join(dir, `agy-${process.getuid?.() ?? 0}`);
    mkdirSync(sockDir, { recursive: true, mode: 0o700 });
    const key16 = "1111111111111111";
    const metaFile = path.join(metaDir, `${key16}.json`);
    const logFile = path.join(metaDir, `${key16}.log`);
    const lockDir = path.join(metaDir, `${key16}.lock`);
    const sockFile = path.join(sockDir, "111111111111.sock");
    writeFileSync(sockFile, "");
    writeFileSync(logFile, "");
    writeDaemonMeta(metaFile, {
      proto: DAEMON_PROTO_VERSION,
      pid: 999_999_993,
      bootId: "dead-boot",
      version: VERSION,
      entryHash: "aaaaaaaaaaaaaaaa",
      configDigest: "1".repeat(64),
      socketPath: sockFile,
      token: "f".repeat(64),
      startedAt: Date.now() - 10_000,
    });
    // Hold the partition startup lock (even with an old timestamp): sweep must skip.
    mkdirSync(lockDir, { mode: 0o700 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockDir, oldTime, oldTime);
    expect(sweepStaleDaemonFiles(metaDir)).toBe(0);
    expect(existsSync(metaFile)).toBe(true);
    expect(existsSync(logFile)).toBe(true);
    expect(existsSync(sockFile)).toBe(true);

    // Once released, sweep acquires lock, removes stale files, and releases lock.
    rmSync(lockDir, { recursive: true, force: true });
    expect(sweepStaleDaemonFiles(metaDir)).toBeGreaterThanOrEqual(2);
    expect(existsSync(metaFile)).toBe(false);
    expect(existsSync(logFile)).toBe(false);
    if (process.platform !== "win32") expect(existsSync(sockFile)).toBe(false);
    expect(existsSync(lockDir)).toBe(false);
  });

  it("CR4: pruneSessionArtifacts refuses to traverse symlinked artifact parent directories", () => {
    if (process.platform === "win32") return;
    const root = makeTemp("agy-cr4-symlink-");
    const home = path.join(root, "pi-home");
    const app = path.join(home, "antigravity-cli");
    const external = path.join(root, "external-target");
    mkdirSync(app, { recursive: true });
    mkdirSync(path.join(external, "brain", "sess-a"), { recursive: true });
    mkdirSync(path.join(external, "conversations"), { recursive: true });
    mkdirSync(path.join(external, "implicit"), { recursive: true });
    const extBrainFile = path.join(external, "brain", "sess-a", "keep.txt");
    const extConvFile = path.join(external, "conversations", "sess-a.db");
    const extImplicitFile = path.join(external, "implicit", "sess-a.pb");
    writeFileSync(extBrainFile, "keep");
    writeFileSync(extConvFile, "keep");
    writeFileSync(extImplicitFile, "keep");
    symlinkSync(path.join(external, "brain"), path.join(app, "brain"));
    symlinkSync(path.join(external, "conversations"), path.join(app, "conversations"));
    symlinkSync(path.join(external, "implicit"), path.join(app, "implicit"));

    pruneSessionArtifacts(home, "sess-a");
    expect(existsSync(extBrainFile)).toBe(true);
    expect(existsSync(extConvFile)).toBe(true);
    expect(existsSync(extImplicitFile)).toBe(true);
  });

  it("CR5: sweepStaleLogs preserves legacy probe directories whose probe entry is a subdirectory", () => {
    if (process.platform === "win32" || !process.getuid) return;
    const tmp = makeTemp("agy-cr5-probe-");
    const uid = process.getuid();
    const oldTime = new Date(Date.now() - 10 * 60_000);

    const dirWithProbeSubdir = path.join(tmp, "agy-confine-probe-dir1");
    mkdirSync(path.join(dirWithProbeSubdir, "probe"), { recursive: true });
    const keepFile = path.join(dirWithProbeSubdir, "probe", "keep.txt");
    writeFileSync(keepFile, "precious");
    utimesSync(dirWithProbeSubdir, oldTime, oldTime);

    const dirWithProbeFile = path.join(tmp, "agy-confine-probe-file1");
    mkdirSync(dirWithProbeFile, { recursive: true });
    writeFileSync(path.join(dirWithProbeFile, "probe"), "");
    utimesSync(dirWithProbeFile, oldTime, oldTime);

    sweepStaleLogs(tmp, () => uid, Date.now());
    expect(existsSync(keepFile)).toBe(true);
    expect(existsSync(dirWithProbeFile)).toBe(false);
  });

  it("CR6 & Arch2: defers one-time skills notice on terminal saved replay and qualifies external run ownership", async () => {
    const delegateTool = TOOLS.find((t) => t.name === "delegate")!;
    let noticeDelivered = false;
    const completedSaved: RunRecord = {
      runId: "run_saved_done",
      pid: process.pid,
      bootId: "other-boot",
      state: "completed",
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 60,
      enqueuedAt: 1_000,
      startedAt: 1_100,
      finishedAt: 1_500,
      output: "done",
    };
    const runningExternal: RunRecord = {
      runId: "run_saved_ext",
      pid: 42424,
      bootId: "direct-stdio-boot",
      state: "running",
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 60,
      enqueuedAt: 1_000,
      startedAt: 1_100,
    };
    const runningOwned: RunRecord = {
      ...runningExternal,
      runId: "run_saved_owned",
      pid: process.pid,
      bootId: "daemon-boot-1",
    };
    const dispatches = [
      { kind: "saved" as const, record: completedSaved, deduplicated: true as const },
      { kind: "saved" as const, record: runningExternal, deduplicated: true as const },
      { kind: "saved" as const, record: runningOwned, deduplicated: true as const },
    ];
    let idx = 0;
    const fakeDelegator = {
      dispatch: async () => dispatches[idx++]!,
      recentRuns: () => [],
      peekRun: () => undefined,
      waitForRun: async (id: string) =>
        [completedSaved, runningExternal, runningOwned].find((r) => r.runId === id),
    } as unknown as Delegator;

    const handler = createToolHandler(delegateTool, testConfig, fakeDelegator, {
      daemonInfo: () => ({
        mode: "daemon",
        pid: process.pid,
        bootId: "daemon-boot-1",
        clients: 1,
        idleSec: 300,
        startedAt: 1_000,
      }),
      consumeSkillsNotice: () => {
        if (noticeDelivered) return undefined;
        noticeDelivered = true;
        return "skills stale: run antigravity-mcp-install-skills";
      },
    });

    const textOf = (res: Awaited<ReturnType<typeof handler>>): string => {
      if (!("content" in res) || !Array.isArray(res.content)) return "";
      const first = res.content[0] as { type?: string; text?: string } | undefined;
      return first?.type === "text" && typeof first.text === "string" ? first.text : "";
    };

    // 1. Terminal saved-run replay must NOT consume the pending notice.
    const r1 = await handler({ prompt: "hi", cwd: "/repo" });
    expect(noticeDelivered).toBe(false);
    expect(textOf(r1)).not.toContain("skills stale");

    // 2. Non-terminal saved run owned by another process consumes notice and must NOT promise daemon hosting.
    const r2 = await handler({ prompt: "hi", cwd: "/repo", background: true });
    const text2 = textOf(r2);
    expect(noticeDelivered).toBe(true);
    expect(text2).toContain("skills stale");
    expect(text2).toContain("Running in another antigravity-mcp process (pid 42424)");
    expect(text2).not.toContain("Hosted by the shared antigravity-mcp daemon");

    // 3. Non-terminal saved run owned by THIS daemon still renders the daemon-hosted banner.
    const r3 = await handler({ prompt: "hi", cwd: "/repo", background: true });
    const text3 = textOf(r3);
    expect(text3).toContain("Hosted by the shared antigravity-mcp daemon");
  });

  it("Arch3: daemon status and stop --all report newer-protocol partitions and directory read failures", async () => {
    const dir = makeTemp("agy-arch3-");
    const env = {
      HOME: dir,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      AGY_RUN_STORE_DIR: path.join(dir, "runs"),
      PATH: "/usr/bin:/bin",
    };
    const metaDir = path.join(dir, "cache", "antigravity-mcp", "daemon");
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      path.join(metaDir, "0000000000000099.json"),
      JSON.stringify({
        proto: DAEMON_PROTO_VERSION + 1,
        pid: process.pid,
        version: "9.0.0",
      }),
    );

    const inv = await inspectDaemonPartitions(env, dir);
    expect(inv.unsupported).toHaveLength(1);
    expect(inv.unsupported[0]?.proto).toBe(DAEMON_PROTO_VERSION + 1);

    const statusOut: string[] = [];
    const statusCode = await runDaemonCli(["status"], {
      entryPath: ENTRY_PATH,
      env,
      out: (l) => statusOut.push(l),
      errOut: () => {},
    });
    expect(statusCode).toBe(0);
    expect(statusOut.join("\n")).toContain(`unsupported protocol v${DAEMON_PROTO_VERSION + 1}`);
    expect(statusOut.join("\n")).not.toMatch(/daemon: not running$/m);

    const stopOut: string[] = [];
    const stopErr: string[] = [];
    const stopCode = await runDaemonCli(["stop", "--all"], {
      entryPath: ENTRY_PATH,
      env,
      out: (l) => stopOut.push(l),
      errOut: (l) => stopErr.push(l),
    });
    expect(stopCode).toBe(1);
    expect(stopErr.join("\n")).toContain("cannot stop unsupported protocol");
    expect(stopOut.join("\n")).not.toContain("No running daemons");

    // Non-ENOENT directory read failure (metaDir is a regular file -> ENOTDIR) fails closed.
    const badCache = path.join(dir, "bad-cache");
    mkdirSync(path.join(badCache, "antigravity-mcp"), { recursive: true });
    writeFileSync(path.join(badCache, "antigravity-mcp", "daemon"), "not-a-dir");
    const badEnv = { ...env, XDG_CACHE_HOME: badCache };
    const badErr: string[] = [];
    expect(
      await runDaemonCli(["stop", "--all"], {
        entryPath: ENTRY_PATH,
        env: badEnv,
        out: () => {},
        errOut: (l) => badErr.push(l),
      }),
    ).toBe(1);
    expect(badErr.join("\n")).toContain("failed to inspect daemon directory");
  });

  it("CR2-1 & CR2-Arch1: attaching to existing proto-3 daemon retires caller's legacy proto-2 daemon and foreground start honors lock", async () => {
    const dir = makeTemp("agy-cr2-attach-");
    const binA = path.join(dir, "binA");
    const binB = path.join(dir, "binB");
    mkdirSync(binA);
    mkdirSync(binB);
    const agyA = path.join(binA, "agy");
    writeFileSync(agyA, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const envA = {
      ...process.env,
      HOME: dir,
      XDG_CACHE_HOME: path.join(dir, "cache"),
      XDG_CONFIG_HOME: path.join(dir, "config"),
      AGY_RUN_STORE_DIR: path.join(dir, "runs"),
      AGY_UPDATE_CHECK: "off",
      AGY_READ_ONLY_ENFORCEMENT: "off",
      AGY_DAEMON_IDLE_SEC: "0",
      PATH: `${binA}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    const envB = {
      ...envA,
      PATH: `${binB}${path.delimiter}${binA}${path.delimiter}${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
    // Start a proto-3 daemon under envA (foreground start acquires & releases startup lock).
    const daemon3 = await startDaemonServer({ env: envA, entryPath: ENTRY_PATH });
    liveDaemons.push(daemon3);
    expect(existsSync(daemonPaths(daemon3.meta.configDigest, envA).lockDir)).toBe(false);

    // Register a mock pre-upgrade proto-2 daemon under envB's distinct literal PATH.
    const normB = normalizeDaemonEnv(envB, dir);
    const digest2B = daemonConfigDigest(loadConfig(normB), envB, 2);
    const paths2B = daemonPaths(digest2B, normB);
    ensureSafeOwnerDir(path.dirname(paths2B.socketPath));
    let retireCount = 0;
    const srv2 = net.createServer((sock) => {
      sock.on("error", () => {});
      void readOneNdjsonLine(sock).then(async ({ line }) => {
        const msg = JSON.parse(line) as { type?: string; proto?: number };
        if (msg.type === "attach" && msg.proto === 2) retireCount += 1;
        await writeNdjsonLine(sock, { ok: false, code: "version_mismatch_idle", message: "bye" });
        sock.end();
      });
    });
    await new Promise<void>((r) => srv2.listen(paths2B.socketPath, r));
    writeDaemonMeta(paths2B.metaFile, {
      proto: 2 as typeof DAEMON_PROTO_VERSION,
      pid: process.pid,
      bootId: "proto2-b",
      version: "2.15.2",
      entryHash: "cccccccccccccccc",
      configDigest: digest2B,
      socketPath: paths2B.socketPath,
      token: "g".repeat(64),
      startedAt: Date.now(),
    });
    try {
      const attached = await connectOrStartDaemon({ env: envB, entryPath: ENTRY_PATH });
      attached.socket.destroy();
      expect(attached.bootId).toBe(daemon3.meta.bootId);
      const deadline = Date.now() + 2_000;
      while (retireCount === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(retireCount).toBe(1);
      // A second attach from the same PATH must NOT notify the legacy daemon again.
      const attachedAgain = await connectOrStartDaemon({ env: envB, entryPath: ENTRY_PATH });
      attachedAgain.socket.destroy();
      await new Promise((r) => setTimeout(r, 80));
      expect(retireCount).toBe(1);
    } finally {
      await new Promise<void>((r) => srv2.close(() => r()));
    }
  });

  it("CR2-2: formatStaleSkillsNotice bounds version list so install command survives 500-char header cap", () => {
    const reports = Array.from({ length: 12 }, (_, i) => ({
      target: `Agent${i}`,
      skill: "antigravity-mcp",
      state: "stale" as const,
      installedVersion: `2.15.${i}-prerelease.longbuildidentifier.${i}`,
    }));
    const notice = formatStaleSkillsNotice(reports, "2.16.0")!;
    expect(notice.length).toBeLessThan(300);
    expect(notice).toContain("+9 more");
    expect(notice).toContain("antigravity-mcp-install-skills");
    const rec: RunRecord = {
      runId: "run_cr2_2",
      pid: process.pid,
      state: "queued",
      tool: "delegate",
      lane: "read",
      priority: "normal",
      cwd: "/repo",
      timeoutSec: 60,
      enqueuedAt: 1_000,
    };
    expect(renderDetachedRun(rec, "nonce1", { updateNotice: notice })).toContain(
      "antigravity-mcp-install-skills",
    );
  });

  it("CR2-Arch2 & CR2-Arch4: sweep rejects foreign socket paths & writable metaDir, and Pi pruning skips live recycled PIDs", async () => {
    if (process.platform === "win32") return;
    const dir = makeTemp("agy-cr2-sec-");
    const metaDir = path.join(dir, "cache", "antigravity-mcp", "daemon");
    mkdirSync(metaDir, { recursive: true, mode: 0o700 });
    const foreignSock = path.join(dir, "other-app.sock");
    writeFileSync(foreignSock, "keep");
    writeDaemonMeta(path.join(metaDir, "2222222222222222.json"), {
      proto: DAEMON_PROTO_VERSION,
      pid: 999_999_994,
      bootId: "dead-foreign",
      version: VERSION,
      entryHash: "aaaaaaaaaaaaaaaa",
      configDigest: "2".repeat(64),
      socketPath: foreignSock,
      token: "h".repeat(64),
      startedAt: Date.now() - 10_000,
    });
    sweepStaleDaemonFiles(metaDir);
    expect(existsSync(foreignSock)).toBe(true);

    // Group/world-writable daemon dir is rejected by inspectDaemonPartitions without sweeping.
    chmodSync(metaDir, 0o777);
    const inv = await inspectDaemonPartitions(
      { HOME: dir, XDG_CACHE_HOME: path.join(dir, "cache"), PATH: "/usr/bin:/bin" },
      dir,
    );
    expect(inv.readError).toContain("group/world-writable");
    chmodSync(metaDir, 0o700);

    // Arch4: Pi pruneSessionArtifacts skips PID-matched files when childPid belongs to a live process.
    const piHome = path.join(dir, "pi-home");
    const app = path.join(piHome, "antigravity-cli");
    mkdirSync(path.join(app, "log"), { recursive: true });
    mkdirSync(path.join(app, "daemon"), { recursive: true });
    const liveLog = path.join(app, "log", `acp-server-20261226-${process.pid}.log`);
    const liveReg = path.join(app, "daemon", "cli_recycled.json");
    writeFileSync(liveLog, "live");
    writeFileSync(liveReg, JSON.stringify({ pid: process.pid }));
    pruneSessionArtifacts(piHome, undefined, process.pid, Date.now());
    expect(existsSync(liveLog)).toBe(true);
    expect(existsSync(liveReg)).toBe(true);
  });
});
