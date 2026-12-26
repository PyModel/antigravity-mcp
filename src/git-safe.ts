import { AsyncLocalStorage } from "node:async_hooks";
import {
  execFile,
  spawn,
  type ChildProcess,
  type ExecFileException,
  type ExecFileOptionsWithStringEncoding,
} from "node:child_process";

/**
 * The bridge's own git commands. They run outside the sandbox, often in a repository
 * that an agent has just written, so nothing that repository configures may start a
 * program: no fsmonitor, filter, external diff, textconv, signature check, pager or
 * lazy fetch, and no git inside a submodule, which has a configuration of its own.
 */

const CONFIG_TIMEOUT_MS = 10_000;
const INDEX_TIMEOUT_MS = 10_000;
const CONFIG_MAX_BUFFER = 16 * 1024 * 1024;

/** For every command; enough alone for one that does not read file contents. */
export const SAFE_GIT: readonly string[] = [
  "--no-pager",
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
];

/** Reports a moved submodule commit, but never runs git in the submodule. */
export const NO_SUBMODULE_GIT = "--ignore-submodules=dirty";

export const SAFE_DIFF: readonly string[] = [
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  NO_SUBMODULE_GIT,
];

const runEnv = new AsyncLocalStorage<NodeJS.ProcessEnv>();

/**
 * Runs `work`, and all that it starts, with the git environment of the session that asked
 * for it. In the shared daemon that is not the bridge's own, and its `GIT_CONFIG_GLOBAL` or
 * `GIT_CONFIG_COUNT` can name the hooks that git executes for this session.
 */
export const withGitEnv = <T>(env: NodeJS.ProcessEnv | undefined, work: () => T): T =>
  env ? runEnv.run(env, work) : work();

/** The environment that git has in the session of the current run. */
export const gitEnv = (): NodeJS.ProcessEnv => runEnv.getStore() ?? process.env;

/** A partial clone would fetch a missing object with whatever command its remote names. */
export function safeGitEnv(): NodeJS.ProcessEnv {
  return {
    ...gitEnv(),
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "none",
  };
}

export interface GitConfigEntry {
  /** `system`, `global`, `local`, `worktree` or `command`; absent before git 2.26. */
  scope?: string;
  /** Where the entry comes from, such as `file:.git/config`. */
  origin: string;
  /** Section and variable in lower case, the subsection as written. */
  key: string;
  /** Absent for a key without `=`. */
  value?: string;
}

/** `timeout` says nothing about the repository; `error` is git's own, repeatable answer. */
export type GitAnswer<T> = T | "timeout" | "error";

/**
 * Starts git, and gives every failure to `done`. Node throws for some of them, such as a
 * `cwd` that is a file, and a throw in a promise nobody awaits yet ends the whole server.
 */
export function startGit(
  args: readonly string[],
  options: ExecFileOptionsWithStringEncoding,
  done: (err: ExecFileException | null, stdout: string) => void,
): ChildProcess | undefined {
  try {
    return execFile("git", args, options, done);
  } catch (err) {
    done(err as ExecFileException, "");
    return undefined;
  }
}

export function askGit(cwd: string, args: string[], input?: Buffer): Promise<GitAnswer<string>> {
  return new Promise((resolve) => {
    const child = startGit(
      args,
      {
        cwd,
        timeout: CONFIG_TIMEOUT_MS,
        maxBuffer: CONFIG_MAX_BUFFER,
        windowsHide: true,
        env: safeGitEnv(),
      },
      (err, stdout) => resolve(!err ? stdout : err.killed ? "timeout" : "error"),
    );
    child?.stdin?.on("error", () => {});
    child?.stdin?.end(input);
  });
}

export function parseConfigEntry(field: string): { key: string; value?: string } {
  const split = field.indexOf("\n");
  return split < 0 ? { key: field } : { key: field.slice(0, split), value: field.slice(split + 1) };
}

/** Git's effective configuration in `cwd`, includes followed. Listing it runs nothing. */
export async function listGitConfig(
  cwd: string,
  options: readonly string[] = [],
): Promise<GitAnswer<GitConfigEntry[]>> {
  const list = ["--show-origin", "--list", "-z"];
  let scoped = true;
  let raw = await askGit(cwd, [...options, "config", "--show-scope", ...list]);
  if (raw === "error") {
    scoped = false;
    raw = await askGit(cwd, [...options, "config", ...list]);
  }
  if (raw === "timeout" || raw === "error") return raw;
  const fields = raw.split("\0");
  const width = scoped ? 3 : 2;
  const entries: GitConfigEntry[] = [];
  for (let i = 0; i + width <= fields.length; i += width) {
    entries.push({
      ...(scoped ? { scope: fields[i]! } : {}),
      origin: fields[i + width - 2]!,
      ...parseConfigEntry(fields[i + width - 1]!),
    });
  }
  return entries;
}

const OWNER_SCOPES: ReadonlySet<string | undefined> = new Set(["system", "global", "command"]);

/** True for an entry that a writer of the repository can put there. */
export const isRepositoryScope = (entry: GitConfigEntry): boolean => !OWNER_SCOPES.has(entry.scope);

/**
 * Options that turn off the filter programs the repository itself configures. Those
 * of the user's own configuration stay, so Git LFS files still compare clean.
 * Undefined for a name that `-c` cannot spell.
 */
export function withoutRepositoryFilters(entries: readonly GitConfigEntry[]): string[] | undefined {
  const drivers = new Set<string>();
  for (const entry of entries) {
    const name = /^filter\.(.+)\.[^.]+$/s.exec(entry.key)?.[1];
    if (name !== undefined && isRepositoryScope(entry)) drivers.add(name);
  }
  const names = [...drivers];
  if (names.some((name) => name.includes("="))) return undefined;
  return names.flatMap((name) => [
    ...["-c", `filter.${name}.clean=`],
    ...["-c", `filter.${name}.process=`],
    ...["-c", `filter.${name}.required=false`],
  ]);
}

/** Options for a command that reads file contents in `cwd`, or undefined when none are safe. */
export async function safeContentGit(
  cwd: string,
  listing = listGitConfig(cwd),
): Promise<string[] | undefined> {
  const entries = await listing;
  if (entries === "timeout" || entries === "error") return undefined;
  const filters = withoutRepositoryFilters(entries);
  return filters && [...SAFE_GIT, ...filters];
}

/** The submodule folders in the index of `root`, or undefined when git fails. */
export function submodulesIn(root: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    const found: string[] = [];
    let rest = "";
    const child = spawn("git", [...SAFE_GIT, "ls-files", "-s", "-z"], {
      cwd: root,
      env: safeGitEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill("SIGKILL"), INDEX_TIMEOUT_MS);
    timer.unref();
    // Filtered as it streams: the index of a large repository can pass any buffer limit.
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      const fields = (rest + text).split("\0");
      rest = fields.pop()!;
      for (const field of fields) {
        if (field.startsWith("160000 ")) found.push(field.slice(field.indexOf("\t") + 1));
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve(code === 0 && signal === null ? found : undefined);
    });
  });
}
