import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { OAuthAuth, Provider, ProviderAuthInteraction } from "@earendil-works/pi-ai";
import { agyProcessOptions, signalAgyProcess } from "../agy-process.js";
import { PiError } from "./errors.js";
import { prepareLogin } from "./workspace.js";

const START = "Cannot start Antigravity. Check AGY_PATH and agy acp support.";
const REFUSED =
  "Antigravity did not complete the sign-in. Start it again and paste the new authorization code.";

function refuse(): never {
  throw new PiError(REFUSED);
}

/** agy prints one sign-in link, then waits for the code on its input. */
function signInLink(output: Readable) {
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
    output.once("close", missing);
  });
}

/** Sign in from a Pi dialog. agy exchanges the code and stores the token. */
async function signIn(ui: ProviderAuthInteraction): Promise<void> {
  ui.signal.throwIfAborted();
  const login = prepareLogin(process.env, { opensBrowser: false });
  try {
    const child = spawn(login.command, login.args, {
      cwd: login.cwd,
      env: login.env,
      stdio: ["pipe", "pipe", "ignore"],
      ...agyProcessOptions,
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", () => reject(new PiError(START)));
    });
    // The leader can exit before a helper that it started, so always signal the group.
    const stop = () => child.pid && signalAgyProcess(child, "SIGKILL");
    const onExit = () => {
      stop();
      try {
        login.dispose();
      } catch {
        // Nobody is left to tell. The directory holds no token.
      }
    };
    process.once("exit", onExit);
    child.stdin.on("error", () => {}); // The exit code reports a process that stopped reading.
    const finished = new AbortController();
    const stopped = new Promise<never>((_, reject) => {
      closed.catch(reject);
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
      const url = await within(30_000, signInLink(child.stdout));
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
      stop();
      child.stdin.destroy();
      child.stdout.destroy();
      // `within` no longer waits after a cancellation. agy must stop before its directory goes.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise((resolve) => (timer = setTimeout(resolve, 2000)));
      await Promise.race([closed.catch(() => {}), late]);
      clearTimeout(timer);
      process.removeListener("exit", onExit);
      child.unref();
    }
  } finally {
    login.dispose();
  }
}

/** agy keeps the token. Pi stores only this empty marker, which never expires. */
const oauth: OAuthAuth = {
  name: "Antigravity (Google account)",
  loginLabel: "Sign in with Google",
  async login(interaction) {
    await signIn(interaction);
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

/** Sign in from a terminal, for a Pi Roam host. Returns the process exit code. */
export async function terminalSignIn(): Promise<number> {
  // Ctrl-C reaches agy too. Stay alive to remove the private directory.
  const wait = () => {};
  process.on("SIGINT", wait);
  try {
    const login = prepareLogin(process.env, { opensBrowser: true });
    try {
      const child = spawn(login.command, login.args, {
        cwd: login.cwd,
        env: login.env,
        stdio: "inherit",
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("close", resolve);
        child.once("error", () => reject(new PiError(START)));
      });
      if (code !== 0) refuse();
    } finally {
      login.dispose();
    }
    console.log("Signed in. Run /reload in Pi CLI, or choose Refresh models in Pi Roam.");
    return 0;
  } catch (error) {
    console.error(error instanceof PiError ? error.message : REFUSED);
    return 1;
  } finally {
    process.off("SIGINT", wait);
  }
}
