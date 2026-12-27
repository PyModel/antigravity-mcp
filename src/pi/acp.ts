import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { agyProcessOptions, signalAgyProcess } from "../agy-process.js";
import { waitForEnd } from "./supervisor.js";
import { prepareWorkspace } from "./workspace.js";
import { AUTH_REQUIRED, PiError, PiCleanupError, SIGN_IN } from "./errors.js";

type Row = Record<string, unknown>;
type Child = ChildProcessByStdio<Writable, Readable, null>;
export function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new PiError("Invalid ACP object.");
  return value as Row;
}

async function* frames(pipe: Readable) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let bytes = 0;
  for await (const chunk of pipe) {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024)
      throw new PiError("Antigravity exceeded the session output limit.");
    buffer += decoder.decode(chunk, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let frame: Row;
      try {
        frame = record(JSON.parse(line));
      } catch {
        throw new PiError("Invalid ACP frame.");
      }
      if (frame.jsonrpc !== "2.0") throw new PiError("Unsupported ACP envelope.");
      yield frame;
    }
  }
  throw new PiError("Antigravity closed the ACP stream before completing the request.");
}

interface Events {
  update: (update: Row) => void;
}

// Exactly one request is outstanding. Permission requests terminate the
// session without execution, even when Pi has a tool with the same name.
function connection(child: Child, signal: AbortSignal) {
  const input = frames(child.stdout);
  let nextId = 0;
  return async (method: string, params: Row, events?: Events): Promise<Row> => {
    signal.throwIfAborted();
    const id = ++nextId;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const { value: frame } = await input.next();
      signal.throwIfAborted();
      if (!frame) throw new PiError("No response from Antigravity.");
      if (frame.method === undefined) {
        if (frame.id !== id) throw new PiError("Unexpected ACP response ID.");
        if ("error" in frame) {
          // The code is safe to show. The message and data can quote private text.
          const { code } = record(frame.error);
          if (code === AUTH_REQUIRED) throw new PiError(SIGN_IN);
          const suffix = Number.isSafeInteger(code) ? " (code " + String(code) + ")" : "";
          throw new PiError(
            "Antigravity rejected " +
              method +
              suffix +
              ". Check your model access and agy version.",
          );
        }
        return record(frame.result);
      }
      const body = record(frame.params);
      if (params.sessionId && body.sessionId !== params.sessionId)
        throw new PiError("Mismatched ACP session.");
      if (frame.method === "session/update" && !("id" in frame)) {
        events?.update(record(body.update));
        continue;
      }
      if (frame.method === "session/request_permission") {
        throw new PiError(
          "Antigravity requested a tool in a text-only consultation. Use MCP delegation for project work.",
        );
      }
      // No filesystem, terminal, native tools or other client capabilities.
      throw new PiError("Unsupported request from Antigravity.");
    }
  };
}

export interface Session {
  inventory: Row;
  set: (configId: string, value: string) => Promise<Row>;
  prompt: (text: string, events: Events) => Promise<Row>;
}

async function converse<T>(
  child: Child,
  workspace: ReturnType<typeof prepareWorkspace>,
  signal: AbortSignal,
  run: (session: Session) => Promise<T>,
) {
  const rpc = connection(child, signal);
  const init = await rpc("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  });
  if (init.protocolVersion !== 1) throw new PiError("Antigravity must support ACP version 1.");
  const inventory = await rpc("session/new", { cwd: workspace.cwd, mcpServers: [] });
  const sessionId = inventory.sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512)
    throw new PiError("Missing ACP session ID.");
  workspace.recordSession(sessionId);
  const check = () => {
    workspace.checkAgent();
    workspace.checkPeers();
  };
  check();
  let answered = false;
  const result = await run({
    inventory,
    set: (configId, value) => rpc("session/set_config_option", { sessionId, configId, value }),
    prompt: async (text, events) => {
      check();
      const prompt = [{ type: "text", text }];
      const answer = await rpc("session/prompt", { sessionId, prompt }, events);
      answered = true;
      return answer;
    },
  });
  workspace.checkAgent();
  // A peer's incident blocks the next turn. It says nothing about an answer already paid for.
  if (!answered) workspace.checkPeers();
  return result;
}

