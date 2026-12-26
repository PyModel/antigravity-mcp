import { execSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PiError } from "../src/pi/errors.js";
import { prepareWorkspace } from "../src/pi/workspace.js";
import { valueOf } from "./support.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function environment() {
  const root = mkdtempSync(join(tmpdir(), "pi-home-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return {
    HOME: root,
    AGY_PI_HOME: join(root, "private"),
    PATH: process.env.PATH,
    NODE_OPTIONS: "ignored",
    AGY_PATH: "ignored",
    PRIVATE_SETTING: "ignored",
    GEMINI_API_KEY: "ignored",
  };
}

const system = "You are an assistant running inside Pi.\n<docs>\nExample\n</docs>";
function setup(env = environment()) {
  const space = prepareWorkspace(system, env);
  cleanups.push(space.dispose);
  return space;
}

describe("private Pi workspace", () => {
  it("uses a dedicated strict home and isolated agent, with no inherited credentials", () => {
    const env = environment();
    const { args, env: child, cwd } = setup(env);
    expect(args[0]).toBe("acp");
    expect(valueOf(args, "--gemini-dir")).toBe(env.AGY_PI_HOME);
    expect(valueOf(args, "--app-data-dir")).toBe("antigravity-cli");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--stdio");
    expect(args).toContain("--disable-telemetry");
    expect(args).toContain("--include-default-customizations=false");
    expect(args).not.toContain("--dangerously-skip-permissions");
    expect(child).toMatchObject({ PATH: env.PATH, AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
    expect(child.HOME).not.toBe(env.HOME);
    expect(Object.values(child)).not.toContain("ignored");
    const settings = join(env.AGY_PI_HOME, "antigravity-cli", "settings.json");
    expect(JSON.parse(readFileSync(settings, "utf8"))).toEqual({ toolPermission: "strict" });
    const recipe = join(cwd, ".agents", "agents", valueOf(args, "--agent")!, "agent.md");
    const text = readFileSync(recipe, "utf8");
    expect(text).toContain(system);
    expect(text).toContain("tools: []");
    expect(text).toContain("commandExecutionPolicy: sandbox");
    expect(text).toContain("mcpServers: []");
    expect(text).not.toContain("excludeDefaultComponents: true");
    expect(existsSync(join(env.HOME, ".gemini"))).toBe(false);
    if (process.platform !== "win32") {
      for (const path of [env.AGY_PI_HOME, settings, cwd, recipe]) {
        expect(lstatSync(path).mode & 0o077).toBe(0);
      }
    }
  });

  it("keeps the login home and existing strict config across independent sessions", () => {
    const env = environment();
    const one = setup(env);
    const settings = join(env.AGY_PI_HOME, "antigravity-cli", "settings.json");
    const existing = '{"toolPermission":"strict","existing":true}';
    writeFileSync(settings, existing);
    const two = setup(env);
    expect(two.cwd).not.toBe(one.cwd);
    expect(valueOf(two.args, "--agent")).not.toBe(valueOf(one.args, "--agent"));
    one.dispose();
    one.dispose();
    expect(existsSync(one.cwd)).toBe(false);
    expect(existsSync(two.cwd)).toBe(true);
    two.dispose();
    expect(readFileSync(settings, "utf8")).toBe(existing);
  });

  it("uses the private user data path by default and refuses a relative home", () => {
    const env = environment();
    const space = prepareWorkspace("", { HOME: env.HOME });
    cleanups.push(space.dispose);
    expect(valueOf(space.args, "--gemini-dir")).toBe(
      join(env.HOME, ".local", "share", "antigravity-mcp", "pi"),
    );
    expect(() => setup({ ...env, AGY_PI_HOME: "relative" })).toThrow(/absolute/);
    expect(() => setup({ ...env, AGY_PI_HOME: env.HOME })).toThrow(/dedicated/);
    expect(() => setup({ ...env, AGY_PI_HOME: join(env.HOME, ".gemini") })).toThrow(/dedicated/);
    expect(existsSync(join(env.HOME, ".gemini"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("rejects shared or linked state directories", () => {
    const env = environment();
    mkdirSync(env.AGY_PI_HOME);
    chmodSync(env.AGY_PI_HOME, 0o755);
    expect(() => setup(env)).toThrow(PiError);
    chmodSync(env.AGY_PI_HOME, 0o700);
    symlinkSync(env.HOME, join(env.AGY_PI_HOME, "antigravity-cli"));
    expect(() => setup(env)).toThrow(PiError);
    expect(existsSync(join(env.HOME, "settings.json"))).toBe(false);
    const alias = join(env.HOME, "alias");
    symlinkSync(env.AGY_PI_HOME, alias);
    expect(() => setup({ ...env, AGY_PI_HOME: alias })).toThrow(PiError);
  });

  it.each(['{"toolPermission":"auto"}', "not-json", "{}", "null"])(
    "rejects existing settings without replacing them (%s)",
    (contents) => {
      const env = environment();
      const app = join(env.AGY_PI_HOME, "antigravity-cli");
      mkdirSync(app, { recursive: true, mode: 0o700 });
      const settings = join(app, "settings.json");
      writeFileSync(settings, contents);
      expect(() => setup(env)).toThrow(/strict/);
      expect(readFileSync(settings, "utf8")).toBe(contents);
    },
  );

  it("rechecks strict permissions without recreating modified or missing settings", () => {
    const env = environment();
    const space = setup(env);
    const file = join(env.AGY_PI_HOME, "antigravity-cli", "settings.json");
    writeFileSync(file, '{"toolPermission":"auto"}');
    expect(space.checkAgent).toThrow(/strict/);
    rmSync(file);
    expect(space.checkAgent).toThrow(/strict/);
    expect(existsSync(file)).toBe(false);
  });

  it("blocks fallback and refuses to quote the diagnostic log", () => {
    const space = setup();
    const log = valueOf(space.args, "--log-file")!;
    space.checkAgent();
    writeFileSync(log, 'Agent "private-name" not found, falling back to default\n');
    expect(space.checkAgent).toThrow(/default agent/);
    expect(space.checkAgent).not.toThrow(/private-name/);
    truncateSync(log, 128 * 1024 * 1024);
    expect(space.checkAgent).toThrow(PiError);
    renameSync(log, log + ".old");
    expect(space.checkAgent).toThrow(PiError);
    writeFileSync(log, "");
    expect(space.checkAgent).toThrow(PiError);
  });

  it("blocks native tools inside the consultation", () => {
    const space = setup();
    const file = join(space.cwd, ".agents", "hooks.json");
    const [rule] = JSON.parse(readFileSync(file, "utf8"))["deny-native"].PreToolUse;
    for (const name of [
      "manage_task",
      "list_resources",
      "read_resource",
      "run_command",
      "write_file",
    ]) {
      expect(new RegExp(rule.matcher).test(name)).toBe(true);
    }
    const deny = JSON.parse(
      execSync(rule.hooks[0].command, {
        encoding: "utf8",
        cwd: space.cwd,
        env: space.env,
      }),
    );
    expect(deny.decision).toBe("deny");
  });
});

it.skipIf(process.platform === "win32")(
  "rejects a profile alias into the ordinary Gemini home before writing",
  () => {
    const env = environment();
    const gemini = join(env.HOME, ".gemini");
    mkdirSync(gemini, { mode: 0o700 });
    const alias = join(env.HOME, "user");
    symlinkSync(env.HOME, alias);
    expect(() => setup({ ...env, AGY_PI_HOME: join(alias, ".gemini") })).toThrow(/dedicated/);
    expect(existsSync(join(gemini, "antigravity-cli"))).toBe(false);
  },
);
