import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as ai from "@earendil-works/pi-ai";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createProvider, discoverModels, withSignIn } from "../src/pi/runtime.js";
import { terminalSignIn } from "../src/pi/login.js";

let root: string;
let home: string;
const token = () => join(home, "antigravity-cli", "antigravity-oauth-token");
const leftovers = () => readdirSync(join(root, "tmp"));

function login(answer: (signal: AbortSignal) => Promise<string>, signal?: AbortSignal) {
  const events: ai.AuthEvent[] = [];
  const result = withSignIn(createProvider(ai)).auth.oauth!.login({
    signal: signal ?? new AbortController().signal,
    notify: (event) => events.push(event),
    prompt: (prompt) => answer(prompt.signal!),
  });
  return { events, result };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pi-login-"));
  home = join(root, "login");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(root, "tmp"));
  writeFileSync(join(home, "signed-out"), "");
  vi.stubEnv("TMPDIR", join(root, "tmp"));
  vi.stubEnv("AGY_PI_HOME", home);
  vi.stubEnv("AGY_PATH", resolve("test/fixtures/fake-acp.mjs"));
  vi.stubEnv("FAKE_SECRET", "do-not-forward");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("Pi sign-in", () => {
  it("tells a signed-out user how to sign in, then lists the models after /login", async () => {
    await expect(discoverModels()).rejects.toThrow(/not signed in.*\/login antigravity.*pi-login/);
    const { events, result } = login(async () => " good-\ncode ");
    // Pi stores this marker. The token itself stays with agy.
    expect(await result).toEqual({
      type: "oauth",
      access: "",
      refresh: "",
      expires: Number.MAX_SAFE_INTEGER,
    });
    expect(events).toEqual([
      expect.objectContaining({ type: "auth_url", url: "https://accounts.example/auth?state=1" }),
    ]);
    expect(existsSync(token())).toBe(true);
    expect((await discoverModels()).length).toBeGreaterThan(0);
    expect(leftovers()).toEqual([]);
  });

  it("keeps agy away from the user's home, credentials and browser", async () => {
    await login(async () => "good-code").result;
    const env = JSON.parse(readFileSync(join(home, "login-env.json"), "utf8"));
    expect(env.HOME).toMatch(/agy-pi-login-/);
    expect(env.HOME).not.toBe(homedir());
    expect(env.FAKE_SECRET).toBeUndefined();
    expect(env.PATH.split(":")[0]).toMatch(/agy-pi-login-.*\/bin$/);
  });

  it("reports a refused code without leaving a process or a directory", async () => {
    await expect(login(async () => "wrong").result).rejects.toThrow(/did not complete the sign-in/);
    expect(existsSync(token())).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it("stops agy when the user closes the dialog", async () => {
    const dialog = new AbortController();
    const { result } = login(() => {
      queueMicrotask(() => dialog.abort());
      return new Promise(() => {});
    }, dialog.signal);
    await expect(result).rejects.toThrow(/^Login cancelled$/);
    expect(leftovers()).toEqual([]);
  });

  it("stops a helper that outlives the agy leader", async () => {
    writeFileSync(join(home, "helper"), "");
    const dialog = new AbortController();
    const { result } = login(() => {
      setTimeout(() => dialog.abort(), 200);
      return new Promise(() => {});
    }, dialog.signal);
    await expect(result).rejects.toThrow(/^Login cancelled$/);
    const pid = Number(readFileSync(join(home, "helper-pid"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/));
    expect(leftovers()).toEqual([]);
  });

  it("stops agy and cleans up when the host exits during the sign-in", async () => {
    const before = process.listeners("exit");
    const { result } = login(() => {
      const added = process.listeners("exit").filter((listener) => !before.includes(listener));
      expect(added).toHaveLength(1);
      expect(leftovers()).toHaveLength(1);
      added[0]!(0);
      expect(leftovers()).toEqual([]);
      return new Promise(() => {});
    });
    // Nobody answers or cancels here. Only the exit listener can end agy and so this sign-in.
    await expect(result).rejects.toThrow(/did not complete the sign-in/);
    expect(process.listeners("exit")).toEqual(before);
  });

  it("does not show the path of an unusable temporary directory", async () => {
    vi.stubEnv("TMPDIR", join(home, "signed-out"));
    const error = await login(vi.fn()).result.catch((reason: Error) => reason);
    expect(String(error)).toMatch(/Check the temporary directory/);
    expect(String(error)).not.toContain(root);
  });

  it("explains a missing link and a missing executable", async () => {
    writeFileSync(join(home, "no-link"), "");
    const prompt = vi.fn();
    await expect(login(prompt).result).rejects.toThrow(/did not offer a sign-in link/);
    vi.stubEnv("AGY_PATH", join(root, "missing"));
    await expect(login(prompt).result).rejects.toThrow(/AGY_PATH/);
    expect(prompt).not.toHaveBeenCalled();
    expect(leftovers()).toEqual([]);
  });

  it("refuses an API key, which agy would ignore, and keeps the ambient login", async () => {
    const { apiKey } = withSignIn(createProvider(ai)).auth;
    const signal = new AbortController().signal;
    const ui = { signal, notify: vi.fn(), prompt: vi.fn() };
    await expect(apiKey!.login!(ui)).rejects.toThrow(/Sign in with Google/);
    const ctx = { env: async () => undefined, fileExists: async () => false };
    expect(await apiKey!.resolve({ ctx, signal })).toMatchObject({ auth: {} });
  });

  it("reports a terminal sign-in that cannot start", async () => {
    vi.stubEnv("AGY_PATH", join(root, "missing"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await terminalSignIn()).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("AGY_PATH"));
    expect(leftovers()).toEqual([]);
  });
});