async function transport<T>(
  workspace: ReturnType<typeof prepareWorkspace>,
  signal: AbortSignal,
  run: (session: Session) => Promise<T>,
) {
  workspace.checkPeers();
  const child = spawn(process.env.AGY_PATH || "agy", workspace.args, {
    cwd: workspace.cwd,
    env: workspace.env,
    stdio: ["pipe", "pipe", "ignore"],
    ...agyProcessOptions,
  });
  if (child.pid) workspace.recordPid(child.pid);
  const closed = new Promise<boolean>((resolve) => child.once("close", () => resolve(true)));
  let abort: () => void;
  const failed = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", () =>
      reject(new PiError("Cannot start Antigravity. Check AGY_PATH and agy acp support.")),
    );
    child.stdin.on("error", () => reject(new PiError("Antigravity closed its input.")));
  });
  const stop = () => signalAgyProcess(child, "SIGKILL");
  const onExit = () => {
    stop();
    if (child.pid && !waitForEnd(child.pid)) workspace.unconfirmed();
    try {
      workspace.dispose();
    } catch {
      // Nobody is left to tell. A marker of an unconfirmed stop stays for the next client.
    }
  };
  process.once("exit", onExit);
  let completedNormally = false;
  try {
    const result = await Promise.race([converse(child, workspace, signal, run), failed]);
    completedNormally = true;
    return result;
  } finally {
    signal.removeEventListener("abort", abort!);
    // On POSIX, let `agy acp` exit cleanly on stdin EOF after a completed turn
    // so it flushes its language server without SIGKILL crash dumps, then still
    // run `stop()` to sweep any detached helpers in its process group. On
    // Windows, keep signalling while the leader is alive so taskkill /T works.
    if (
      completedNormally &&
      !signal.aborted &&
      process.platform !== "win32" &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      try {
        child.stdin.end();
      } catch {
        // ignore already-closed pipe
      }
      let graceTimer: NodeJS.Timeout | undefined;
      await Promise.race([
        closed,
        new Promise<void>((resolve) => {
          graceTimer = setTimeout(resolve, 1_000);
          graceTimer.unref?.();
        }),
      ]);
      clearTimeout(graceTimer);
    }
    let signalled = stop();
    child.stdin.destroy();
    child.stdout.destroy();
    let timer: NodeJS.Timeout | undefined;
    const stopped = await Promise.race([
      closed,
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 2000);
      }),
    ]);
    clearTimeout(timer);
    // macOS refuses to signal a group whose leader has exited but is not reaped yet. Ask
    // again after the reaping. The reservation file blocks the login if this host dies first.
    if (stopped) signalled ||= stop();
    process.removeListener("exit", onExit);
    if (child.pid && (!signalled || !stopped)) {
      child.unref();
      throw workspace.unconfirmed();
    }
  }
}

export async function withSession<T>(
  system: string,
  signal: AbortSignal,
  run: (session: Session) => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const workspace = prepareWorkspace(system, process.env);
  let shutdownFailure: PiCleanupError | undefined;
  try {
    const result = await transport(workspace, signal, run);
    signal.throwIfAborted();
    return result;
  } catch (error) {
    if (error instanceof PiCleanupError) shutdownFailure = error;
    throw error;
  } finally {
    try {
      workspace.dispose();
    } catch (error) {
      // Only combine provider-authored cleanup diagnostics. Other errors can contain private data.
      if (shutdownFailure && error instanceof PiCleanupError)
        throw new PiCleanupError([...shutdownFailure.issues, ...error.issues]);
      throw error;
    }
  }
}
