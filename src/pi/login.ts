import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import type { OAuthAuth, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { agyProcessOptions, signalAgyProcess } from "../agy-process.js";
import { PiCleanupError, PiError } from "./errors.js";
import { waitForEnd } from "./supervisor.js";
import { prepareLogin } from "./workspace.js";

const START = "Cannot start Antigravity. Check AGY_PATH and agy acp support.";
const REFUSED =
  "Antigravity did not complete the sign-in. Start it again and paste the new authorization code.";

type Login = ReturnType<typeof prepareLogin>;

function refuse(): never {
  throw new PiError(REFUSED);
}

/** Start agy. A start that fails throws here, before there is anything to clean up. */
function start<T extends ChildProcess>(launch: () => T) {
  let child: T;
  try {
    child = launch();
  } catch {
    throw new PiError(START);
  }
  child.on("error", () => {}); // The missing process ID already reports a failed start.
  if (!child.pid) throw new PiError(START);
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  return { child, closed };
}

/** agy prints one sign-in link, then waits for the code on its input. */
function signInLink(output: Readable, closed: Promise<unknown>) {
  return new Promise<string>((resolve, reject) => {
    let text = "";
    const missing = () => reject(new PiError("Antigravity did not offer a sign-in link."));
    // Keep reading after the link: a full pipe would block agy.
    output.on("data", (chunk) => {
      if (text.length > 64 * 1024) return missing();
      text += chunk;
      const link = /https:\/\/\S+(?=\s)/.exec(text)?.[0];
      if (link) resolve(link);
    });
    // The output can close before Node records the exit, which the cleanup needs to know.
    void closed.then(missing);
  });
}

/** Run one sign-in in its private directory, then report every cleanup problem. */
async function withLogin(
  options: { opensBrowser: boolean },
  warn: (message: string) => void,
  run: (login: Login) => Promise<void>,
) {
  const login = prepareLogin(process.env, options);
  try {
    await run(login);
  } catch (error) {
    try {
      login.dispose();
    } catch (cleanup) {
      if (error instanceof PiCleanupError && cleanup instanceof PiCleanupError)
        throw new PiCleanupError([...error.issues, ...cleanup.issues]);
      throw cleanup;
    }
    throw error;
  }
  try {
    login.dispose();
  } catch (cleanup) {
    // agy has already stored the new login. Do not report that as a failure.
    warn("Signed in. " + (cleanup instanceof PiCleanupError ? cleanup.message : ""));
  }
}

async function converse(ui: ProviderAuthInteraction, login: Login) {
  const { child, closed } = start(() =>
    spawn(login.command, login.args, {
      cwd: login.cwd,
      env: login.env,
      stdio: ["pipe", "pipe", "ignore"],
      ...agyProcessOptions,
    }),
  );
  const stop = () => signalAgyProcess(child, "SIGKILL");
  const onExit = () => {
    stop();
    if (!waitForEnd(child.pid!)) login.unconfirmed();
    try {
      login.dispose();
    } catch {
      // Nobody is left to tell. A marker of an unconfirmed stop stays for the next client.
    }
  };
  process.once("exit", onExit);
  child.stdin.on("error", () => {}); // The exit code reports a process that stopped reading.
  const finished = new AbortController();
  const stopped = new Promise<never>((_, reject) => {
    // Pi closes its dialog quietly for this exact message.
    const cancel = () => reject(new PiError("Login cancelled"));
    ui.signal.addEventListener("abort", cancel, { signal: finished.signal });
  });
  const within = <T>(ms: number, work: Promise<T>) => {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PiError(REFUSED)), ms);
    });
    return Promise.race([work, stopped, late]).finally(() => clearTimeout(timer));
  };
  try {
    const url = await within(30_000, signInLink(child.stdout, closed));
    ui.notify({
      type: "auth_url",
      url,
      instructions: "Sign in with Google, then paste the authorization code here.",
    });
    const answer = ui.prompt({
      type: "manual_code",
      message: "Paste the authorization code, or the full URL of the page you land on:",
      signal: finished.signal,
    });
    // agy can also end while the prompt is open. Then there is nothing left to paste.
    const code = await Promise.race([answer, stopped, closed.then(() => undefined)]);
    if (code !== undefined) child.stdin.end(code.replace(/\s+/g, "") + "\n");
    else answer.catch(() => {});
    if ((await within(60_000, closed)) !== 0) refuse();
  } finally {
    finished.abort();
    const endedAlone = child.exitCode !== null || child.signalCode !== null;
    // The leader can exit before a helper that it started, so always signal the group.
    let signalled = stop();
    child.stdin.destroy();
    child.stdout.destroy();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => (timer = setTimeout(resolve, 2000, false)));
    const confirmed = await Promise.race([closed.then(() => true), late]);
    clearTimeout(timer);
    if (confirmed) signalled ||= stop(); // See the same step in acp.ts.
    process.removeListener("exit", onExit);
    // Windows cannot signal a tree whose leader ended by itself, which is how a sign-in ends.
    if (!confirmed || (!signalled && !(endedAlone && process.platform === "win32"))) {
      child.unref();
      throw login.unconfirmed();
    }
  }
}

/** agy keeps the token. Pi stores only this empty marker, which never expires. */
const oauth: OAuthAuth = {
  name: "Antigravity (Google account)",
  loginLabel: "Sign in with Google",
  async login(interaction) {
    interaction.signal.throwIfAborted();
    const warn = (message: string) => interaction.notify({ type: "info", message });
    await withLogin({ opensBrowser: false }, warn, (login) => converse(interaction, login));
    return { type: "oauth", access: "", refresh: "", expires: Number.MAX_SAFE_INTEGER };
  },
  refresh: async (credential) => credential,
  toAuth: async () => ({}),
};

/** Add Pi CLI's `/login antigravity`. Roam signs in on its host with `pi-login` instead. */
export function withSignIn(provider: Provider): Provider {
  const apiKey = provider.auth.apiKey && {
    ...provider.auth.apiKey,
    // Pi offers an API key for every provider with ambient login, and would store one agy ignores.
    login: () =>
      Promise.reject(new PiError("Antigravity has no API key. Choose Sign in with Google.")),
  };
  return { ...provider, auth: { apiKey, oauth } };
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"] as const;

/** Sign in from a terminal, for a Pi Roam host. Returns the process exit code. */
export async function terminalSignIn(): Promise<number> {
  let child: ChildProcess | undefined;
  // Stay alive until agy ends. A sign-in that dies here would leave a marker that blocks Pi.
  const forward = (signal: NodeJS.Signals) => void child?.kill(signal);
  for (const signal of SIGNALS) process.on(signal, forward);
  try {
    await withLogin({ opensBrowser: true }, console.error, async (login) => {
      const agy = start(() =>
        spawn(login.command, login.args, { cwd: login.cwd, env: login.env, stdio: "inherit" }),
      );
      child = agy.child;
      if ((await agy.closed) !== 0) refuse();
    });
    console.log("Signed in. Run /agy-models in Pi CLI, or choose Refresh models in Pi Roam.");
    return 0;
  } catch (error) {
    console.error(error instanceof PiError ? error.message : REFUSED);
    return 1;
  } finally {
    for (const signal of SIGNALS) process.off(signal, forward);
  }
}
