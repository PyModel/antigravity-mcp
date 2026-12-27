import { randomUUID } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { canonical } from "../egress.js";
import { PiError, PiCleanupError } from "./errors.js";
import { checkShutdown, shutdownGuard } from "./shutdown.js";

const APP_DIR = "antigravity-cli";
const MAX_BYTES = 8 * 1024 * 1024;
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function owned(file: Stats) {
  return !process.getuid || process.getuid() === file.uid;
}

function isOwnedRealDir(dir: string): boolean {
  try {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    return Boolean(info && info.isDirectory() && !info.isSymbolicLink() && owned(info));
  } catch {
    return false;
  }
}

function removeOwnedIfExists(target: string, recursive = false): void {
  try {
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || !owned(info)) return;
    if (recursive && info.isDirectory()) {
      rmSync(target, { recursive: true, force: true });
    } else if (info.isFile()) {
      unlinkSync(target);
    }
  } catch {
    // Best-effort per-session artifact pruning.
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Best-effort removal of ephemeral per-session artifacts written by `agy acp`
 * inside `AGY_PI_HOME/antigravity-cli/` once the child is confirmed stopped.
 * Strictly scoped to this session's validated `sessionId` and `childPid`, and
 * verifies every parent directory is a real owned directory (never a symlink)
 * and that `childPid` has not been recycled to a live process so concurrent Pi
 * sessions and external targets are never disturbed.
 */
export function pruneSessionArtifacts(
  home: string,
  sessionId?: string,
  childPid?: number,
  startedAtMs?: number,
): void {
  const app = join(home, APP_DIR);
  if (!isOwnedRealDir(home) || !isOwnedRealDir(app)) return;
  if (sessionId && SAFE_SESSION_ID_RE.test(sessionId) && !sessionId.includes("..")) {
    const convDir = join(app, "conversations");
    if (isOwnedRealDir(convDir)) {
      for (const suffix of [".db", ".db-wal", ".db-shm", ".pb"]) {
        removeOwnedIfExists(join(convDir, `${sessionId}${suffix}`));
      }
    }
    const brainDir = join(app, "brain");
    if (isOwnedRealDir(brainDir)) {
      removeOwnedIfExists(join(brainDir, sessionId), true);
    }
    const implicitDir = join(app, "implicit");
    if (isOwnedRealDir(implicitDir)) {
      removeOwnedIfExists(join(implicitDir, `${sessionId}.pb`));
    }
  }
  if (
    childPid !== undefined &&
    Number.isInteger(childPid) &&
    childPid > 0 &&
    !isPidAlive(childPid)
  ) {
    const minMtimeMs = startedAtMs !== undefined ? startedAtMs - 2_000 : undefined;
    try {
      const logDir = join(app, "log");
      if (isOwnedRealDir(logDir)) {
        const suffix = `-${childPid}.log`;
        for (const name of readdirSync(logDir)) {
          if (name.startsWith("acp-server-") && name.endsWith(suffix)) {
            const target = join(logDir, name);
            if (minMtimeMs !== undefined) {
              const info = lstatSync(target, { throwIfNoEntry: false });
              if (!info || info.mtimeMs < minMtimeMs) continue;
            }
            removeOwnedIfExists(target);
          }
        }
      }
    } catch {
      // ignore
    }
    try {
      const daemonDir = join(app, "daemon");
      if (isOwnedRealDir(daemonDir)) {
        for (const name of readdirSync(daemonDir)) {
          if (!name.startsWith("cli_") || !name.endsWith(".json")) continue;
          try {
            const file = join(daemonDir, name);
            const info = lstatSync(file, { throwIfNoEntry: false });
            if (
              !info ||
              !info.isFile() ||
              info.isSymbolicLink() ||
              !owned(info) ||
              info.size > 65536 ||
              (minMtimeMs !== undefined && info.mtimeMs < minMtimeMs)
            ) {
              continue;
            }
            const data = JSON.parse(readFileSync(file, "utf8")) as { pid?: unknown };
            if (data?.pid === childPid) unlinkSync(file);
          } catch {
            // ignore malformed or concurrently removed entry
          }
        }
      }
    } catch {
      // ignore
    }
  }
}

function privateFile(path: string, data: string) {
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
}

// Publish a complete default atomically. Concurrent sessions may share the
// login, but must never replace settings written by agy or the user.
function checkSettings(home: string, create: boolean) {
  const app = join(home, APP_DIR);
  const settings = join(app, "settings.json");
  try {
    for (const dir of [home, app]) {
      if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = lstatSync(dir);
      if (
        !info.isDirectory() ||
        !owned(info) ||
        (dir === home && process.platform !== "win32" && info.mode & 0o077)
      ) {
        throw new PiError(
          "AGY_PI_HOME must be private (0700), owned by you and free of linked directories.",
        );
      }
    }
    if (create && !lstatSync(settings, { throwIfNoEntry: false })) {
      const temp = join(app, randomUUID());
      privateFile(temp, JSON.stringify({ toolPermission: "strict" }));
      try {
        linkSync(temp, settings);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      } finally {
        unlinkSync(temp);
      }
    }
    const info = lstatSync(settings);
    if (info.isFile() && owned(info) && info.size <= MAX_BYTES) {
      const data = JSON.parse(readFileSync(settings, "utf8"));
      if (data?.toolPermission === "strict") return;
    }
  } catch (error) {
    if (error instanceof PiError) throw error;
    // Do not quote paths, settings or parser diagnostics to the host.
  }
  throw new PiError('The dedicated agy settings.json must set "toolPermission" to "strict".');
}

export function loginHome(env: NodeJS.ProcessEnv) {
  const user = env.HOME || env.USERPROFILE || homedir();
  const path = env.AGY_PI_HOME ?? join(user, ".local", "share", "antigravity-mcp", "pi");
  if (!isAbsolute(path)) throw new PiError("AGY_PI_HOME must be an absolute path.");
  const home = resolve(path);
  const profile = canonical(home);
  if (profile === canonical(user) || profile === canonical(join(user, ".gemini"))) {
    throw new PiError("Choose a dedicated AGY_PI_HOME separate from your user and Gemini homes.");
  }
  return home;
}

function childEnv(env: NodeJS.ProcessEnv, root: string): NodeJS.ProcessEnv {
  const home = join(root, "home");
  const temp = join(root, "tmp");
  for (const dir of [home, temp]) mkdirSync(dir, { mode: 0o700 });
  const child: NodeJS.ProcessEnv = {
    HOME: home,
    USERPROFILE: home,
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  for (const key of [
    "PATH",
    "Path",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "SystemRoot",
    "WINDIR",
    "PATHEXT",
  ]) {
    if (env[key] !== undefined) child[key] = env[key];
  }
  return child;
}

function quote(path: string) {
  if (process.platform === "win32") {
    if (/["!%]/.test(path)) throw new PiError("Cannot quote the native tool hook path.");
    return '"' + path + '"';
  }
  return "'" + path.replaceAll("'", "'\\''") + "'";
}

// The ACP client requests a complete answer from the Antigravity agent.
// Project access belongs to separate, explicitly scoped MCP delegations.
function agentFiles(cwd: string, agent: string, system: string) {
  const dir = join(cwd, ".agents", "agents", agent);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const deny = join(cwd, ".agents", "deny.cjs");
  privateFile(
    deny,
    'process.stdout.write(JSON.stringify({decision:"deny",reason:"This session is text-only."}))',
  );
  const command = [quote(process.execPath), quote(deny)].join(" ");
  const rule = { matcher: ".*", hooks: [{ type: "command", command }] };
  privateFile(
    join(cwd, ".agents", "hooks.json"),
    JSON.stringify({ "deny-native": { PreToolUse: [rule] } }),
  );
  privateFile(
    join(dir, "agent.md"),
    [
      "---",
      "name: " + agent,
      "description: Antigravity consultation in Pi",
      "mainAgent: true",
      "subagent: false",
      "tools: []",
      "skills: []",
      "plugins: []",
      "mcpServers: []",
      "commandExecutionPolicy: sandbox",
      "---",
      system,
      "",
      "Answer the user as the Antigravity agent. Use only the supplied conversation. You have no project files or tools in this session.",
      "",
    ].join("\n"),
  );
}

function checkLog(path: string, original: Stats) {
  try {
    const info = lstatSync(path);
    if (
      info.isFile() &&
      info.dev === original.dev &&
      info.ino === original.ino &&
      info.size <= MAX_BYTES
    ) {
      const log = readFileSync(path, "utf8");
      if (!/agent\b[^\r\n]{0,256}\bnot found,?\s+falling back to (?:the )?default/i.test(log))
        return;
      throw new PiError("Antigravity fell back to its default agent. The Pi agent is required.");
    }
  } catch (error) {
    if (error instanceof PiError) throw error;
  }
  throw new PiError("Cannot check the private agy log for agent fallback.");
}

function removeWorkspace(root: string) {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    throw new PiCleanupError(["directory"]);
  }
}

/** Remove the private directory, then the reservation. A failed stop keeps its marker. */
function release(root: string, guard: ReturnType<typeof shutdownGuard>) {
  try {
    removeWorkspace(root);
  } catch {
    throw new PiCleanupError(["directory", ...guard.release(true)]);
  }
  const issues = guard.release(false);
  if (issues.length) throw new PiCleanupError(issues);
}

/**
 * Sign in with the environment that the sessions use. agy prefers the system credential store to
 * --gemini-dir. With the user's HOME on macOS, a sign-in would replace the ordinary agy login, and
 * no session could read it.
 */
export function prepareLogin(env: NodeJS.ProcessEnv, options: { opensBrowser: boolean }) {
  const home = loginHome(env);
  checkSettings(home, true);
  // An earlier agy that may still run shares this login. Resolve that first.
  checkShutdown(home);
  let created: string | undefined;
  try {
    const root = mkdtempSync(join(tmpdir(), "agy-pi-login-"));
    created = root;
    const cwd = join(root, "workspace");
    mkdirSync(cwd, { mode: 0o700 });
    const child = childEnv(env, root);
    if (!options.opensBrowser && process.platform !== "win32") {
      // The host opens the link. Without these, agy opens the same page a second time.
      const bin = join(root, "bin");
      mkdirSync(bin, { mode: 0o700 });
      for (const name of ["open", "xdg-open"])
        writeFileSync(join(bin, name), "#!/bin/sh\n", { flag: "wx", mode: 0o700 });
      child.PATH = [bin, child.PATH].filter(Boolean).join(delimiter);
    }
    const guard = shutdownGuard(home);
    return {
      command: env.AGY_PATH || "agy",
      args: ["acp", "--login", "--gemini-dir", home, "--app-data-dir", APP_DIR],
      cwd,
      env: child,
      unconfirmed: guard.unconfirmed,
      dispose: () => release(root, guard),
    };
  } catch (error) {
    if (created) removeWorkspace(created);
    if (error instanceof PiError) throw error;
    throw new PiError("Cannot prepare a private agy sign-in. Check the temporary directory.");
  }
}

export function prepareWorkspace(system: string, env: NodeJS.ProcessEnv) {
  let session: string | undefined;
  try {
    const home = loginHome(env);
    checkSettings(home, true);
    checkShutdown(home);
    const root = mkdtempSync(join(tmpdir(), "agy-pi-"));
    session = root;
    const cwd = join(root, "workspace");
    const agent = "pi-" + randomUUID();
    const log = join(root, "agy.log");
    privateFile(log, "");
    const original = lstatSync(log);
    agentFiles(cwd, agent, system);
    const envVars = childEnv(env, root);
    checkSettings(home, false);
    const guard = shutdownGuard(home);
    let recordedSessionId: string | undefined;
    let recordedPid: number | undefined;
    let recordedPidAt: number | undefined;
    let childUnconfirmed = false;
    let pruned = false;
    return {
      cwd,
      args: [
        "acp",
        "--gemini-dir",
        home,
        "--app-data-dir",
        APP_DIR,
        "--stdio",
        "--sandbox",
        "--disable-telemetry",
        "--include-default-customizations=false",
        "--agent",
        agent,
        "--log-file",
        log,
      ],
      env: envVars,
      checkAgent: () => {
        checkSettings(home, false);
        checkLog(log, original);
      },
      /** Throws while another client's shutdown is unresolved. */
      checkPeers: () => checkShutdown(home),
      recordSession: (id: string) => {
        recordedSessionId = id;
      },
      recordPid: (pid: number) => {
        recordedPid = pid;
        recordedPidAt = Date.now();
      },
      unconfirmed: () => {
        childUnconfirmed = true;
        return guard.unconfirmed();
      },
      dispose: () => {
        release(root, guard);
        if (!pruned && !childUnconfirmed) {
          pruned = true;
          pruneSessionArtifacts(home, recordedSessionId, recordedPid, recordedPidAt);
        }
      },
    };
  } catch (error) {
    if (session) removeWorkspace(session);
    if (error instanceof PiError) throw error;
    throw new PiError(
      "Cannot prepare a private agy workspace. Check AGY_PI_HOME and the temporary directory.",
    );
  }
}
